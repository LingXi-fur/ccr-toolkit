// Request-shape comparison only. No model, filesystem, network or host access.
import { createHash } from 'node:crypto';

const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const string = v => typeof v === 'string' && v.trim().length > 0;
const large = 128 * 1024;
const maxItems = 50000;
const tally = (map, key) => map.set(key, (map.get(key) ?? 0) + 1);
const same = (a, b) => a.size === b.size && [...a].every(([k,v]) => b.get(k) === v);
const serialized = text => /data:image\/[\w.+-]{1,48};base64,[A-Za-z0-9+/]/i.test(text) ||
  (/"(?:type|mime_?type|media_type)"\s*:\s*"image(?:_url|\/[\w.+-]{1,48})?"/i.test(text) &&
   /"(?:data|image_url|url)"\s*:\s*"/.test(text)) ||
  /^(?:iVBORw0KGgo|\/9j\/|R0lGOD|UklGR)[0-9A-Za-z+/]{60}/.test(text.trimStart());

function inspect(body) {
  if (!object(body)) throw Error('input');
  const roots = ['messages','contents','input'].filter(k => Object.hasOwn(body,k));
  if (roots.length !== 1) throw Error('root');
  const root = roots[0], rows = body[root];
  if (!Array.isArray(rows) || !rows.length || rows.length > maxItems) throw Error('messages');
  const stats = { shape:root, calls:0, results:0, toolImages:0, userImages:0, toolTextBytes:0 };
  const issues = new Map(), pending = new Map(), ids = new Map(), pictures = new Map(), errors = new Map();
  const placements = [];
  // An item id is not a Responses call_id. Accept it as a call identifier
  // only on a recognizable Interactions history.
  const interactions = root === 'input' &&
    rows.some(r => ['user_input','model_output','function_result'].includes(r?.type)) &&
    !rows.some(r => r?.type === 'function_call_output');
  let position = 0, items = 0, previous = '';
  function visit() {
    if (++items > maxItems) throw Error('limit');
  }
  function warn(code, count = 1) {
    if (count) issues.set(code, (issues.get(code) ?? 0) + count);
  }
  function finish() {
    warn('UNANSWERED_CALL', pending.size);
    pending.clear();
  }
  function call(id) {
    // A new assistant round cannot retroactively answer an older call.
    if (previous && previous !== 'call') finish();
    previous = 'call';
    stats.calls++;
    if (!string(id)) return warn('MISSING_ID');
    if (pending.has(id)) warn('DUPLICATE_CALL');
    pending.set(id, position);
    tally(ids, 'c:' + id);
  }
  function image(block, tool, resultId) {
    const inline = block.inlineData ?? block.inline_data ?? block.source ?? block;
    const ref = block.image_url?.url ?? block.image_url ?? inline.url ?? block.uri ??
      block.fileData?.fileUri ?? block.file_data?.file_uri;
    const bytes = inline.data;
    if (string(ref) && string(bytes)) return warn('UNSUPPORTED_BLOCK');
    let identity;
    if (string(bytes)) identity = 'data:' + bytes;
    else if (string(ref)) identity = /^data:image\/[\w.+-]{1,48};base64,/i.test(ref)
      ? 'data:' + ref.slice(ref.indexOf(',') + 1) : 'url:' + ref;
    else if (string(block.file_id ?? inline.file_id)) identity = 'file:' + (block.file_id ?? inline.file_id);
    if (!identity) return warn('UNSUPPORTED_BLOCK');
    stats[tool ? 'toolImages' : 'userImages']++;
    // Identity is compared only in this process. No digest is returned.
    const key = createHash('sha256').update(identity).digest('hex');
    tally(pictures, key);
    placements.push({key, tool, owner:tool && string(resultId) ? resultId : null});
  }
  function recordText(text) {
    if (serialized(text)) warn('IMAGE_AS_TEXT');
    stats.toolTextBytes += Buffer.byteLength(text);
  }
  function result(id, value, failed = false) {
    previous = 'result';
    stats.results++;
    if (!string(id)) warn('MISSING_ID');
    else {
      tally(ids, 'r:' + id);
      if (failed) tally(errors,id);
      if (!pending.has(id)) warn('ORPHAN_RESULT');
      else if (pending.get(id) < position) warn('FOLLOWUP_BEFORE_RESULT');
      pending.delete(id);
    }
    const start = stats.toolTextBytes;
    if (typeof value === 'string') recordText(value);
    else if (Array.isArray(value)) {
      for (const item of value) {
        visit();
        if (typeof item === 'string') recordText(item);
        else if (!object(item)) warn('UNSUPPORTED_BLOCK');
        else if (isImage(item)) image(item,true,id);
        else if (typeof item.text === 'string') recordText(item.text);
        else if (item.type !== 'tool_reference') warn('UNSUPPORTED_BLOCK');
      }
    } else warn('UNSUPPORTED_BLOCK');
    if (stats.toolTextBytes - start > large) warn('LARGE_TOOL_TEXT');
  }
  function isImage(b) {
    const media = b.inlineData ?? b.inline_data ?? b.fileData ?? b.file_data;
    return ['image','input_image','image_url'].includes(b.type) ||
      (object(media) && /^image\//i.test(media.mimeType ?? media.mime_type ?? ''));
  }
  function userContent() {
    previous = 'user';
    position++;
  }
  function content(part, role) {
    visit();
    if (typeof part === 'string') {
      if (role === 'user' && part.trim()) userContent();
      return;
    }
    if (!object(part)) return warn('UNSUPPORTED_BLOCK');
    if (role === 'assistant' || role === 'model') {
      if (part.type === 'tool_use') return call(part.id);
      if (object(part.functionCall)) return call(part.functionCall.id);
      if (typeof part.text === 'string' || ['thinking','redacted_thinking'].includes(part.type)) return;
      return warn('UNSUPPORTED_BLOCK');
    }
    if (role !== 'user') return warn('UNSUPPORTED_BLOCK');
    if (part.type === 'tool_result') return result(part.tool_use_id,part.content,part.is_error === true);
    if (object(part.functionResponse)) {
      const {id,response,parts} = part.functionResponse;
      const payload = response?.content ?? response?.output ?? response?.error;
      result(id,payload,response?.is_error === true || response?.error !== undefined);
      if (Array.isArray(parts)) for (const p of parts) {
        visit();
        if (object(p) && isImage(p)) image(p,true,id);
        else warn('UNSUPPORTED_BLOCK');
      }
      return;
    }
    if (isImage(part)) { image(part,false); userContent(); }
    else if (typeof part.text === 'string') { if (part.text.trim()) userContent(); }
    else warn('UNSUPPORTED_BLOCK');
  }

  for (const row of rows) {
    visit();
    if (!object(row)) { warn('UNSUPPORTED_BLOCK'); continue; }
    if (root === 'input') {
      if (row.type === 'function_call') {
        // Responses references call_id. Interactions uses id instead.
        call(interactions ? row.id : row.call_id);
        continue;
      }
      if (row.type === 'function_call_output') { result(row.call_id,row.output); continue; }
      if (row.type === 'function_result') { result(row.call_id,row.result,row.is_error === true); continue; }
      if (row.type === 'reasoning') continue;
    }
    const role = interactions && row.type === 'user_input' ? 'user'
      : interactions && row.type === 'model_output' ? 'model' : row.role;
    if (role === 'system' || role === 'developer') continue;
    if (root === 'messages' && role === 'tool') { result(row.tool_call_id,row.content); continue; }
    if (role === 'assistant' || role === 'model') {
      finish();
      previous = '';
      if (Array.isArray(row.tool_calls)) {
        for (const tool of row.tool_calls) { visit(); call(tool?.id); }
      }
    }
    const blocks = root === 'contents' ? row.parts : row.content;
    if (Array.isArray(blocks)) {
      for (const b of blocks) content(b,role);
    } else if (typeof blocks === 'string') content(blocks,role);
    else if (!(role === 'assistant' && Array.isArray(row.tool_calls))) warn('UNSUPPORTED_BLOCK');
  }
  finish();
  if (!stats.calls && !stats.results) warn('NO_TOOL_ROUND');
  return {stats,issues,ids,pictures,placements,errors};
}

export function diagnose(after, before) {
  const a = inspect(after);
  const b = before === undefined ? null : inspect(before);
  const findings = [...a.issues].map(([code,count]) => ({code,count,level:'WARN'}));
  const add = (code,count = 1,level = 'WARN') => findings.push({code,count,level});
  if (b) {
    const issues = b.issues;
    if (issues.has('UNSUPPORTED_BLOCK') || issues.has('MISSING_ID')) add('REFERENCE_INCOMPLETE');
    const total = s => s.toolImages + s.userImages;
    const lost = total(b.stats) - total(a.stats);
    if (lost > 0) add('IMAGES_LOST',lost);
    else if (lost < 0) add('IMAGES_ADDED',-lost);
    else if (!same(b.pictures,a.pictures)) add('IMAGE_CHANGED');
    else {
      const moved = a.stats.userImages - b.stats.userImages;
      if (moved > 0) add('IMAGE_TO_USER',moved,'INFO');
      // A normal lift preserves sequence while moving tool images to user level.
      // Totals alone would also pass two images swapped between parallel calls.
      if (a.placements.some(({key,tool,owner},i) => {
        const old = b.placements[i];
        return key !== old.key || (tool && (!old.tool || old.owner !== owner));
      })) add('IMAGE_CONTEXT_CHANGED');
    }
    if (!same(b.ids,a.ids)) add('TOOL_IDS_CHANGED');
    let missing = 0;
    for (const [id,n] of b.errors) if (a.ids.has('r:'+id)) missing += Math.max(0,n-(a.errors.get(id) ?? 0));
    if (missing) add('ERROR_FLAG_MISSING',missing);
  }
  return {
    status: findings.some(f => f.level === 'WARN') ? 'WARN' : 'PASS',
    ...(b ? { before:b.stats } : {}), after:a.stats, findings,
  };
}
