// A small Agent Client Protocol (ACP) client connection: JSON-RPC 2.0 over
// ndjson (one JSON object per line) on any pair of streams. No SDK.
//
// Message shapes this code and its users rely on, checked against
// @agentclientprotocol/sdk 2.14.0 (schema/v1/schema.json) and a live
// `vibe-acp` 3.2.2 (see the Task 9 report for its answers):
//
//   initialize (client -> agent)
//     params   { protocolVersion: 1, clientCapabilities: { fs: {
//                readTextFile: false, writeTextFile: false }, terminal: false },
//                clientInfo? }
//     result   { protocolVersion, agentCapabilities: { loadSession,
//                promptCapabilities, ... }, authMethods, agentInfo }
//   session/new     params { cwd, mcpServers: [] }  result { sessionId, ... }
//   session/load    params { sessionId, cwd, mcpServers: [] }  result {}
//   session/prompt  params { sessionId, prompt: [{ type: 'text', text }] }
//                   result { stopReason: end_turn | max_tokens |
//                   max_turn_requests | refusal | cancelled }
//   session/cancel  notification { sessionId }
//   session/update  notification (agent -> client) { sessionId, update }, where
//                   update.sessionUpdate is agent_message_chunk (content:
//                   { type: 'text', text }), agent_thought_chunk, tool_call,
//                   tool_call_update, plan, usage_update, ...
//   session/request_permission (agent -> client request)
//     params   { sessionId, toolCall: { toolCallId, kind, title, status,
//                locations: [{ path, line? }], content, ... }, options:
//                [{ optionId, name, kind: allow_once | allow_always |
//                reject_once | reject_always }] }
//     result   { outcome: { outcome: 'selected', optionId } }
//              or { outcome: { outcome: 'cancelled' } }
//   fs/read_text_file, fs/write_text_file (agent -> client): NOT served. The
//     client advertises clientCapabilities { fs: { readTextFile: false,
//     writeTextFile: false }, terminal: false } and answers any such request
//     with -32601 (no handler). Serving them would run file access as the
//     server's uid on paths the agent controls: the agent owns its workdir and
//     can swap a symlink between a path check and the access, reaching files
//     outside it (spec section 9: the agent cannot read the server's files).
//     The agent edits with its own tools, under its own uid; the permission
//     policy (policy.mjs) still gates every tool call it asks about.
//
// Framing: lines end in "\n" ("\r\n" tolerated); a line over 16 MiB closes the
// connection; a line that is not JSON is ignored (logged once). Our own
// request ids are integers from 1; ids of incoming requests are echoed as
// given (string or number).

const MAX_LINE = 16 * 1024 * 1024;

export class RpcError extends Error {
  constructor(code, message, data) {
    super(message);
    this.name = 'RpcError';
    this.code = code;
    if (data !== undefined) this.data = data;
  }
}

// What an onRequest handler throws for a method it does not serve.
export const methodNotFound = (method) => new RpcError(-32601, `Method not found: ${method}`);

const clip = (s, n) => (s.length > n ? `${s.slice(0, n)}…` : s);

export class AcpConnection {
  #writable;
  #onRequest;
  #onNotification;
  #log;
  #pending = new Map();
  #nextId = 1;
  #chunks = [];
  #size = 0;
  #loggedGarbage = false;
  #finish;
  #isClosed = false;

  // `closed` resolves (never rejects) once the connection is over: with null
  // after close() or end of stream, with an Error if it broke.
  closed;

  constructor(readable, writable, { onRequest, onNotification, log } = {}) {
    this.#writable = writable;
    this.#onRequest = onRequest;
    this.#onNotification = onNotification;
    this.#log = log ?? (() => {});
    this.closed = new Promise((resolve) => { this.#finish = resolve; });
    readable.on('data', (chunk) => this.#onData(chunk));
    readable.on('end', () => this.#shutdown(null));
    readable.on('close', () => this.#shutdown(null));
    readable.on('error', (err) => this.#shutdown(err));
    writable.on('error', (err) => this.#shutdown(err));
  }

  request(method, params) {
    if (this.#isClosed) return Promise.reject(new Error('connection closed'));
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      try {
        this.#send({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        this.#pending.delete(id);
        reject(err);
      }
    });
  }

  notify(method, params) {
    this.#send({ jsonrpc: '2.0', method, params });
  }

  close() {
    if (this.#isClosed) return;
    this.#shutdown(null);
    this.#writable.end();
  }

  #send(message) {
    if (this.#isClosed) return;
    this.#writable.write(`${typeof message === 'string' ? message : JSON.stringify(message)}\n`);
  }

  #shutdown(err) {
    if (this.#isClosed) return;
    this.#isClosed = true;
    const reason = err ?? new Error('connection closed');
    for (const { reject } of this.#pending.values()) reject(reason);
    this.#pending.clear();
    this.#chunks = [];
    this.#finish(err ?? null);
  }

  #onData(chunk) {
    if (this.#isClosed) return;
    if (typeof chunk === 'string') chunk = Buffer.from(chunk);
    let start = 0;
    while (start < chunk.length) {
      const nl = chunk.indexOf(0x0a, start);
      const end = nl === -1 ? chunk.length : nl;
      this.#size += end - start;
      if (this.#size > MAX_LINE) {
        this.#shutdown(new Error('ACP line longer than 16 MiB'));
        return;
      }
      this.#chunks.push(chunk.subarray(start, end));
      if (nl === -1) return;
      const line = Buffer.concat(this.#chunks).toString('utf8');
      this.#chunks = [];
      this.#size = 0;
      this.#onLine(line);
      if (this.#isClosed) return;
      start = nl + 1;
    }
  }

  #onLine(raw) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (!line.trim()) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      if (!this.#loggedGarbage) {
        this.#loggedGarbage = true;
        this.#log(`ACP: ignoring a line that is not JSON: ${clip(line, 200)}`);
      }
      return;
    }
    if (message === null || typeof message !== 'object' || Array.isArray(message)) return;
    if (typeof message.method === 'string') {
      if ('id' in message && message.id !== null) this.#serve(message);
      else this.#notified(message);
    } else if ('id' in message && ('result' in message || 'error' in message)) {
      this.#answered(message);
    }
  }

  #notified({ method, params }) {
    try {
      this.#onNotification?.(method, params);
    } catch (err) {
      this.#log(`ACP: notification handler for ${method} failed: ${err?.message}`);
    }
  }

  #answered({ id, result, error }) {
    const waiting = this.#pending.get(id);
    if (!waiting) return;
    this.#pending.delete(id);
    if (error) waiting.reject(new RpcError(Number.isInteger(error.code) ? error.code : -32603, String(error.message ?? 'error'), error.data));
    else waiting.resolve(result ?? null);
  }

  async #serve({ id, method, params }) {
    let line;
    try {
      if (!this.#onRequest) throw methodNotFound(method);
      const result = (await this.#onRequest(method, params)) ?? null;
      line = JSON.stringify({ jsonrpc: '2.0', id, result });
    } catch (err) {
      const code = Number.isInteger(err?.code) ? err.code : -32603;
      line = JSON.stringify({ jsonrpc: '2.0', id, error: { code, message: String(err?.message ?? err) } });
    }
    this.#send(line);
  }
}
