// A scripted ACP agent for tests: `node test/fake-acp-agent.mjs`, speaking
// ndjson JSON-RPC on stdin/stdout. It does not use src/agent/acp.mjs, so the
// client is tested against an independent implementation of the wire format.
//
// FAKE_ACP_SCRIPT  JSON file with the steps (an array, or { steps }); it is
//                  read again on every session/prompt.
// FAKE_ACP_LOG     file that gets one JSON line per event.
//
// Steps, run in order for each prompt, which then ends with stopReason end_turn:
//   { permission: { kind, path } }  announce the tool call, ask the client
//                                   with all its details; logs the outcome.
//                                   announceOnly: ask with the toolCallId only,
//                                   as Vibe does; moveTo / kindTo: a
//                                   tool_call_update changes the location /
//                                   kind before asking; silent: never
//                                   announce it; announceIn: announce it under
//                                   another sessionId
//   { read: path }                  send fs/read_text_file; logs the outcome
//   { write: [path, content] }      send fs/write_text_file; logs the outcome
//                                   (pagepolish answers both with -32601)
//   { local: [path, content] }      write with fs directly: how this agent edits
//   { remove: path }                delete a file with fs directly
//   { say: text }                   agent_message_chunk
//   { sleep: ms }                   a session/cancel ends it; the prompt then
//                                   returns stopReason cancelled
//   { probe: 'env' | 'file:<abs path>' | 'home:<rel path>' }  try to read
//                                   (home: below $HOME), say the result;
//          'list:<abs dir>'          try to list a directory
//          'write:<abs path>'        try to write a file
//          'setuid:<uid>'            try to become another user
//   { detach: true }                start a child in a session of its own
//                                   (setsid) that outlives the agent; logs
//                                   its pid
//   { exit: code }                  die at once
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const log = (event) => {
  if (process.env.FAKE_ACP_LOG) fs.appendFileSync(process.env.FAKE_ACP_LOG, `${JSON.stringify(event)}\n`);
};
const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);

const waiting = new Map();
let nextId = 1;
const ask = (method, params) => new Promise((resolve) => {
  const id = nextId++;
  waiting.set(id, resolve);
  send({ id, method, params });
});

let sessions = 0;
let cancelled = false;
let wake = null;

const sleep = (ms) => new Promise((resolve) => {
  const timer = setTimeout(resolve, ms);
  wake = () => { clearTimeout(timer); resolve(); };
});

