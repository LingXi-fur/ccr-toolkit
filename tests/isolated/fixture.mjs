// Launched only by run.py in an unprivileged, networkless Linux container.
// No production paths, credentials, diagnostics, or request bodies leave the fixture.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import { setTimeout as pause } from 'node:timers/promises';
import { crc32, deflateSync } from 'node:zlib';
import { diagnose } from '../../scripts/compat.mjs';

const host = '127.0.0.1';
const home = '/lab/home';
const root = home + '/.claude-code-router';
const secret = randomBytes(24).toString('hex');
const read = file => fs.readFileSync(file, 'utf8');
const verify = ok => { if (!ok) throw Error('check failed'); };
const say = line => console.log('CHECK ' + line);
const LIFT = 'lift-tool-images';
const STRIP = 'strip-tool-images';
const REPAIR = 'fix-partial-tool-rounds';
const SPLIT = 'split-tool-followups';
const profiles = {
  control: [], strip: [STRIP], lift: [LIFT], repair: [REPAIR], split: [SPLIT],
  compact: [STRIP, REPAIR], ordered: [LIFT, SPLIT], complete: [LIFT, REPAIR, SPLIT],
  chat: [LIFT], nativechat: [], messages: [LIFT],
};

async function checkIsolation() {
  verify(process.cwd() === '/lab' && process.platform === 'linux' && process.getuid() === 1000);
  verify(process.versions.modules === '137');
  const interfaces = Object.keys(os.networkInterfaces());
  verify(interfaces.length === 1 && interfaces[0] === 'lo');
  const status = read('/proc/self/status');
  verify(/NoNewPrivs:\s+1/.test(status) && /CapEff:\s+0+\s/.test(status));
  const mounts = read('/proc/self/mountinfo').trim().split('\n').map(l => l.split(' '));
  verify(mounts.some(f => f[4] === '/' && f[5].split(',').includes('ro')));
  for (const d of ['/lab','/tmp']) verify(mounts.some(f => f[4] === d && f.includes('tmpfs')));
  verify(!fs.existsSync('/var/run/docker.sock'));
  let blocked;
  try {
    fs.writeFileSync('/ccr-sentinel-' + randomBytes(8).toString('hex'), 'test', {flag:'wx'});
  } catch (e) { blocked = e.code; }
  verify(['EROFS','EACCES','EPERM'].includes(blocked));
  // The only interface is loopback. A route to the documentation-only address must fail.
  const outbound = await new Promise(resolve => {
    const socket = net.createConnection({host:'192.0.2.1', port:9});
    const finish = code => { socket.destroy(); resolve(code); };
    socket.once('error', e => finish(e.code)).once('connect', () => finish('connected'));
    socket.setTimeout(800, () => finish('timeout'));
  });
  verify(['ENETUNREACH','EHOSTUNREACH','EPERM','EACCES'].includes(outbound));
  say('isolation');
}

function owns(pid, port) {
  const addr = '0100007F:' + port.toString(16).toUpperCase().padStart(4,'0');
  const table = read('/proc/net/tcp').trim().split('\n').slice(1).map(row => row.trim().split(/\s+/))
    .filter(row => row[3] === '0A' && row[1] === addr);
  if (table.length !== 1) return false;
  const target = 'socket:[' + table[0][9] + ']';
  const dir = '/proc/' + pid + '/fd/';
  try {
    return fs.readdirSync(dir).some(fd => {
      try { return fs.readlinkSync(dir + fd) === target; } catch { return false; }
    });
  } catch { return false; }
}

function ownedListeners(child, port) {
  if (child.exitCode !== null || child.signalCode || !owns(process.pid, port) ||
      !owns(child.pid, 3456) || !owns(child.pid, 3458)) return false;
  return fs.readdirSync('/proc').filter(n => /^[0-9]+$/.test(n)).some(pid => {
    try {
      return read('/proc/' + pid + '/status').includes('PPid:\t' + child.pid + '\n') && owns(pid,3457);
    } catch { return false; }
  });
}

function protocol(name) {
  if (name === 'chat' || name === 'nativechat') return 'openai_chat_completions';
  return name === 'messages' ? 'anthropic_messages' : 'openai_responses';
}

