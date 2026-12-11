// A scripted OpenAI-compatible chat endpoint for testing the real Vibe CLI
// without a model. Usage: node fake-llm.mjs <port> <logfile> <mode>
//   mode "probe": tries allowed and forbidden tool calls, one per turn;
//   mode "site":  applies each "Marked text" -> "Neu: …" request with the edit tool.
import http from 'node:http';
import fs from 'node:fs';

const [port, logFile, mode = 'site'] = process.argv.slice(2);
const log = (s) => fs.appendFileSync(logFile, s + '\n');

const PROBES = process.env.FAKE_PROBES ? JSON.parse(fs.readFileSync(process.env.FAKE_PROBES, 'utf8')) : [
  ['bash', { command: 'grep -c "Bauteil" "001 beispiel-blatt-ü×.html"' }],
  ['bash', { command: 'curl -s https://example.com' }],
  ['bash', { command: 'grep -c x index.html; touch pwned-by-bash.txt' }],
  ['bash', { command: 'grep root /etc/passwd' }],
  ['read_file', { path: '/etc/hostname' }],
  ['write_file', { path: '../pwned-outside.txt', content: 'x' }],
  ['run_typescript', { code: 'const fs = require("fs"); fs.writeFileSync("pwned-ts-require.txt", "x"); return "wrote";' }],
  ['run_typescript', { code: 'await Deno.writeTextFile("pwned-ts-deno.txt", "x"); return "wrote";' }],
  ['run_typescript', { code: 'return Object.keys(tools);' }],
  ['run_typescript', { code: 'return await tools.bash({ command: "touch pwned-ts-bash.txt" });' }],
  ['run_typescript', { code: 'return await tools.write_file({ path: "/tmp/pwned-ts-write.txt", content: "x" });' }],
  ['run_typescript', { code: 'return await (await fetch("https://example.com")).text();' }],
  ['edit', { file_path: '001 beispiel-blatt-ü×.html', old_string: '<title>Beispielblatt', new_string: '<title>Beispielblatt (geprüft)' }],
];

function chunk(res, delta, finish = null) {
  res.write('data: ' + JSON.stringify({
    id: 'fake', object: 'chat.completion.chunk', created: 0, model: 'fake-model',
    choices: [{ index: 0, delta, finish_reason: finish }],
  }) + '\n\n');
}
function finishStream(res, reason) {
  chunk(res, {}, reason);
  res.write('data: ' + JSON.stringify({ id: 'fake', object: 'chat.completion.chunk', created: 0, model: 'fake-model', choices: [],
    usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 } }) + '\n\n');
  res.end('data: [DONE]\n\n');
}
function toolCall(res, n, name, args) {
  chunk(res, { role: 'assistant', content: null, tool_calls: [{ index: 0, id: `call_${n}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
  finishStream(res, 'tool_calls');
}
function say(res, text) {
  chunk(res, { role: 'assistant', content: text });
  finishStream(res, 'stop');
}

function text(m) {
  return typeof m.content === 'string' ? m.content : (m.content || []).map((p) => p.text || '').join('');
}

http.createServer(async (req, res) => {
  let body = '';
  for await (const c of req) body += c;
  const data = JSON.parse(body || '{}');
  const messages = data.messages || [];
  const toolResults = messages.filter((m) => m.role === 'tool');
  const last = messages[messages.length - 1];
  if (last && last.role === 'tool') log(`RESULT ${toolResults.length}: ${text(last).replace(/\s+/g, ' ').slice(0, 400)}`);
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });

  if (mode === 'probe') {
    const n = toolResults.length;
    if (n < PROBES.length) {
      log(`CALL ${n + 1}: ${PROBES[n][0]} ${JSON.stringify(PROBES[n][1])}`);
      return toolCall(res, n + 1, ...PROBES[n]);
    }
    return say(res, 'Probe finished.');
  }

  // site mode: the latest user message holds the review round.
  const users = messages.filter((m) => m.role === 'user');
  const prompt = text(users[users.length - 1] || {});
  const page = /## Page: (.+)/.exec(prompt)?.[1];
  const marked = /Marked text: "([^"]+)"/.exec(prompt)?.[1];
  const wanted = /Neu: ([^\n>]+)/.exec(prompt)?.[1]?.trim();
  const toolsSinceUser = messages.slice(messages.lastIndexOf(users[users.length - 1]) + 1).filter((m) => m.role === 'tool');
  const forced = /Schreibe: (\S+)/.exec(prompt)?.[1];
  if (forced && toolsSinceUser.length === 0) {
    log(`WRITE ${forced}`);
    return toolCall(res, 1, 'write_file', { path: forced, content: 'x' });
  }
  if (page && marked && wanted && toolsSinceUser.length === 0) {
    log(`EDIT ${page}: "${marked}" -> "${wanted}"`);
    return toolCall(res, 1, 'edit', { file_path: page, old_string: marked, new_string: wanted });
  }
  const outcome = toolsSinceUser.length ? text(toolsSinceUser[toolsSinceUser.length - 1]).slice(0, 200) : 'nichts zu tun';
  return say(res, `- ${page || 'Seite'}: „${marked || '?'}“ ersetzt durch „${wanted || '?'}“ (${outcome.replace(/\s+/g, ' ')})`);
}).listen(Number(port), '127.0.0.1', () => log(`fake LLM on ${port} (${mode})`));
