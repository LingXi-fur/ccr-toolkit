import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, symlinkSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { diagnose } from '../scripts/compat.mjs';
import { setup } from '../plugins/tool-result-compat/index.mjs';

const entry = fileURLToPath(new URL('../bin/ccr-compat.mjs', import.meta.url));
const read = name => JSON.parse(readFileSync(new URL('../examples/compat-' + name + '.json', import.meta.url)));
const before = read('before');
const after = read('after');
const data = before.messages[2].content[0].content[0].source.data;
const url = 'data:image/png;base64,' + data;
const id = 'example-shot';
const fn = { type: 'function_call', call_id: id, name: 'test' };
const out = { type: 'function_call_output', call_id: id, output: 'ok' };
const ask = { role: 'user', content: 'why' };
const picture = { type: 'input_image', image_url: url };
const codes = result => result.findings.map(f => f.code);
const check = (input, ref) => diagnose(input, ref);
const cli = (args, input = '') => spawnSync(process.execPath, [entry, ...args],
  { cwd: tmpdir(), input, encoding: 'utf8', timeout: 6000, maxBuffer: 16384 });
const nobody = 'private-marker-xx9';
const hidden = r => assert.ok(!JSON.stringify(r).includes(nobody));

test('paired synthetic example exposes serialization, missing image and premature turn', () => {
  const r = check(after, before);
  assert.equal(r.status, 'WARN');
  assert.equal(r.before.toolImages, 1);
  assert.equal(r.after.toolImages, 0);
  assert.equal(r.after.toolTextBytes, Buffer.byteLength(after.input.at(-1).output));
  assert.deepEqual(codes(r).sort(), ['FOLLOWUP_BEFORE_RESULT','IMAGES_LOST','IMAGE_AS_TEXT']);
});
test('an image in an actual Responses output list remains a tool image', () => {
  const r = check({ input:[fn, { ...out, output:[picture] }, ask] }, before);
  assert.equal(r.after.toolImages, 1);
  assert.equal(r.status, 'PASS');
});
test('a user image at the top level is distinguished from a tool image', () => {
  const r = check({ input:[fn, out, { ...ask, content:[picture] }] }, before);
  assert.equal(r.after.userImages, 1);
  assert.deepEqual(codes(r), ['IMAGE_TO_USER']);
  assert.equal(r.status, 'PASS');
});
test('comparison detects replacement even if total image count matches', () => {
  const changed = { ...picture, image_url: 'data:image/png;base64,YQ==' };
  const r = check({ input:[fn, { ...out, output:[changed] }] }, before);
  assert.ok(codes(r).includes('IMAGE_CHANGED'));
});
test('a URL reference is counted without fetching or exposing the URL', () => {
  const r = check({ input:[fn, out, { ...ask, content:[{...picture,image_url:nobody}] }] });
  hidden(r);
  assert.equal(r.after.userImages, 1);
});
test('one follow-up inside a pending parallel group is reported once per affected call', () => {
  const r = check({ input:[fn, { ...fn,call_id:'b' }, out, ask, ask, { ...out,call_id:'b' }] });
  assert.deepEqual(codes(r), ['FOLLOWUP_BEFORE_RESULT']);
  assert.equal(r.findings[0].count, 1);
});
test('an earlier unanswered call is not repaired by a later round reusing its ID', () => {
  const r = check({ input:[fn, ask, fn, out] });
  assert.ok(codes(r).includes('UNANSWERED_CALL'));
});
test('partial round, orphan and repeated calls stay distinct', () => {
  assert.deepEqual(codes(check({ input:[fn] })), ['UNANSWERED_CALL']);
  assert.deepEqual(codes(check({ input:[out] })), ['ORPHAN_RESULT']);
  assert.ok(codes(check({ input:[fn, fn, out] })).includes('DUPLICATE_CALL'));
  assert.equal(check({ input:[fn,out,fn,out] }).status, 'PASS');
});
test('different but individually paired result IDs are detected across conversions', () => {
  const r = check({ input:[{...fn,call_id:'other'}, {...out,call_id:'other'}] }, before);
  assert.ok(codes(r).includes('TOOL_IDS_CHANGED'));
});
test('Chat uses tool_calls IDs, role tool, and UTF-8 lengths', () => {
  const r = check({messages:[
    {role:'assistant',tool_calls:[{id}]},{role:'tool',tool_call_id:id,content:'你好'},
    {role:'user',content:[{type:'image_url',image_url:{url}}]},
  ]}, before);
  assert.equal(r.after.toolTextBytes,6);
  assert.equal(r.after.userImages,1);
  assert.deepEqual(codes(r),['IMAGE_TO_USER']);
});
test('Gemini Generate Content supports image parts and tool results without treating names as IDs', () => {
  const r = check({contents:[
    { role:'model', parts:[{functionCall:{id}}]},
    { role:'user', parts:[{functionResponse:{id,response:{content:'ok'}}},{inlineData:{data,mimeType:'image/png'}}]},
  ]},before);
  assert.deepEqual(codes(r),['IMAGE_TO_USER']);
  assert.ok(codes(check({contents:[{role:'model',parts:[{functionCall:{name:'test'}}]}]})).includes('MISSING_ID'));
});
test('Gemini Interactions preserves result arrays, images and IDs', () => {
  const r=check({input:[
    {type:'function_call',id,name:'test',arguments:{}},
    {type:'function_result',call_id:id,result:[{type:'image',data,mime_type:'image/png'}]},
  ]},before);
  assert.equal(r.after.toolImages,1);
  assert.equal(r.status,'PASS');
});
test('large ordinary tool text is separate from inline image detection', () => {
  const r = check({ input:[fn,{...out,output:'a'.repeat(131073)}] });
  assert.deepEqual(codes(r),['LARGE_TOOL_TEXT']);
  assert.equal(check({ input:[fn,{...out,output:'a'.repeat(131072)}] }).status,'PASS');
});
test('ordinary image words and an actual image typed as a block do not trigger serialization', () => {
  assert.deepEqual(codes(check({input:[fn,{...out,output:'image output was requested'}]})),[]);
  assert.deepEqual(codes(check(before)),[]);
});
test('unsupported blocks and missing IDs cannot produce an unqualified pass', () => {
  assert.equal(check({input:[{ type:'unknown_blob',text:nobody }]}).status,'WARN');
  assert.ok(codes(check({input:[{...fn,call_id:''}]})).includes('MISSING_ID'));
  assert.equal(check({messages:[ask]}).status,'WARN');
});
test('known error flag absent on the matching output is mentioned separately', () => {
  const ref=structuredClone(before);ref.messages[2].content[0].is_error=true;
  assert.ok(codes(check({input:[fn,out]},ref)).includes('ERROR_FLAG_MISSING'));
});
test('diagnoses the shipped lift example and keeps the original input unchanged', async () => {
  const pluginConfig = JSON.parse(readFileSync(new URL('../examples/responses-order.example.json',import.meta.url)));
  const saved=structuredClone(before);
  let body=before;
  for(const tx of setup({pluginConfig}).gatewayRequestTransforms) {
    body=(await tx.transform({body,routedModel:'example-provider/model'}))?.body??body;
  }
  assert.deepEqual(before,saved);
  assert.deepEqual(codes(check(body,before)),['IMAGE_TO_USER']);
});
test('report excludes user strings, request IDs, image references, credentials and metadata', () => {
  const body={input:[{...fn,call_id:nobody,name:nobody},{...out,call_id:nobody,output:nobody}],extra:nobody};
  hidden(check(body,before));
  const r=cli(['--input','-','--json'],JSON.stringify(body));
  hidden(r.stdout+r.stderr);
  assert.equal(r.status,0);
});
test('CLI demo from a different directory is labelled, deterministic and available in Chinese', () => {
  const r=cli(['--json']);
  assert.equal(r.status,0);
  assert.equal(JSON.parse(r.stdout).source,'demo');
  assert.equal(cli(['--strict','--json']).status,1);
  assert.match(cli(['--lang','zh']).stdout,/合成/);
  assert.match(cli(['--help']).stdout,/--before/);
});
test('CLI compares file and stdin, never overwrites the inputs and respects --strict', t => {
  const d = mkdtempSync(join(tmpdir(),'toolkit-'));
  t.after(()=>rmSync(d,{recursive:true,force:true}));
  const file=join(d,nobody+'.json');
  const payload=JSON.stringify(before);
  writeFileSync(file,payload);
  const r=cli(['--input','-','--before',file,'--json','--strict'],JSON.stringify(after));
  assert.equal(r.status,1); hidden(r.stdout+r.stderr);
  assert.equal(JSON.parse(r.stdout).source,'pair');
  assert.equal(cli(['--input',file,'--strict']).status,0);
  assert.equal(readFileSync(file,'utf8'),payload);
});
test('invalid input and unsupported flags return 2 with a fixed diagnostic', () => {
  for(const [args,input] of [
    [['--input','-'],nobody],[['--input','-'],'{}'],[['--input','-'],'{"input":[],"messages":[]}'],
    [['--input','-'],'{"input":[]}'],[['--input','-','--before','-'],'{}'],
    [['--before',nobody],''],[['--wrong',nobody],''],[['--input',nobody],''],
    [['--lang',nobody],''],[['--input','-','--input','-'],'{}'],[['--input','-'],Buffer.from([255])],
  ]) {
    const r=cli([...args,'--json'],input);assert.equal(r.status,2);hidden(r.stdout+r.stderr);
    assert.equal(JSON.parse(r.stdout).status,'ERROR');
  }
});
test('oversized inputs, links and directories are refused without reading their contents into output', t => {
  const d=mkdtempSync(join(tmpdir(),'toolkit-'));
  t.after(()=>rmSync(d,{recursive:true,force:true}));
  const f=join(d,nobody+'.json');writeFileSync(f,'x'.repeat(8388609));
  symlinkSync(f,f+'.link');
  for(const file of [f,f+'.link',d]){
    const r=cli(['--input',file]);assert.equal(r.status,2);hidden(r.stdout+r.stderr);
  }
});

