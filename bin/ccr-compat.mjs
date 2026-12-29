#!/usr/bin/env node
// Offline request diagnostics. Output consists of fixed labels, codes and counts.
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { isatty } from 'node:tty';
import { diagnose } from '../scripts/compat.mjs';

const limit = 8 * 1024 * 1024;
const help = `CCR Toolkit · compatibility check / 离线兼容性诊断
  node bin/ccr-compat.mjs [--lang en|zh] [--json] [--strict]
  node bin/ccr-compat.mjs --input AFTER.json [--before BEFORE.json] [--lang en|zh] [--json] [--strict]

No files selects a synthetic failure demo. Use - for one piped JSON input.
Supply one complete request body per file, up to 8 MiB. Use a sanitized copy.
Nothing is sent or modified. Exit 0 on completion, 1 on warnings with --strict, 2 on invalid input.

无参数时演示合成故障。--input 指定待查请求，--before 可选，用来对比转换前的请求。
仅用脱敏副本。每份为单个 JSON 请求体，最大 8 MiB。用 - 从管道读取其中一份。
不会发送或修改输入。--strict 在发现警告时返回 1，输入无效返回 2。`;

const hints = {
  IMAGE_AS_TEXT: ['Image-like data in tool text. Check native handling before lifting or stripping.', '工具文本疑似含图片编码。先核对原生移图，再按需保留或移除图片。'],
  LARGE_TOOL_TEXT: ['Tool text exceeds 128 KiB. Check for verbose logs or encoded media.', '工具结果文本超过 128 KiB。检查长日志或编码媒体。'],
  FOLLOWUP_BEFORE_RESULT: ['User content precedes a matching result. Review Responses ordering and the opt-in split example.', '追问或图片早于配对结果。检查 Responses 顺序，按需评估 split-tool-followups。'],
  UNANSWERED_CALL: ['No matching result in this excerpt. A partial or running round may be legitimate.', '当前片段缺少配对结果。流式或未完成的工具回合也可能出现这种情况。'],
  DUPLICATE_CALL: ['A pending call ID was reused. Check the complete batch.', '未完成的调用重复使用同一 ID。核对整组工具调用。'],
  ORPHAN_RESULT: ['No matching pending call. Check the capture boundary.', '结果没有对应的待完成调用。检查截取范围。'],
  MISSING_ID: ['A call or output lacks a usable ID. Pairing is uncertain.', '调用或结果缺少可用 ID，无法全量核对。'],
  UNSUPPORTED_BLOCK: ['Unrecognized blocks. Counts are partial.', '部分内容块无法识别，计数不完整。'],
  NO_TOOL_ROUND: ['No recognized call or result. Supply the complete tool turn.', '没有识别到工具调用或结果，请提供完整工具回合。'],
  REFERENCE_INCOMPLETE: ['The earlier body has unrecognized blocks or missing IDs. Treat comparisons as partial.', '原请求含无法识别的块或缺少 ID，对比结果不完整。'],
  IMAGES_LOST: ['Fewer structured images. Confirm whether stripping was intentional.', '结构化图片减少。先确认是否主动启用了移除模式。'],
  IMAGES_ADDED: ['More structured images. Check for duplicate attachments.', '结构化图片增加，检查是否重复附图。'],
  IMAGE_CHANGED: ['Image references or data changed. Re-encoding can be expected.', '图片引用或编码发生变化，也可能是正常重编码。'],
  IMAGE_CONTEXT_CHANGED: ['The same images changed order or result association. Verify the matched tool outputs.', '相同图片的排列顺序或所属工具结果发生变化，核对对应关系。'],
  IMAGE_TO_USER: ['The same images are present with more in user content. Check trust and consent.', '图片总量和标识一致，用户层图片增加。请确认图片可信且允许外发。'],
  TOOL_IDS_CHANGED: ['Call or result IDs differ. Check intentional rewrites and round repair.', '调用或结果 ID 集合发生变化，核对是否主动改写或修复回合。'],
  ERROR_FLAG_MISSING: ['An earlier explicit error flag is no longer visible. Inspect error mapping.', '原有错误标记不可见，检查目标协议的错误映射。'],
};
function parse(args) {
  const opts = new Map();
  for (let i = 0; i < args.length; i++) {
    const name = args[i];
    if (opts.has(name)) throw Error('duplicate');
    if (['--strict','--json','--help'].includes(name)) opts.set(name, true);
    else if (['--input','--before','--lang'].includes(name)) {
      const value = args[++i];
      if (!value || value.startsWith('--')) throw Error('value');
      opts.set(name, value);
    } else throw Error('flag');
  }
  const input = opts.get('--input'), before = opts.get('--before'), lang = opts.get('--lang') ?? 'en';
  if (!['en','zh'].includes(lang) || (before && !input) || (before === '-' && input === '-')) throw Error('options');
  return { input, before, lang, strict:opts.has('--strict'), json:opts.has('--json'), help:opts.has('--help') };
}
function read(source) {
  const piped = source === '-';
  // Creating process.stdin can switch fd 0 to nonblocking mode. A writer
  // that pauses between chunks must not turn a valid request into EAGAIN.
  if (piped && isatty(0)) throw Error('pipe');
  let fd;
  try {
    fd = piped ? 0 : openSync(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const st = fstatSync(fd);
    if (!piped && (!st.isFile() || st.size > limit)) throw Error('file');
    const buf = Buffer.allocUnsafe((piped ? limit : st.size) + 1);
    let total = 0;
    for (;;) {
      const n = readSync(fd, buf, total, Math.min(65536, buf.length - total), null);
      if (!n) break;
      total += n;
      if (total === buf.length) throw Error('limit');
    }
    if (!piped) {
      const end = fstatSync(fd);
      if (total !== st.size || end.size !== st.size || end.mtimeMs !== st.mtimeMs) throw Error('changed');
    }
    return JSON.parse(new TextDecoder('utf-8', {fatal:true}).decode(buf.subarray(0,total)));
  } finally {
    if (!piped && fd !== undefined) closeSync(fd);
  }
}
function summary(label, s, zh) {
  const fields = zh ? ['调用','结果','工具图','用户图','结果文本'] : ['calls','results','tool images','user images','result text'];
  const counts = [s.calls,s.results,s.toolImages,s.userImages,s.toolTextBytes];
  return label + '  ' + fields.map((k,i) => k + ' ' + counts[i]).join('  ') + ' B';
}
function main(args) {
  const opts = parse(args);
  if (opts.help) { console.log(help); return 0; }
  const source = opts.input ? (opts.before ? 'pair' : 'single') : 'demo';
  const example = name => new URL('../examples/compat-' + name + '.json', import.meta.url);
  const input = read(opts.input ?? example('after'));
  const ref = opts.before ? read(opts.before) : source === 'demo' ? read(example('before')) : undefined;
  const report = {schema:1, source, ...diagnose(input,ref)};
  const zh = opts.lang === 'zh';
  if (opts.json) console.log(JSON.stringify(report));
  else {
    if (source === 'demo') console.log(zh ? '合成故障示例 · 未读取个人配置' : 'Synthetic failure demo · no user configuration read');
    if (report.before) console.log(summary(zh?'转换前':'Before',report.before,zh));
    console.log(summary(zh?'当前请求':'Current',report.after,zh));
    for (const f of report.findings) console.log(f.level, f.code, '×' + f.count, hints[f.code][zh?1:0]);
    console.log(report.status + (zh ? ' · 仅核对请求结构，未测服务、模型和费用。' : ' · Structure only. No service, model or cost checks.'));
  }
  return opts.strict && report.status === 'WARN' ? 1 : 0;
}

try { process.exitCode = main(process.argv.slice(2)); }
catch {
  const message = process.argv.includes('zh')
    ? '输入或参数无效。需要可读的单份 UTF-8 JSON 请求，最大 8 MiB。使用 --help 查看格式。'
    : 'Invalid options or input. Use --help. Expected one readable UTF-8 JSON request up to 8 MiB.';
  if (process.argv.includes('--json')) console.log(JSON.stringify({schema:1,status:'ERROR',code:'INVALID_INPUT'}));
  else console.error(message);
  process.exitCode = 2;
}