const OPTIONS = [
  { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
  { optionId: 'allow-always', name: 'Allow always', kind: 'allow_always' },
  { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
  { optionId: 'reject-always', name: 'Reject always', kind: 'reject_always' },
];

async function runStep(sessionId, step) {
  const say = (text) => send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
  if (step.say !== undefined) {
    say(step.say);
  } else if (step.sleep !== undefined) {
    await sleep(step.sleep);
  } else if (step.permission) {
    const { kind, path: p, announceOnly, moveTo, kindTo, silent, announceIn } = step.permission;
    const toolCall = { toolCallId: `call-${nextId}`, kind, title: `${kind} ${p ?? ''}`.trim(), status: 'pending' };
    if (p) toolCall.locations = [{ path: p }];
    // Real agents announce the tool call before asking about it.
    if (!silent) send({ method: 'session/update', params: { sessionId: announceIn ?? sessionId, update: { sessionUpdate: 'tool_call', ...toolCall } } });
    if (moveTo || kindTo) {
      const update = { sessionUpdate: 'tool_call_update', toolCallId: toolCall.toolCallId, ...(moveTo && { locations: [{ path: moveTo }] }), ...(kindTo && { kind: kindTo }) };
      send({ method: 'session/update', params: { sessionId, update } });
    }
    const asked = announceOnly ? { toolCallId: toolCall.toolCallId } : toolCall;
    const reply = await ask('session/request_permission', { sessionId, toolCall: asked, options: OPTIONS });
    log({ event: 'permission', kind, path: p ?? null, outcome: reply.result?.outcome ?? null, error: reply.error ?? null });
  } else if (step.read !== undefined) {
    const reply = await ask('fs/read_text_file', { sessionId, path: step.read });
    log({ event: 'read', path: step.read, ok: !reply.error, content: reply.result?.content, error: reply.error?.message });
  } else if (step.write) {
    const [p, content] = step.write;
    const reply = await ask('fs/write_text_file', { sessionId, path: p, content });
    log({ event: 'write', path: p, ok: !reply.error, error: reply.error?.message });
  } else if (step.local) {
    const [p, content] = step.local;
    try {
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, content);
      log({ event: 'local', path: p, ok: true });
    } catch (err) {
      log({ event: 'local', path: p, ok: false, error: err.code });
    }
  } else if (step.remove) {
    fs.rmSync(step.remove, { force: true });
    log({ event: 'remove', path: step.remove });
  } else if (step.probe !== undefined) {
    let result;
    const colon = step.probe.indexOf(':');
    const what = step.probe.slice(0, colon);
    const arg = step.probe.slice(colon + 1);
    if (step.probe === 'env') {
      result = JSON.stringify(process.env);
    } else if (what === 'list' || what === 'write' || what === 'setuid') {
      try {
        if (what === 'list') {
          result = `ok ${fs.readdirSync(arg).join(' ')}`;
        } else if (what === 'write') {
          fs.writeFileSync(arg, 'written by the agent\n');
          result = 'ok';
        } else {
          process.setuid(Number(arg));
          result = `ok ${process.getuid()}`;
        }
      } catch (err) {
        result = `error ${err.code}`;
      }
    } else {
      try {
        const file = step.probe.startsWith('home:') ? path.join(process.env.HOME, step.probe.slice(5)) : step.probe.replace(/^file:/, '');
        result = `ok ${fs.readFileSync(file, 'utf8')}`;
      } catch (err) {
        result = `error ${err.code}`;
      }
    }
    log({ event: 'probe', probe: step.probe, result });
    say(`probe ${step.probe}: ${result}`);
  } else if (step.detach) {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
    child.unref();
    log({ event: 'detach', pid: child.pid });
  } else if (step.exit !== undefined) {
    process.exit(step.exit);
  }
}

async function prompt(params) {
  cancelled = false;
  const script = JSON.parse(fs.readFileSync(process.env.FAKE_ACP_SCRIPT, 'utf8'));
  log({ event: 'prompt', sessionId: params.sessionId, text: (params.prompt ?? []).map((b) => b.text ?? '').join('\n') });
  for (const step of Array.isArray(script) ? script : script.steps) {
    if (cancelled) break;
    await runStep(params.sessionId, step);
  }
  return { stopReason: cancelled ? 'cancelled' : 'end_turn' };
}

async function handle({ id, method, params = {} }) {
  let result;
  switch (method) {
    case 'initialize':
      log({ event: 'initialize', clientCapabilities: params?.clientCapabilities });
      result = { protocolVersion: 1, agentCapabilities: { loadSession: true, promptCapabilities: {} }, authMethods: [] };
      break;
    case 'session/new':
      log({ event: 'session/new', cwd: params.cwd, mcpServers: params.mcpServers });
      result = { sessionId: `fake-session-${++sessions}` };
      break;
    case 'session/load':
      log({ event: 'session/load', sessionId: params.sessionId, cwd: params.cwd });
      result = {};
      break;
    case 'session/prompt':
      result = await prompt(params);
      break;
    default:
      send({ id, error: { code: -32601, message: `Method not found: ${method}` } });
      return;
  }
  send({ id, result });
}

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    log({ event: 'ignored', line: line.slice(0, 200) });
    return;
  }
  if (message === null || typeof message !== 'object') {
    log({ event: 'ignored', line: line.slice(0, 200) });
    return;
  }
  if (message.method === 'session/cancel') {
    log({ event: 'cancel', sessionId: message.params?.sessionId });
    cancelled = true;
    wake?.();
  } else if (message.method) {
    handle(message).catch((err) => {
      log({ event: 'error', method: message.method, error: String(err?.message ?? err) });
      if ('id' in message) send({ id: message.id, error: { code: -32603, message: String(err?.message ?? err) } });
    });
  } else if (waiting.has(message.id)) {
    const resolve = waiting.get(message.id);
    waiting.delete(message.id);
    resolve(message);
  }
}).on('close', () => process.exit(0));