function config(port) {
  const baseUrl = 'http://127.0.0.1:' + port + '/v1';
  const providers = Object.keys(profiles).map(name => ({
    name, id:name, type:protocol(name), baseUrl, apiKey:'synthetic-only', models:['vision'],
    protocolDetectionMode:'manual', autoFetchModels:false, autoFetchKnownModels:false,
    capabilities:[{type:protocol(name), baseUrl, source:'manual'}],
  }));
  const plugins = Object.entries(profiles).filter(([,steps]) => steps.length).map(([name,transforms]) => ({
    id:'check-' + name, module:'/lab/toolkit/plugins/tool-result-compat/index.mjs', enabled:true,
    surfaces:['gateway'], permissions:['trusted-code','gateway-request-transforms'],
    config:{providers:[name],transforms},
  }));
  return {
    HOST:host, PORT:3456, APIKEY:secret, API_TIMEOUT_MS:6000, autoStart:false, launchAtLogin:false,
    gateway:{host, port:3456, coreHost:host, corePort:3457, enabled:true},
    Providers:providers, plugins,
    Router:{builtInRules:{'claude-code':{enabled:false},codex:{enabled:false}}, rules:[], fallback:{mode:'off',models:[],retryCount:1}},
    profile:{enabled:false,claudeCode:{enabled:false},codex:{enabled:false},profiles:[]},
    observability:{requestLogBodyCapture:'none',requestLogs:false,agentAnalysis:false},
  };
}

// Generate distinct valid one-pixel RGB PNGs. Compare bytes, not just counts.
function number(n) {
  const buf = Buffer.alloc(4);
  buf.writeUInt32BE(n);
  return buf;
}
function chunk(type, data) {
  const item = Buffer.concat([Buffer.from(type), data]);
  return Buffer.concat([number(data.length), item, number(crc32(item))]);
}
function picture(red) {
  const bytes = Buffer.concat([
    Buffer.from([137,80,78,71,13,10,26,10]),
    chunk('IHDR',Buffer.concat([number(1),number(1),Buffer.from([8,2,0,0,0])])),
    chunk('IDAT',deflateSync(Buffer.from([0,red,8,5]))), chunk('IEND',Buffer.alloc(0)),
  ]);
  return {type:'image',source:{type:'base64',media_type:'image/png',data:bytes.toString('base64')}};
}
const text = value => ({ type:'text', text:value });
const call = id => ({ type:'tool_use', name:'pixel', id, input:{} });
const result = (id, content) => ({ type:'tool_result', tool_use_id:id, content });
const equal = (a,b) => JSON.stringify(a) === JSON.stringify(b);

function input(name, sample) {
  const calls = [call('test_a')];
  const blocks = [result('test_a', sample === 'text' ? [text('caption')] : [picture(11)])];
  if (sample === 'parallel') {
    calls.push(call('test_b'));
    blocks[0].content.push(text('caption'),picture(22));
    blocks.push(result('test_b',[picture(33)]));
  }
  if (sample === 'partial') calls.push(call('pending'));
  if (sample !== 'partial') blocks.push(text('followup'));
  if (sample === 'parallel') blocks.push(picture(44));
  return {
    model:name + '/vision',max_tokens:32,stream:sample === 'stream',
    tools:[{name:'pixel',input_schema:{type:'object',properties:{}}}],
    messages:[{role:'user',content:'begin'}, {role:'assistant',content:calls}, {role:'user',content:blocks}],
  };
}

const answer = 'synthetic-ok';
function response(path) {
  const usage = {input_tokens:1,output_tokens:1};
  if (path === '/v1/messages') return {
    id:'msg_lab',type:'message',role:'assistant',model:'vision',
    content:[text(answer)],stop_reason:'end_turn',stop_sequence:null,usage,
  };
  if (path === '/v1/chat/completions') return {
    id:'chatcmpl_lab',object:'chat.completion',created:1700000000,model:'vision',
    choices:[{index:0,message:{role:'assistant',content:answer},finish_reason:'stop'}],
    usage:{prompt_tokens:1,completion_tokens:1,total_tokens:2},
  };
  verify(path === '/v1/responses');
  return {object:'response',id:'resp_lab',created_at:1700000000,model:'vision',status:'completed',
    output:[{type:'message',id:'msg_lab',role:'assistant',status:'completed',
      content:[{type:'output_text',text:answer,annotations:[]}]}],usage:{...usage,total_tokens:2}};
}

