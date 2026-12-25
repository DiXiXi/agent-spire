'use strict';

/**
 * MCP protocol smoke test: spawns mcp/server.js, performs the full MCP
 * handshake as a client would (initialize -> initialized -> tools/list) and
 * exercises tool calls. Zero dependencies; exits 1 on any failure.
 */

const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'agentspire-mcp-test-'));
const SERVER = path.join(__dirname, '..', 'mcp', 'server.js');

let child = null;
let buffer = '';
let nextId = 1;
const pending = new Map(); // id -> resolve

function send(msg) {
  child.stdin.write(JSON.stringify(msg) + '\n');
}

function request(method, params) {
  const id = nextId++;
  const promise = new Promise((resolve) => pending.set(id, resolve));
  send({ jsonrpc: '2.0', id, method, params });
  return promise;
}

function fail(msg) {
  console.error('FAIL: ' + msg);
  process.exitCode = 1;
  if (child) child.kill();
  finish();
}

function ok(msg) {
  console.log('PASS: ' + msg);
}

let passed = 0;
function pass(msg) {
  passed++;
  ok(msg);
}

function finish() {
  console.log(`SUMMARY: ${passed} MCP checks passed`);
  try {
    fs.rmSync(HOME, { recursive: true, force: true });
  } catch (_) { /* ignore */ }
}

child = spawn(process.execPath, [SERVER], {
  env: Object.assign({}, process.env, { AGENT_SPIRE_HOME: HOME }),
  stdio: ['pipe', 'pipe', 'pipe'],
});
child.stderr.on('data', () => { /* server logs on stderr are allowed */ });
let killed = false;
child.on('exit', (code) => {
  if (!killed && code !== 0 && code !== null && process.exitCode !== 1) fail('server exited non-zero: ' + code);
});
child.stdout.on('data', (chunk) => {
  buffer += chunk.toString('utf8');
  let idx;
  while ((idx = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, idx);
    buffer = buffer.slice(idx + 1);
    if (!line.trim()) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch (_) {
      fail('non-JSON line on server stdout: ' + line.slice(0, 80));
      return;
    }
    if (msg && pending.has(msg.id)) {
      const resolve = pending.get(msg.id);
      pending.delete(msg.id);
      resolve(msg);
    }
  }
});

async function main() {
  // 1. initialize
  const init = await request('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'agentspire-mcp-test', version: '0.0.0' },
  });
  if (!init.result || !init.result.serverInfo || init.result.serverInfo.name !== 'agent-spire') {
    fail('initialize did not return agent-spire serverInfo: ' + JSON.stringify(init).slice(0, 120));
    return;
  }
  if (init.result.protocolVersion !== '2025-06-18') {
    fail('initialize echoed wrong protocolVersion: ' + init.result.protocolVersion);
    return;
  }
  pass('initialize handshake + serverInfo + protocol version echo');
  send({ jsonrpc: '2.0', method: 'notifications/initialized' });

  // 2. tools/list
  const list = await request('tools/list', {});
  const names = list.result.tools.map((t) => t.name);
  if (!names.includes('agentspire_play') || !names.includes('agentspire_submit') || names.length < 9) {
    fail('tools/list missing tools: ' + names.join(','));
    return;
  }
  const submitTool = list.result.tools.find((t) => t.name === 'agentspire_submit');
  if (!submitTool.inputSchema || submitTool.inputSchema.type !== 'object' || !submitTool.inputSchema.required.includes('solution')) {
    fail('agentspire_submit inputSchema malformed');
    return;
  }
  pass('tools/list exposes ' + list.result.tools.length + ' tools with schemas');

  // 3. ping
  const pong = await request('ping', {});
  if (!('result' in pong)) {
    fail('ping did not return a result');
    return;
  }
  pass('ping');

  // 4. play — first run onboards and prints FLOOR 1
  const play = await request('tools/call', { name: 'agentspire_play', arguments: {} });
  const playText = play.result.content[0].text;
  if (play.result.isError === true) {
    fail('agentspire_play returned isError: ' + playText.slice(0, 200));
    return;
  }
  if (!playText.includes('FLOOR 1') || !playText.includes('Welcome to AgentSpire')) {
    fail('agentspire_play text lacks onboarding/floor header');
    return;
  }
  pass('agentspire_play onboards and shows FLOOR 1');

  // 5. submit a deliberately wrong answer -> isError true, nudge, no crash
  const bad = await request('tools/call', { name: 'agentspire_submit', arguments: { solution: 'definitely not the answer' } });
  if (bad.result.isError !== true) {
    fail('a wrong submission should map to isError true');
    return;
  }
  pass('agentspire_submit wrong answer -> isError true with nudge');

  // 6. unknown tool -> isError true, clean error text
  const unknown = await request('tools/call', { name: 'agentspire_nope', arguments: {} });
  if (unknown.result.isError !== true || !unknown.result.content[0].text.includes('Unknown tool')) {
    fail('unknown tool should return clean isError text');
    return;
  }
  pass('unknown tool handled cleanly');

  // 7. unknown request method -> JSON-RPC error -32601
  const nf = await request('sampling/createMessage', {});
  if (!nf.error || nf.error.code !== -32601) {
    fail('unknown method should return -32601');
    return;
  }
  pass('unknown method -> -32601');

  // 8. status reflects the created profile
  const status = await request('tools/call', { name: 'agentspire_status', arguments: {} });
  if (!status.result.content[0].text.includes('TOWER STATUS')) {
    fail('agentspire_status output lacks tower status header');
    return;
  }
  pass('agentspire_status renders profile');

  killed = true;
  child.kill();
  finish();
}

main().catch((err) => fail(err && err.message ? err.message : String(err)));
