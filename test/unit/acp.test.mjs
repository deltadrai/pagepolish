import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { AcpConnection, RpcError, methodNotFound } from '../../src/agent/acp.mjs';
import { decidePermission } from '../../src/agent/policy.mjs';
import { tmpDir } from '../helpers.mjs';

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fake-acp-agent.mjs');

// A connection wired to two in-memory pipes: `toUs` is what the peer says,
// `fromUs` what we sent (as parsed lines).
function pipes(handlers = {}) {
  const toUs = new PassThrough();
  const fromUs = new PassThrough();
  const sent = [];
  let text = '';
  fromUs.on('data', (d) => { text += d; });
  const logs = [];
  const conn = new AcpConnection(toUs, fromUs, { log: (m) => logs.push(m), ...handlers });
  const lines = () => text.split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  return { conn, toUs, fromUs, sent, lines, logs, tick, say: (o) => toUs.write(`${JSON.stringify(o)}\n`) };
}

test('requests get integer ids from 1 and are answered by id, in any order', async () => {
  const p = pipes();
  const a = p.conn.request('one', { x: 1 });
  const b = p.conn.request('two');
  await p.tick();
  assert.deepEqual(p.lines(), [
    { jsonrpc: '2.0', id: 1, method: 'one', params: { x: 1 } },
    { jsonrpc: '2.0', id: 2, method: 'two' },
  ]);
  p.say({ jsonrpc: '2.0', id: 2, result: 'second' });
  p.say({ jsonrpc: '2.0', id: 1, result: { ok: true } });
  assert.equal(await b, 'second');
  assert.deepEqual(await a, { ok: true });
});

test('an error response rejects with its code', async () => {
  const p = pipes();
  const r = p.conn.request('x');
  p.say({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'auth required', data: { a: 1 } } });
  await assert.rejects(r, (err) => err instanceof RpcError && err.code === -32000 && err.message === 'auth required' && err.data.a === 1);
});

test('notify sends a message without id', async () => {
  const p = pipes();
  p.conn.notify('session/cancel', { sessionId: 's' });
  await p.tick();
  assert.deepEqual(p.lines(), [{ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 's' } }]);
});

test('incoming requests are answered from onRequest, ids echoed as given', async () => {
  const p = pipes({
    onRequest: async (method, params) => {
      if (method === 'echo') return params;
      if (method === 'nothing') return undefined;
      if (method === 'boom') throw new Error('kaput');
      if (method === 'coded') throw new RpcError(-32602, 'bad params');
      throw methodNotFound(method);
    },
  });
  p.say({ jsonrpc: '2.0', id: 'abc', method: 'echo', params: { v: 1 } });
  p.say({ jsonrpc: '2.0', id: 7, method: 'nothing' });
  p.say({ jsonrpc: '2.0', id: 8, method: 'boom' });
  p.say({ jsonrpc: '2.0', id: 9, method: 'coded' });
  p.say({ jsonrpc: '2.0', id: 10, method: 'unknown/thing' });
  await p.tick();
  await p.tick();
  const byId = Object.fromEntries(p.lines().map((m) => [m.id, m]));
  assert.deepEqual(byId.abc, { jsonrpc: '2.0', id: 'abc', result: { v: 1 } });
  assert.deepEqual(byId[7], { jsonrpc: '2.0', id: 7, result: null });
  assert.deepEqual(byId[8].error, { code: -32603, message: 'kaput' });
  assert.deepEqual(byId[9].error, { code: -32602, message: 'bad params' });
  assert.equal(byId[10].error.code, -32601);
});

test('requests without any handler are answered with method not found', async () => {
  const p = pipes();
  p.say({ jsonrpc: '2.0', id: 1, method: 'fs/read_text_file', params: {} });
  p.say({ jsonrpc: '2.0', id: 2, method: 'fs/write_text_file', params: { sessionId: 's', path: 'index.html', content: 'x' } });
  await p.tick();
  assert.deepEqual(p.lines().map((m) => m.error.code), [-32601, -32601]);
});

test('fs requests are refused when the handler only knows the permission method', async () => {
  const p = pipes({ onRequest: (method) => { throw methodNotFound(method); } });
  p.say({ jsonrpc: '2.0', id: 'w', method: 'fs/write_text_file', params: { path: '/etc/x', content: 'x' } });
  await p.tick();
  assert.deepEqual(p.lines(), [{ jsonrpc: '2.0', id: 'w', error: { code: -32601, message: 'Method not found: fs/write_text_file' } }]);
});

