// A scripted OpenAI-compatible chat endpoint for testing the real Vibe CLI
// without a model. Usage: node fake-llm.mjs <port> <logfile> <mode>
//   mode "probe": tries allowed and forbidden tool calls, one per turn;
//   mode "acp":   answers pagepolish's prompts as the editing agent (each
//                 thread asking «old» → «new» becomes one edit tool call, then
//                 one "## <thread id>" section per thread) and as the change
//                 reviewer ("VERDICT: allow", or refuse when the diff holds
//                 TEST-REFUSE). Logs ROUND, EDIT, ANSWER and REVIEW lines.
import http from 'node:http';
import fs from 'node:fs';

const [port, logFile, mode = 'acp'] = process.argv.slice(2);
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

  // acp mode. Requests without tools are Vibe's own (it names the session).
  if (!data.tools?.length) return say(res, 'Seitenpflege');
  // The latest user message that holds a pagepolish prompt decides.
  const users = messages.filter((m) => m.role === 'user');
  const ours = users.filter((m) => /^# Round \d+ for /m.test(text(m)) || /^BEGIN-DIFF-/m.test(text(m)));
  const current = ours[ours.length - 1];
  if (!current) return say(res, 'ok');
  const prompt = text(current);
  const toolsSince = messages.slice(messages.lastIndexOf(current) + 1).filter((m) => m.role === 'tool');

  const diff = /^BEGIN-DIFF-[0-9a-f]+$([\s\S]*?)^END-DIFF-/m.exec(prompt)?.[1];
  if (diff !== undefined) {
    const refuse = diff.includes('TEST-REFUSE');
    log(`REVIEW ${refuse ? 'refuse' : 'allow'}`);
    return say(res, refuse ? 'The change carries the test marker.\nVERDICT: refuse — test refusal' : 'Only text changes.\nVERDICT: allow');
  }

  // The threads, and in each the request «old» → «new» if it has one.
  const threads = prompt.split(/^### Thread /m).slice(1).map((block) => {
    const id = block.slice(0, block.indexOf('\n')).trim();
    const page = /^Page: (.*)$/m.exec(block)?.[1];
    const wish = /«([^»]+)» → «([^»]*)»/.exec(block);
    return { id, page, from: wish?.[1], to: wish?.[2] };
  });
  const edits = threads.filter((t) => t.from !== undefined);
  if (toolsSince.length === 0) {
    const round = /^# Round (\d+) for /m.exec(prompt)[1];
    log(`ROUND ${round} threads=${threads.map((t) => t.id).join(',')} earlierPrompts=${ours.length - 1}`);
  }
  if (toolsSince.length < edits.length) {
    const e = edits[toolsSince.length];
    log(`EDIT ${e.page}: "${e.from}" -> "${e.to}"`);
    return toolCall(res, toolsSince.length + 1, 'edit', { file_path: e.page, old_string: e.from, new_string: e.to });
  }
  const results = toolsSince.map((m) => text(m).replace(/\s+/g, ' ').slice(0, 200));
  log(`ANSWER ${threads.map((t) => t.id).join(',')}${results.length ? ` after ${results.join(' | ')}` : ''}`);
  return say(res, threads.map((t) => `## ${t.id}\n${t.from !== undefined ? `Geändert in ${t.page}: „${t.to}“.` : 'Nichts zu ändern.'}`).join('\n\n'));
}).listen(Number(port), '127.0.0.1', () => log(`fake LLM on ${port} (${mode})`));