// These checks run on the mock's received body. No body or header is logged.
function observe(path, body, name, sample) {
  const kind = protocol(name);
  const endpoint = kind === 'openai_responses' ? '/v1/responses'
    : kind === 'openai_chat_completions' ? '/v1/chat/completions' : '/v1/messages';
  verify(endpoint === path);
  const report = diagnose(body);
  const ids = sample === 'parallel' ? ['test_a','test_b'] : ['test_a'];
  const calls = [], results = [], images = [], markers = [];
  const tool = (id,s) => { results.push(id); markers.push(s); };
  for (const row of body.input ?? body.messages) {
    if (row.type === 'function_call') calls.push(row.call_id);
    if (row.type === 'function_call_output') tool(row.call_id,row.output);
    if (row.role === 'tool') tool(row.tool_call_id,row.content);
    for (const part of row.tool_calls ?? []) calls.push(part.id);
    for (const part of Array.isArray(row.content) ? row.content : []) {
      if (part.type === 'tool_use') calls.push(part.id);
      if (part.type === 'tool_result') tool(part.tool_use_id,part.content);
      if (part.type === 'image') images.push(part.source.data);
      if (part.type === 'input_image') images.push(part.image_url.split(',')[1]);
      if (part.type === 'image_url') images.push(part.image_url.url.split(',')[1]);
    }
  }
  const incomplete = name === 'control' && sample === 'partial';
  const expectedCalls = incomplete ? [...ids,'pending'] : ids;
  verify(equal(calls,expectedCalls) && equal(results,ids));
  const steps = profiles[name];
  const colors = sample === 'text' || steps.includes(STRIP) ? [] : sample === 'parallel' ? [11,22,33,44] : [11];
  verify(equal(images,colors.map(c => picture(c).source.data)));
  const observed = JSON.stringify(markers);
  verify(observed.includes('Tool result 1, image 1 attached below') === (steps.includes(LIFT) && sample !== 'text'));
  verify(observed.includes('[image omitted]') === steps.includes(STRIP));
  verify(!observed.includes('iVBOR'));
  verify(observed.includes('caption') === ['parallel','text'].includes(sample));
  const userRows = (body.input ?? body.messages).filter(row => row.role === 'user');
  const userText = userRows.map(row => Array.isArray(row.content)
    ? row.content.map(part => part.text ?? '').join(' ') : row.content).join(' ');
  verify(userText.includes('followup') === (sample !== 'partial'));
  if (sample === 'parallel') {
    verify(JSON.stringify(markers[0]).includes('Tool result 1, image 2 attached below'));
    verify(JSON.stringify(markers[1]).includes('Tool result 2, image 1 attached below'));
  }
  // CCR's built-in image handling can generate a separate user part even
  // when a partial round has no explicit follow-up.
  const early = kind === 'openai_responses' && !steps.includes(SPLIT) &&
    (sample !== 'partial' || !steps.includes(STRIP));
  if (kind === 'openai_responses') {
    // Prove actual ordering independently of the diagnostics under test.
    const last = body.input.findLastIndex(item => item.type === 'function_call_output');
    const afterCall = body.input.findIndex(item => item.type === 'function_call') + 1;
    const followup = body.input.findIndex((item,i) => i >= afterCall && item.role === 'user');
    const hasFollowup = sample !== 'partial' || colors.length > 0;
    verify((followup >= 0) === hasFollowup);
    if (hasFollowup) verify(early ? followup < last : followup > last);
  }
  const warnings = early ? ['FOLLOWUP_BEFORE_RESULT'] : [];
  if (incomplete) warnings.push('UNANSWERED_CALL');
  verify(equal(report.findings.map(f => f.code),warnings));
  verify(report.after.calls === expectedCalls.length && report.after.results === ids.length);
  verify(Boolean(body.stream) === (sample === 'stream'));
}

function streamAnswer(res,value) {
  const item = value.output[0], part = item.content[0];
  const refs = {output_index:0,item_id:item.id,content_index:0};
  let sequence = 0;
  res.writeHead(200,{'content-type':'text/event-stream','cache-control':'no-cache'});
  const emit = (type,payload) => res.write('event: ' + type + '\ndata: ' +
    JSON.stringify({type,sequence_number:sequence++,...payload}) + '\n\n');
  emit('response.created',{response:{...value,status:'in_progress',output:[],usage:null}});
  emit('response.output_item.added',{output_index:0,item:{...item,status:'in_progress',content:[]}});
  emit('response.content_part.added',{...refs,part:{...part,text:''}});
  emit('response.output_text.delta',{...refs,delta:answer.slice(0,4)});
  emit('response.output_text.delta',{...refs,delta:answer.slice(4)});
  emit('response.output_text.done',{...refs,text:answer});
  emit('response.content_part.done',{...refs,part});
  emit('response.output_item.done',{output_index:0,item});
  emit('response.completed',{response:value});
  res.end();
}