test('a result that cannot be serialised becomes an internal error, not a crash', async () => {
  const p = pipes({ onRequest: (method) => (method === 'big' ? { n: 10n } : (() => { const o = {}; o.self = o; return o; })()) });
  p.say({ jsonrpc: '2.0', id: 1, method: 'big' });
  p.say({ jsonrpc: '2.0', id: 2, method: 'cycle' });
  await p.tick();
  await p.tick();
  const lines = p.lines();
  assert.deepEqual(lines.map((m) => [m.id, m.error?.code]), [[1, -32603], [2, -32603]]);
});

test('request() with params that cannot be serialised rejects and leaves nothing pending', async () => {
  const p = pipes();
  await assert.rejects(p.conn.request('x', { n: 1n }), /BigInt/);
  const ok = p.conn.request('y');
  p.say({ jsonrpc: '2.0', id: 2, result: 'fine' });
  assert.equal(await ok, 'fine');
});

test('notifications reach onNotification; a throwing handler does not break the connection', async () => {
  const seen = [];
  const p = pipes({ onNotification: (m, params) => { seen.push([m, params]); if (m === 'bad') throw new Error('x'); } });
  p.say({ jsonrpc: '2.0', method: 'bad' });
  p.say({ jsonrpc: '2.0', method: 'session/update', params: { n: 1 } });
  const r = p.conn.request('x');
  p.say({ jsonrpc: '2.0', id: 1, result: 1 });
  assert.equal(await r, 1);
  assert.deepEqual(seen, [['bad', undefined], ['session/update', { n: 1 }]]);
  assert.equal(p.logs.length, 1);
});

test('framing: CRLF, split chunks, split multibyte characters, several lines per chunk', async () => {
  const seen = [];
  const p = pipes({ onNotification: (m, params) => seen.push(params.t) });
  const wire = Buffer.from('{"method":"n","params":{"t":"zürich ✓"}}\r\n{"method":"n","params":{"t":"two"}}\n{"method":"n",');
  p.toUs.write(wire.subarray(0, 24)); // inside "ü"
  p.toUs.write(wire.subarray(24, wire.length - 1));
  p.toUs.write(wire.subarray(wire.length - 1));
  p.toUs.write('"params":{"t":"three"}}\n\n   \n');
  await p.tick();
  assert.deepEqual(seen, ['zürich ✓', 'two', 'three']);
});

test('lines that are not JSON are ignored and logged once, truncated', async () => {
  const seen = [];
  const p = pipes({ onNotification: (m) => seen.push(m) });
  p.say({ jsonrpc: '2.0', method: 'before' });
  p.toUs.write(`Loading model ${'x'.repeat(5000)}\n`);
  p.toUs.write('another banner\n');
  p.toUs.write('[1,2]\n42\nnull\n"str"\n');
  p.say({ jsonrpc: '2.0', method: 'after' });
  await p.tick();
  assert.deepEqual(seen, ['before', 'after']);
  assert.equal(p.logs.length, 1);
  assert.ok(p.logs[0].length < 400);
  assert.match(p.logs[0], /Loading model/);
});

test('a line over 16 MiB closes the connection with an error', async () => {
  const p = pipes();
  const pending = p.conn.request('x');
  const chunk = Buffer.alloc(1024 * 1024, 'a');
  for (let i = 0; i < 17; i++) p.toUs.write(chunk);
  await assert.rejects(pending, /16 MiB/);
  assert.match((await p.conn.closed).message, /16 MiB/);
  await assert.rejects(p.conn.request('y'), /closed/);
});

test('a line of exactly 16 MiB still works', async () => {
  const seen = [];
  const p = pipes({ onNotification: (m, params) => seen.push(params.pad.length) });
  const head = '{"method":"n","params":{"pad":"';
  const tail = '"}}';
  const pad = 16 * 1024 * 1024 - head.length - tail.length;
  p.toUs.write(Buffer.concat([Buffer.from(head), Buffer.alloc(pad, 'a'), Buffer.from(`${tail}\n`)]));
  await p.tick();
  assert.deepEqual(seen, [pad]);
});