test('Responses item IDs cannot stand in for missing call references', () => {
  const r = check({input:[{type:'function_call',id,name:'test'},out]});
  assert.deepEqual(codes(r),['MISSING_ID','ORPHAN_RESULT']);
});
test('two different images swapped between parallel tool results keep equal counts but warn', () => {
  const other = {...picture,image_url:'data:image/png;base64,YQ=='};
  const pair = (a,b) => ({input:[fn,{...fn,call_id:'b'},
    {...out,output:[a]},{...out,call_id:'b',output:[b]}]});
  const r = check(pair(other,picture),pair(picture,other));
  assert.deepEqual(codes(r),['IMAGE_CONTEXT_CHANGED']);
  assert.equal(r.status,'WARN');
});
test('a tool image moving to another output is detected even if the byte sequence is unchanged', () => {
  const pair = (a,b) => ({input:[fn,{...fn,call_id:'b'},
    {...out,output:a},{...out,call_id:'b',output:b}]});
  assert.deepEqual(codes(check(pair('ok',[picture]),pair([picture],'ok'))),['IMAGE_CONTEXT_CHANGED']);
});
test('an unsupported tool-looking row cannot supply a result in another protocol', () => {
  const r = check({input:[fn,{role:'tool',tool_call_id:id,content:'ok'}]});
  assert.equal(r.after.results,0);
  assert.equal(r.status,'WARN');
});
test('piped JSON accepts a slow producer and a split UTF-8 character', async t => {
  const p = spawn(process.execPath,[entry,'--input','-','--strict','--json'],
    {cwd:tmpdir(),stdio:['pipe','pipe','pipe']});
  t.after(()=>{ if (p.exitCode === null && !p.signalCode) p.kill(); });
  const finished = new Promise((resolve,reject) => {
    p.once('error',reject);
    p.once('close',resolve);
  });
  p.stdin.on('error',()=>{});
  let output='';
  p.stdout.on('data',b=>{output+=b;});
  const b = Buffer.from(JSON.stringify({input:[fn,{...out,output:'完成'}]}));
  const cut = b.indexOf('完') + 1;
  p.stdin.write(b.subarray(0,cut));
  await new Promise(resolve=>setTimeout(resolve,240));
  p.stdin.end(b.subarray(cut));
  assert.equal(await finished,0);
  assert.equal(JSON.parse(output).after.toolTextBytes,6);
});
test('byte cap includes whitespace, and structural limits reject oversized traversals', () => {
  const good=JSON.stringify(before);
  const input=good.padEnd(8*1024*1024);
  const d = cli(['--input','-','--json'],input);
  assert.equal(d.status,0);
  assert.equal(cli(['--input','-','--json'],input+' ').status,2);
  assert.throws(()=>check({input:Array(50001).fill(ask)}));
  assert.throws(()=>check({messages:[{role:'user',content:Array(50000).fill('x')}]}));
});

test('the ordered example reproduces the same image at user level and passes the strict CLI', () => {
  const file = name => fileURLToPath(new URL('../examples/compat-' + name + '.json',import.meta.url));
  const result = cli(['--input',file('ordered'),'--before',file('before'),'--strict','--json']);
  assert.equal(result.status,0);
  const report = JSON.parse(result.stdout);
  assert.equal(report.status,'PASS');
  assert.deepEqual(report.findings,[{code:'IMAGE_TO_USER', count:1, level:'INFO'}]);
  assert.equal(report.after.userImages,1);
  assert.equal(report.after.toolImages,0);
  assert.equal(report.after.results,1);
});
