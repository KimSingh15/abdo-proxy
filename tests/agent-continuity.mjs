// Opt-in acceptance gate: node tests/agent-continuity.mjs
// Exercise the actual serializer. All inputs are synthetic; no provider or credentials.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { compactBody } from '../src/summary.mjs';

const msg = (role, content) => ({ type: 'message', role, content });
const call = (call_id, name) => ({ type: 'function_call', call_id, name, arguments: '{}' });
const result = (call_id, output) => ({ type: 'function_call_output', call_id, output });
const progress = n => Array.from({ length: n }, (_, i) =>
  msg('assistant', `Step ${i}: routine fixture preflight. ${'no change. '.repeat(8)}`));
const prefix = [msg('developer', 'Resume only the unfinished work. Ask if a fact is missing.'),
  msg('user', 'Check the pending module. Use the original limit plus two.')];
const tail = [msg('user', 'Correction: instead use the original limit minus six.'),
  ...Array.from({ length: 112 }, (_, i) => msg('assistant', `Progress ${i}: no change.`)),
  call('recent', 'status'), result('recent', 'Ready.'), msg('user', 'Continue the pending task.')];
const facts = ['IRIS-24', 'parser.mjs', 'tools/birch.mjs', 'LIMIT_37'];
const decision = msg('assistant', 'Checkpoint IRIS-24: parser.mjs is done. Only tools/birch.mjs remains.');
const toolFact = 'Original setting LIMIT_37.';
function history(padding, longOutput = false) {
  const pad = longOutput ? 'unrelated log line\n'.repeat(120) : '';
  return [...prefix, ...progress(padding), decision, call('early', 'read_limit'),
    result('early', pad + toolFact + pad), ...progress(padding), ...tail];
}

// Best-case extractor, not a model: copy whole visible records containing
// task markers so that the completed/pending distinction survives, too.
let summaryInput;
let summaryText;
const mock = createServer(async (req, res) => {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  summaryInput = JSON.parse(raw).input[0].content;
  const visible = summaryInput.split('\n').filter(line => facts.some(key => line.includes(key)));
  summaryText = ['Synthetic task evidence:', ...visible].join('\n');
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ status: 'completed', output_text: summaryText }));
});
mock.listen(0, '127.0.0.1');
await once(mock, 'listening');
let failed = 0;
try {
  for (const [name, input] of [['short-gap', history(0)], ['middle', history(32)],
    ['large-middle', history(210)], ['long-output', history(0, true)]]) {
    for (const llmSummary of [false, true]) {
      const body = { model: 'fixture', input, stream: true, store: false };
      const bodyBuf = Buffer.from(JSON.stringify(body));
      assert.ok(facts.every(key => bodyBuf.includes(key)));
      summaryInput = null;
      summaryText = null;
      const out = await compactBody(body, {
        bodyBuf, signal: AbortSignal.timeout(5000), target: `http://127.0.0.1:${mock.address().port}/v1/responses`,
        settings: { enabled: true, llmSummary, maxInputItems: 120, minInputItems: 40, maxBodyBytes: 1_500_000,
          preserveFirstUserTurn: true, preserveAllUserTurns: true, summaryTimeoutMs: 2000, summaryMaxOutputTokens: 400 },
      });
      assert.ok(out && out.length <= 1_500_000);
      const after = JSON.parse(out).input;
      assert.ok(after.length <= 120);
      assert.deepEqual(after.slice(0, 2), prefix);
      assert.deepEqual(after.slice(-3), tail.slice(-3));
      assert.ok(after.some(x => x.content === tail[0].content));
      assert.equal(summaryInput !== null, llmSummary);
      const summaries = after.filter(item => item.role === 'assistant' && item.content.startsWith('[Earlier conversation history,'));
      assert.equal(summaries.length, 1);
      if (llmSummary) {
        assert.ok(summaryText && summaries[0].content.endsWith(summaryText), 'mock summary was not used');
      } else {
        assert.match(summaries[0].content, /\[Extracted history;/);
      }
      const missing = facts.filter(key => !out.includes(key));
      const rolesPreserved = after.some(item => item.content?.includes(decision.content));
      if (missing.length || !rolesPreserved) failed++;
      console.log(JSON.stringify({ name, llmSummary, before: input.length, after: after.length,
        visibleToSummarizer: llmSummary ? facts.filter(key => summaryInput.includes(key)) : null, rolesPreserved, missing }));
    }
  }
} finally {
  await new Promise(resolve => mock.close(resolve));
}
if (failed) {
  console.error(`Task continuity failed in ${failed} cases. See the missing markers above.`);
  process.exitCode = 1;
}