test('end of stream rejects pending requests and resolves closed with null', async () => {
  const p = pipes();
  const pending = p.conn.request('x');
  p.toUs.end();
  await assert.rejects(pending, /closed/);
  assert.equal(await p.conn.closed, null);
  await assert.rejects(p.conn.request('y'), /closed/);
  p.conn.notify('z'); // ignored, no throw
});

test('close() rejects pending requests and ends our side', async () => {
  const p = pipes();
  const pending = p.conn.request('x');
  const ended = new Promise((resolve) => p.fromUs.on('end', resolve));
  p.fromUs.resume();
  p.conn.close();
  await assert.rejects(pending, /closed/);
  await ended;
  p.conn.close();
});

test('a broken stream closes the connection with that error', async () => {
  const p = pipes();
  const pending = p.conn.request('x');
  p.toUs.destroy(new Error('pipe broke'));
  await assert.rejects(pending, /pipe broke/);
  assert.equal((await p.conn.closed).message, 'pipe broke');
});

// The fake agent, over real pipes.
function startAgent(t, steps, { env = {}, onRequest, workdir } = {}) {
  const dir = tmpDir('fake-agent-');
  const script = path.join(dir, 'script.json');
  const logFile = path.join(dir, 'log.ndjson');
  fs.writeFileSync(script, JSON.stringify(steps));
  const child = spawn(process.execPath, [FAKE], {
    env: { PATH: process.env.PATH, FAKE_ACP_SCRIPT: script, FAKE_ACP_LOG: logFile, ...env },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  t.after(() => child.kill());
  const updates = [];
  const conn = new AcpConnection(child.stdout, child.stdin, {
    onNotification: (method, params) => { if (method === 'session/update') updates.push(params.update); },
    onRequest: onRequest ?? ((method, params) => {
      if (method === 'session/request_permission') return decidePermission(params, workdir);
      throw methodNotFound(method);
    }),
  });
  const events = () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  const setScript = (s) => fs.writeFileSync(script, JSON.stringify(s));
  return { child, conn, updates, events, setScript, dir };
}

const text = (updates) => updates.filter((u) => u.sessionUpdate === 'agent_message_chunk').map((u) => u.content.text);

test('AcpConnection round trip with the fake agent', async (t) => {
  const workdir = tmpDir('work-');
  const agent = startAgent(t, [{ say: 'hi' }], { workdir });
  const init = await agent.conn.request('initialize', {
    protocolVersion: 1, clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: false },
  });
  assert.equal(init.protocolVersion, 1);
  assert.equal(init.agentCapabilities.loadSession, true);
  const { sessionId } = await agent.conn.request('session/new', { cwd: workdir, mcpServers: [] });
  assert.ok(sessionId);
  const done = await agent.conn.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'polish it' }] });
  assert.deepEqual(done, { stopReason: 'end_turn' });
  assert.deepEqual(text(agent.updates), ['hi']);
  const events = agent.events();
  assert.deepEqual(events.find((e) => e.event === 'initialize').clientCapabilities.terminal, false);
  assert.deepEqual(events.find((e) => e.event === 'session/new'), { event: 'session/new', cwd: workdir, mcpServers: [] });
  assert.equal(events.find((e) => e.event === 'prompt').text, 'polish it');
  const loaded = await agent.conn.request('session/load', { sessionId, cwd: workdir, mcpServers: [] });
  assert.deepEqual(loaded, {});
  await assert.rejects(agent.conn.request('nonsense'), (err) => err.code === -32601);
});