async function verifyStream(response) {
  verify(response.headers.get('content-type')?.startsWith('text/event-stream'));
  const lines = (await response.text()).split(/\r?\n/);
  const events = lines.filter(s => s.startsWith('data:')).map(s => JSON.parse(s.slice(5)));
  verify(events[0]?.type === 'message_start' && events.at(-1)?.type === 'message_stop');
  verify(!events.some(e => e.type === 'error'));
  const text = events.filter(e => e.type === 'content_block_delta').map(e => e.delta?.text).join('');
  verify(text === answer);
}

let active;
let requests = 0, unexpected = false;
async function receive(req,res) {
  const expected = active;
  try {
    verify(expected && req.method === 'POST' && !expected.received);
    expected.received = true;
    requests++;
    let length = 0;
    const chunks = [];
    for await (const b of req) {
      length += b.length;
      verify(length <= 98304);
      chunks.push(b);
    }
    observe(req.url,JSON.parse(Buffer.concat(chunks).toString('utf8')),expected.name,expected.sample);
    const value = response(req.url);
    expected.valid = true;
    if (expected.sample === 'stream') return streamAnswer(res,value);
    res.writeHead(200,{'content-type':'application/json'});
    res.end(JSON.stringify(value));
  } catch {
    unexpected = true;
    res.writeHead(400);
    res.end();
  }
}

const cases = [
  ['control','image'], ['control','partial'], ['lift','image'], ['strip','image'], ['split','text'],
  ['repair','partial'], ['compact','partial'], ['complete','partial'],
  ['ordered','image'], ['ordered','parallel'], ['ordered','stream'], ['nativechat','image'],
  ['chat','parallel'], ['messages','image'],
];

let server, child;
let phase = 'isolation';
async function main() {
  await checkIsolation();
  fs.mkdirSync(root,{recursive:true,mode:0o700});
  phase = 'listener';
  server = http.createServer(receive);
  await new Promise((resolve,reject) => {
    server.once('error',reject);
    server.listen(0,host,resolve);
  });
  const port = server.address().port;
  verify(owns(process.pid,port));
  fs.writeFileSync(root + '/config.json',JSON.stringify(config(port)),{flag:'wx',mode:0o600});
  phase = 'startup';
  const env = {
    PATH:'/usr/local/bin:/usr/bin:/bin', HOME:home, LANG:'C.UTF-8', TMPDIR:'/tmp',
    CCR_INTERNAL_HOME_DIR:home, CCR_INTERNAL_USER_DATA_DIR:root + '/app-data',
    CCR_INTERNAL_APP_DATA_DIR:home + '/.config', NODE_NO_WARNINGS:'1',
  };
  child = spawn(process.execPath, [
    '/lab/ccr/dist/main/cli.js','serve','--host',host,'--port','3458','--no-open','--gateway',
  ], {cwd:home,env,stdio:'ignore'});
  const until = Date.now() + 20000;
  while (child.exitCode === null && !child.signalCode && Date.now() < until) {
    if (ownedListeners(child,port)) break;
    await pause(120);
  }
  verify(ownedListeners(child,port) && !unexpected);
  say('listeners');
  for (const [name,sample] of cases) {
    phase = name + '-' + sample;
    verify(ownedListeners(child,port) && !unexpected);
    active = {name,sample};
    const result = await fetch('http://127.0.0.1:3456/v1/messages', {
      method:'POST', headers:{'content-type':'application/json','anthropic-version':'2023-06-01','x-api-key':secret},
      body:JSON.stringify(input(name,sample)), signal:AbortSignal.timeout(9500),
    });
    verify(result.status === 200 && active.valid && !unexpected);
    if (sample === 'stream') await verifyStream(result);
    else {
      const returned = await result.json();
      verify(returned.content?.some(block => block.type === 'text' && block.text === answer));
    }
    active = undefined;
    say(phase);
  }
  verify(requests === cases.length && !unexpected);
}

try {
  await main();
} catch {
  console.log('FAIL ' + phase);
  process.exitCode = 1;
} finally {
  if (child && child.exitCode === null && !child.signalCode) {
    child.kill('SIGTERM');
    for (let i = 0; i < 45 && child.exitCode === null && !child.signalCode; i++) await pause(100);
    if (child.exitCode === null && !child.signalCode) {
      child.kill('SIGKILL');
      process.exitCode = 1;
    }
  }
  if (server) { server.closeAllConnections(); server.close(); }
  if (unexpected) process.exitCode = 1;
  if (!process.exitCode) say('shutdown');
}