test('the policy answers the fake agent; its fs requests are refused', async (t) => {
  const workdir = fs.realpathSync(tmpDir('work-'));
  fs.writeFileSync(path.join(workdir, 'index.html'), 'old');
  const agent = startAgent(t, [
    { permission: { kind: 'edit', path: 'index.html' } },
    { permission: { kind: 'execute', path: 'index.html' } },
    { permission: { kind: 'read', path: '/etc/hostname' } },
    { permission: { kind: 'fetch' } },
    { read: 'index.html' },
    { write: ['index.html', 'overwritten'] },
    { local: [path.join(workdir, 'direct.html'), 'by the agent itself'] },
  ], { workdir });
  await agent.conn.request('initialize', { protocolVersion: 1 });
  const { sessionId } = await agent.conn.request('session/new', { cwd: workdir, mcpServers: [] });
  assert.equal((await agent.conn.request('session/prompt', { sessionId, prompt: [] })).stopReason, 'end_turn');
  const log = agent.events().filter((e) => e.event !== 'prompt' && e.event !== 'initialize' && e.event !== 'session/new');
  assert.deepEqual(log.slice(0, 4).map((e) => e.outcome.optionId), ['allow', 'reject', 'reject', 'reject']);
  assert.equal(log[4].event, 'read');
  assert.equal(log[4].ok, false);
  assert.match(log[4].error, /Method not found/);
  assert.equal(log[5].event, 'write');
  assert.equal(log[5].ok, false);
  assert.match(log[5].error, /Method not found/);
  assert.equal(fs.readFileSync(path.join(workdir, 'index.html'), 'utf8'), 'old', 'nothing was written for the agent');
  assert.deepEqual(log[6], { event: 'local', path: path.join(workdir, 'direct.html'), ok: true });
  assert.equal(fs.readFileSync(path.join(workdir, 'direct.html'), 'utf8'), 'by the agent itself');
  const announced = agent.updates.filter((u) => u.sessionUpdate === 'tool_call');
  assert.equal(announced.length, 4, 'every permission request is preceded by a tool_call update');
  assert.equal(announced[0].kind, 'edit');
});

test('the fake agent ignores garbage input instead of crashing', async (t) => {
  const dir = tmpDir('work-');
  const agent = startAgent(t, [{ say: 'still here' }], { workdir: dir });
  agent.child.stdin.write('not json\n[1]\nnull\n{"jsonrpc":"2.0","id":99,"method":"initialize"}\n');
  await agent.conn.request('initialize', { protocolVersion: 1 });
  const { sessionId } = await agent.conn.request('session/new', { cwd: dir, mcpServers: [] });
  await agent.conn.request('session/prompt', { sessionId, prompt: [] });
  assert.deepEqual(text(agent.updates), ['still here']);
  assert.ok(agent.events().some((e) => e.event === 'ignored'));
});

test('probes show what the agent process can see', async (t) => {
  const dir = tmpDir('probe-');
  fs.writeFileSync(path.join(dir, 'f.txt'), 'content');
  const agent = startAgent(t, [{ probe: 'env' }, { probe: `file:${path.join(dir, 'f.txt')}` }, { probe: 'file:/nonexistent/x' }], {
    env: { VISIBLE: 'yes' }, workdir: dir,
  });
  await agent.conn.request('initialize', { protocolVersion: 1 });
  const { sessionId } = await agent.conn.request('session/new', { cwd: dir, mcpServers: [] });
  await agent.conn.request('session/prompt', { sessionId, prompt: [] });
  const [env, file, missing] = text(agent.updates);
  assert.match(env, /"VISIBLE":"yes"/);
  assert.match(file, /ok content$/);
  assert.match(missing, /error ENOENT$/);
});

test('session/cancel ends a sleeping prompt with stopReason cancelled', async (t) => {
  const dir = tmpDir('work-');
  const agent = startAgent(t, [{ say: 'before' }, { sleep: 60000 }, { say: 'after' }], { workdir: dir });
  await agent.conn.request('initialize', { protocolVersion: 1 });
  const { sessionId } = await agent.conn.request('session/new', { cwd: dir, mcpServers: [] });
  const prompt = agent.conn.request('session/prompt', { sessionId, prompt: [] });
  while (!text(agent.updates).includes('before')) await new Promise((r) => setTimeout(r, 10));
  agent.conn.notify('session/cancel', { sessionId });
  assert.deepEqual(await prompt, { stopReason: 'cancelled' });
  assert.deepEqual(text(agent.updates), ['before']);
  // A later prompt runs normally.
  agent.setScript([{ say: 'again' }]);
  assert.equal((await agent.conn.request('session/prompt', { sessionId, prompt: [] })).stopReason, 'end_turn');
});

test('an agent that exits abruptly rejects the pending prompt', async (t) => {
  const dir = tmpDir('work-');
  const agent = startAgent(t, [{ say: 'one' }, { exit: 3 }], { workdir: dir });
  await agent.conn.request('initialize', { protocolVersion: 1 });
  const { sessionId } = await agent.conn.request('session/new', { cwd: dir, mcpServers: [] });
  await assert.rejects(agent.conn.request('session/prompt', { sessionId, prompt: [] }), /closed/);
  assert.equal(await agent.conn.closed, null);
  assert.deepEqual(text(agent.updates), ['one']);
});
