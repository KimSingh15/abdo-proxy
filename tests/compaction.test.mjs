import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { compactBody } from '../src/summary.mjs';
import { compactionPlan } from '../src/compaction.mjs';

const msg = (role, content) => ({ type: 'message', role, content });
const first = msg('user', 'FIRST');
const last = msg('user', 'LAST');
const dev = [msg('developer', 'D1'), msg('developer', 'D2')];
const notes = Array.from({ length: 20 }, (_, i) => msg('assistant', `note-${i}`));
const batch = [
  { type: 'reasoning', encrypted_content: 'opaque' },
  ...Array.from({ length: 8 }, (_, i) => ({ type: 'function_call', call_id: `call_${i}`, name: 'lookup', arguments: '{}' })),
  ...Array.from({ length: 8 }, (_, i) => ({ type: 'function_call_output', call_id: `call_${i}`, output: `result-${i}` })),
];
const input = [dev[0], first, ...notes.slice(0, 10), dev[1], ...notes.slice(10), ...batch, last];
const kept = plan => [...plan.prefix, ...plan.tail];
const tooLarge = { code: 'relay_context_too_large', status: 413 };
const compact = (body, settings = {}, reason, raw = JSON.stringify(body), context = {}) => compactBody(body, {
  settings: { maxInputItems: 7, minInputItems: 1, maxBodyBytes: 100000, llmSummary: false, ...settings },
  signal: new AbortController().signal, bodyBuf: Buffer.from(raw), ...context,
}, reason);

test('RequestContractPreservationTests: only the history array may change', async () => {
  for (const tools of [[], [{ type: 'function', name: 'lookup', parameters: { type: 'object', properties: {} } }], undefined]) {
    for (const stream of [true, false]) {
      const body = { model: 'fixture', input: [first, ...notes, last], instructions: '', stream, store: false, tools,
        previous_response_id: null, metadata: { tag: 'keep' }, text: { format: { type: 'text' } }, extension: { arbitrary: [false, null] } };
      const raw = JSON.stringify(body, null, 2);
      const result = await compact(body, {}, undefined, raw);
      assert.ok(result);
      const { input: original, ...rest } = JSON.parse(raw);
      const { input: reduced, ...actual } = JSON.parse(result);
      assert.deepEqual(actual, rest);
      assert.ok(reduced.length < original.length);
      assert.ok(result.toString().endsWith(raw.slice(raw.indexOf('],\n  "instructions"'))));
    }
  }
});

test('FirstUserTurnPreservationTests: protected user is retained or budget fails', () => {
  const body = { input: [dev[0], first, ...notes, last] };
  assert.deepEqual(kept(compactionPlan(body, 4, { force: true, preserveFirstUserTurn: true })), [dev[0], first, last]);
  assert.throws(() => compactionPlan(body, 3, { force: true, preserveFirstUserTurn: true }), tooLarge);
  assert.deepEqual(kept(compactionPlan(body, 3, { force: true, preserveFirstUserTurn: false })), [dev[0], last]);
});

test('DeveloperMessagePreservationTests: retain all instructions in original order', () => {
  const system = msg('system', 'late system');
  const original = [dev[0], first, ...notes, dev[1], system, last];
  assert.deepEqual(kept(compactionPlan({ input: original }, 6)), [dev[0], first, dev[1], system, last]);
});

test('FirstUserTurnPreservationTests: substantive user tool-result message remains protected', async () => {
  const call = { role: 'assistant', content: [{ type: 'tool_use', id: 'call_old', name: 'lookup', input: {} }] };
  const userWithResult = { role: 'user', content: [
    { type: 'tool_result', tool_use_id: 'call_old', content: 'tool payload' },
    { type: 'input_text', text: 'I explicitly asked to preserve this correction.' },
  ] };
  for (const lead of [[], [first, ...notes]]) {
    const body = { model: 'fixture', input: [...lead, call, userWithResult, ...notes, ...batch, last] };
    const maxInputItems = lead.length ? 23 : 21;
    const result = JSON.parse(await compact(body, { maxInputItems, preserveAllUserTurns: false }));
    const index = result.input.findIndex(item => item.content?.[0]?.type === 'tool_result');
    assert.deepEqual(result.input.slice(index - 1, index + 1), [call, userWithResult]);
    assert.deepEqual(result.input.filter(item => !item.role), batch);
    await assert.rejects(compact(body, { maxInputItems: maxInputItems - 1, preserveAllUserTurns: false }), tooLarge);
  }
});

test('ParallelToolBatchAtomicityTests: tight budgets cannot retain only the last pair', () => {
  assert.throws(() => compactionPlan({ input }, 20, { force: true }), tooLarge);
  assert.deepEqual(kept(compactionPlan({ input }, 23)), [dev[0], first, dev[1], ...batch, last]);
});

test('CombinedAdversarialCompactionTests: exact serialized fields and safe rejection', async () => {
  const body = { model: 'fixture', input, instructions: 'keep', stream: true, store: false, tools: [], metadata: { tag: 'keep' } };
  await assert.rejects(compact(body, { maxInputItems: 20 }), tooLarge);
  const result = JSON.parse(await compact(body, { maxInputItems: 23 }));
  assert.deepEqual({ ...result, input }, body);
  assert.deepEqual(result.input.filter(item => item.role !== 'assistant'), [dev[0], first, dev[1], ...batch, last]);
});

test('CompactionBudgetBoundaryTests: exact UTF-8 minimum, below minimum, empty and singleton', async () => {
  const message = msg('user', '最新🌲');
  const body = { model: 'fixture', input: [first, msg('assistant', '🌲"\\'.repeat(500)), message], store: false };
  const minimum = Buffer.byteLength(JSON.stringify({ ...body, input: [first, {
    type: 'message', role: 'assistant', content:
      '[Earlier conversation history, for reference; may be incomplete]\n[Extracted history; this is not a complete summary.]\n[History excerpt omitted to fit byte limit.]',
  }, message] }));
  for (const maxBodyBytes of [minimum, minimum + 1]) {
    const result = await compact(body, { maxBodyBytes });
    assert.ok(result.length <= maxBodyBytes);
    assert.deepEqual(JSON.parse(result).input.filter(item => item.role === 'user'), [first, message]);
  }
  await assert.rejects(compact(body, { maxBodyBytes: minimum - 1 }), tooLarge);
  const whitespace = { model: 'fixture', input: [first, message] };
  const padded = JSON.stringify(whitespace).replace('"input":[', `"input":[${' '.repeat(500)}`);
  assert.equal((await compact(whitespace, { maxBodyBytes: Buffer.byteLength(JSON.stringify(whitespace)) }, undefined, padded)).toString(), JSON.stringify(whitespace));
  const twoGaps = { input: [first, msg('assistant', 'small'), msg('assistant', 'gap'), dev[0], msg('assistant', 'long'.repeat(500)), last] };
  const byteBudget = Buffer.byteLength(JSON.stringify({ ...twoGaps, input: twoGaps.input.map((item, i) => i === 4 ? {
    type: 'message', role: 'assistant', content: '[Earlier conversation history, for reference; may be incomplete]\n[Extracted history; this is not a complete summary.]\n[History excerpt omitted to fit byte limit.]',
  } : item) }));
  const rescued = JSON.parse(await compact(twoGaps, { maxBodyBytes: byteBudget }));
  assert.deepEqual(rescued.input.slice(0, 4), twoGaps.input.slice(0, 4));
  for (const input of [[], [first]]) {
    assert.equal(await compact({ model: 'fixture', input }), null);
    assert.equal(await compact({ model: 'fixture', input }, {}, 'turn-limit'), null);
  }
});

test('BUD-07: a feasible combination of short gaps must win over a cheaper but insufficient one', async () => {
  const note = n => ({ role: 'assistant', content: 'a'.repeat(n) });
  const body = { model: 'fixture', input: [{ role: 'user', content: 'U' }, note(60), note(60),
    { role: 'developer', content: 'D' }, note(1), note(1), note(1), { role: 'user', content: 'V' }] };
  const placeholder = msg('assistant', '[Earlier conversation history, for reference; may be incomplete]\n[Extracted history; this is not a complete summary.]\n[History excerpt omitted to fit byte limit.]');
  const minimum = Buffer.byteLength(JSON.stringify({ ...body, input: [body.input[0], placeholder, ...body.input.slice(3)] }));
  for (const maxBodyBytes of [460, minimum]) {
    const result = await compact(body, { maxBodyBytes, maxInputItems: 7 });
    const reduced = JSON.parse(result).input;
    assert.ok(result.length <= maxBodyBytes);
    assert.equal(reduced.length, 7);
    assert.deepEqual(reduced[0], body.input[0]);
    assert.match(reduced[1].content, /Extracted history/);
    assert.deepEqual(reduced.slice(2), body.input.slice(3));
  }
  await assert.rejects(compact(body, { maxBodyBytes: minimum - 1, maxInputItems: 7 }), tooLarge);
});

test('ParallelToolBatchAtomicityTests: out-of-order results, Chat tool calls and ambiguous history', async () => {
  const oldBatch = [...batch.slice(0, 9), ...batch.slice(9).reverse()];
  const assistant = { role: 'assistant', tool_calls: ['a', 'b'].map(id => ({ id, type: 'function', function: { name: 'lookup', arguments: '{}' } })) };
  const chatBatch = [assistant, ...['b', 'a'].map(tool_call_id => ({ role: 'tool', tool_call_id, content: 'result' }))];
  const body = { model: 'fixture', messages: [first, ...oldBatch, ...notes, ...chatBatch, last], stream: false, store: false };
  const result = JSON.parse(await compact(body, { maxInputItems: 6 }));
  assert.deepEqual(result.messages.filter(item => item.role === 'tool' || item.tool_calls), chatBatch);
  assert.ok(result.messages.every(item => !item.call_id));
  await assert.rejects(compact({ model: 'fixture', input: [first, ...notes, batch[1], last] }), tooLarge);
  await assert.rejects(compact({ model: 'fixture', input: [first, ...notes, { type: 'mcp_call', id: 'unknown' }, last] }), tooLarge);
});

test('Codex history compat: agent_message and additional_tools are accepted while tool checks stay strict', async () => {
  const agent = { type: 'agent_message', id: 'msg_1', author: 'a', recipient: 'b',
    content: [{ type: 'input_text', text: 'subagent finished' }, { type: 'encrypted_content', encrypted_content: 'opaque' }] };
  const extra = { type: 'additional_tools', id: 'at_1', role: 'developer', tools: [{ type: 'custom', name: 'exec' }] };
  const body = { model: 'fixture', input: [first, ...notes.slice(0, 4), extra, ...notes.slice(4), agent, last] };
  const result = JSON.parse(await compact(body, { maxInputItems: 12 }));
  assert.ok(result.input.length <= 12);
  assert.deepEqual(result.input.filter(item => item.type === 'additional_tools'), [extra]);
  assert.deepEqual(result.input.filter(item => item.role === 'user'), [first, last]);
  const tight = JSON.parse(await compact(body, { maxInputItems: 5 }));
  assert.deepEqual(tight.input.filter(item => item.type === 'additional_tools'), [extra]);
  assert.ok(!tight.input.some(item => item.type === 'agent_message'));
  assert.deepEqual(tight.input.filter(item => item.role === 'user'), [first, last]);
  const badAgent = { ...agent, content: [{ type: 'function_call', call_id: 'c1', name: 'lookup', arguments: '{}' }] };
  await assert.rejects(compact({ model: 'fixture', input: [first, ...notes, badAgent, last] }), tooLarge);
});

test('Compaction rejects ambiguous tool associations even within an older mandatory batch', async () => {
  const call = batch[1], result = batch[9];
  const orphan = { ...result, call_id: 'missing' };
  for (const bad of [[call, orphan, result], [call, call, result], [result, call, result],
    [call, result, call, result], [call, { ...result, type: 'custom_tool_call_output' }]]) {
    await assert.rejects(compact({ model: 'fixture', input: [first, ...bad, ...notes, last] }), tooLarge);
  }
});

test('Reactive compaction can omit an oversized optional recent item', async () => {
  const large = msg('assistant', 'optional café 🌲 '.repeat(500));
  const body = { model: 'fixture', input: [first, ...notes, large, last] };
  const result = await compact(body, { maxInputItems: 120, maxBodyBytes: 800 }, 'turn-limit');
  assert.ok(result.length <= 800);
  const outgoing = JSON.parse(result).input;
  assert.deepEqual(outgoing.filter(item => item.role === 'user'), [first, last]);
  assert.ok(!outgoing.some(item => item.content === large.content));
});

test('RequestContractPreservationTests: escaped history key, duplicate key and protected requests', async () => {
  const body = { model: 'fixture', input: [first, ...notes, last], store: false };
  const raw = JSON.stringify(body).replace('"input":', '"in\\u0070ut":');
  assert.match((await compact(body, {}, undefined, raw)).toString(), /"in\\u0070ut"/);
  const duplicate = raw.replace('"in\\u0070ut":', '"input":[],"in\\u0070ut":');
  await assert.rejects(compact(body, {}, undefined, duplicate), tooLarge);
  await assert.rejects(compact({ ...body, messages: [first, last] }), tooLarge);
  for (const controls of [{ previous_response_id: 'resp_fixture' }, { conversation: 'conv_fixture' }, { prompt: { id: 'pmpt_fixture' } }, { background: true },
    { input: [first, ...notes, { type: 'item_reference', id: 'ref' }, last] }, { input: [first, ...notes, { id: 'ref' }, last] }]) {
    for (const reason of ['proactive', 'turn-limit']) assert.equal(await compact({ ...body, ...controls }, {}, reason), null);
  }
});

test('RAW-04: ambiguous arrays are rejected only when a reduction is required, in either order', async () => {
  const short = { model: 'fixture', input: [first], messages: [last] };
  assert.equal(await compact(short), null);
  await assert.rejects(compact(short, {}, 'turn-limit'), tooLarge);
  await assert.rejects(compact(short, { maxBodyBytes: 10 }), tooLarge);
  const longChat = { model: 'fixture', messages: [first, ...notes, last], input: [] };
  await assert.rejects(compact(longChat), tooLarge);
  assert.equal(await compact(longChat, { enabled: false }), null);
  assert.equal(await compact({ ...longChat, conversation: 'stored' }), null);
});

test('BUD-05: turn-limit recovery cannot remove either protected user turn', async () => {
  for (const key of ['input', 'messages']) {
    const body = { model: 'fixture', [key]: [first, last] };
    assert.equal(await compact(body), null);
    await assert.rejects(compact(body, {}, 'turn-limit'), tooLarge);
  }
});

test('Eligibility matrix: disabled, aborted, linked and short histories are not rewritten', async () => {
  const body = { model: 'fixture', input: [first, ...notes, last], instructions: 'unchanged', store: false };
  for (const [candidate, settings, reason, signal] of [
    [body, { enabled: false }, 'turn-limit', new AbortController().signal],
    [body, {}, 'turn-limit', AbortSignal.abort()],
    [{ ...body, previous_response_id: 'resp_fixture' }, {}, 'turn-limit', new AbortController().signal],
    [{ ...body, conversation: 'conv_fixture' }, {}, 'turn-limit', new AbortController().signal],
    [{ ...body, prompt: { id: 'prompt_fixture' } }, {}, 'turn-limit', new AbortController().signal],
    [{ ...body, background: true }, {}, 'turn-limit', new AbortController().signal],
    [{ model: 'fixture', input: [first] }, {}, 'turn-limit', new AbortController().signal],
    [{ model: 'fixture', input: [first, last] }, {}, 'proactive', new AbortController().signal],
  ]) {
    const raw = JSON.stringify(candidate);
    const result = await compact(candidate, settings, reason, raw, { signal, bodyBuf: Buffer.from(raw) });
    assert.equal(result, null);
  }
});

test('RAW-05: unsupported shapes are ineligible and lossy UTF-8 cannot be spliced', async () => {
  for (const value of [null, 0, 'primitive-item', [first]]) {
    const body = { model: 'fixture', input: [first, ...notes, value, last] };
    const before = structuredClone(body);
    for (const reason of ['proactive', 'turn-limit']) assert.equal(await compact(body, {}, reason), null);
    assert.deepEqual(body, before);
  }
  const damaged = Buffer.from(JSON.stringify({ model: 'fixture', input: [first, ...notes, last] }));
  damaged[damaged.indexOf('FIRST')] = 0xff;
  await assert.rejects(compact(JSON.parse(damaged), {}, 'proactive', damaged), tooLarge);
});

test('Negative matrix: unsupported/malformed items fail safely and do not mutate caller history', async () => {
  const invalidHistories = [
    [first, ...notes, { type: 'mcp_call', id: 'unsupported' }, last],
    [first, ...notes, { type: 'function_call', call_id: 7, arguments: '{}' }, last],
    [first, ...notes, { type: 'function_call', call_id: 'dangling', arguments: '{}' }, last],
    [first, ...notes, batch[1], batch[9], batch[9], last],
    [first, ...notes, { role: 'assistant', tool_calls: [{ id: null }] }, last],
    [first, ...notes, { role: 'tool', content: 'orphan' }, last],
    [first, ...notes, { role: 'assistant', tool_calls: [{ id: '  ' }] }, { role: 'tool', tool_call_id: '  ' }, last],
    [first, ...notes, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'missing' }] }, last],
  ];
  for (const input of invalidHistories) {
    const before = structuredClone(input);
    await assert.rejects(compact({ model: 'fixture', input }), tooLarge);
    assert.deepEqual(input, before);
  }
});

test('TOOL-04: long custom tool IDs, reverse results and adjacent reasoning move together', async () => {
  const ids = ['a', 'b'].map(s => 'long_id_'.repeat(30) + s);
  const custom = [{ type: 'reasoning', encrypted_content: 'signed' },
    ...ids.map(call_id => ({ type: 'custom_tool_call', name: 'lookup', call_id, input: 'test' })),
    ...ids.toReversed().map(call_id => ({ type: 'custom_tool_call_output', call_id, output: 'ok' }))];
  const body = { model: 'fixture', input: [first, ...notes, ...custom, last] };
  const one = JSON.parse(await compact(body, { maxInputItems: 8 }));
  assert.deepEqual(one.input.slice(2, -1), custom);
  await assert.rejects(compact(body), tooLarge);
  const two = JSON.parse(await compact({ ...body, input: [first, ...custom, ...notes, ...batch, last] }, { maxInputItems: 20 }));
  assert.deepEqual(two.input.slice(2, -1), batch);
});

test('TOOL-05: unsupported nested calls and results must never be separated by a cut', async () => {
  const call = msg('assistant', [{ type: 'server_tool_use', id: 's', name: 'web_search', input: {} }]);
  const result = msg('assistant', [{ type: 'web_search_tool_result', tool_use_id: 's', content: [] }]);
  const options = { maxInputItems: 4 };
  for (const blocks of [[call, result], [call], [result], [msg('assistant', [{ type: 'function_call', call_id: 's' }])],
    [msg('assistant', [{ type: 'custom_result', tool_use_id: 's' }])]]) {
    const body = { model: 'fixture', input: [first, ...notes.slice(0, 3 - blocks.length), ...blocks, last] };
    assert.equal(await compact(body, { maxInputItems: 5 }), null);
    for (const reason of ['proactive', 'turn-limit']) await assert.rejects(compact(body, options, reason), tooLarge);
  }
  const mixed = msg('user', [{ type: 'input_text', text: 'tool_use and call_id are just words' },
    { type: 'input_image', file_id: 'file_fixture' }]);
  const reduced = JSON.parse(await compact({ model: 'fixture', input: [mixed, ...notes, last] }, options));
  assert.deepEqual(reduced.input[0], mixed);
});

test('TURN-04: priority and opt-out apply to optional user turns, never to instructions or latest user', async () => {
  const middle = msg('user', 'Correction: use Cedar, not Pine.');
  const body = { model: 'fixture', input: [dev[0], first, ...notes, middle, ...notes, last] };
  const priority = JSON.parse(await compact(body, { maxInputItems: 6, preserveAllUserTurns: true }));
  assert.deepEqual(priority.input.filter(item => item.role !== 'assistant'), [dev[0], first, middle, last]);
  const optOut = JSON.parse(await compact(body, { maxInputItems: 4, preserveFirstUserTurn: false, preserveAllUserTurns: false }));
  assert.deepEqual(optOut.input.filter(item => item.role !== 'assistant'), [dev[0], last]);
  assert.deepEqual(optOut.input.at(-2), notes.at(-1));
});

test('Deterministic ordering property: every summary describes exactly one omitted contiguous run', async () => {
  for (let seed = 1; seed <= 24; seed++) {
    const count = 32 + seed;
    const original = Array.from({ length: count }, (_, i) => {
      const role = i === seed % 3 || i === 10 + seed % 9 ? 'developer' : i === 22 + seed % 6 ? 'system'
        : i === 4 || i === count - 1 ? 'user' : 'assistant';
      return msg(role, `qa-${seed}-${i}: 🌲 ] { "`);
    });
    const body = { model: 'fixture', input: original, store: false, stream: seed % 2 === 0 };
    const maxInputItems = 10 + seed % 7;
    const result = JSON.parse(await compact(body, { maxInputItems, preserveAllUserTurns: false }));
    assert.deepEqual({ ...result, input: original }, body);
    assert.ok(result.input.length <= maxInputItems);
    const restored = [];
    let previousWasExcerpt = false;
    for (const item of result.input) {
      const excerpt = item.content.startsWith('[Earlier conversation history');
      if (excerpt) {
        assert.equal(previousWasExcerpt, false, `seed ${seed}: adjacent excerpts`);
        assert.equal(item.role, 'assistant');
        const omitted = item.content.split('\n').slice(2).map(line => JSON.parse(line));
        assert.ok(omitted.length && omitted.every(value => value.role === 'assistant'));
        restored.push(...omitted);
      } else {
        restored.push(item);
      }
      previousWasExcerpt = excerpt;
    }
    assert.deepEqual(restored, original, `seed ${seed}: expanding excerpts in place must restore the entire conversation`);
  }
});

test('CombinedAdversarialCompactionTests: repeated cuts preserve genuine turns, roles and complete batch', async () => {
  const fact = 'CEDAR-47 | Tuesday | Li | QA pending';
  const body = { model: 'fixture', input: [dev[0], first, ...Array.from({ length: 30 }, (_, i) =>
    msg('assistant', `note-${i}: ${'progress '.repeat(12)}${i === 14 ? fact : ''}`)), dev[1], ...batch, last],
  instructions: 'keep', stream: true, store: false, tools: [] };
  const firstCut = JSON.parse(await compact(body, { maxInputItems: 22 }));
  const checkpoint = firstCut.input.find(item => item.content?.includes(fact));
  assert.ok(checkpoint?.content.startsWith('[Earlier conversation history'));
  assert.ok(checkpoint.content.length > 3000);
  assert.equal(await compact(firstCut, { maxInputItems: 22 }), null);

  const secondRequest = { ...firstCut, input: [...firstCut.input, ...notes, msg('user', 'Repeat the checkpoint.')] };
  const secondCut = JSON.parse(await compact(secondRequest, { maxInputItems: 26 }));
  assert.ok(secondCut.input.length < secondRequest.input.length);
  assert.deepEqual(secondCut.input.find(item => item.content?.includes(fact)), checkpoint);
  assert.deepEqual(secondCut.input.filter(item => item.role === 'developer'), dev);
  assert.deepEqual(secondCut.input.filter(item => item.role === 'user'), [first, last, secondRequest.input.at(-1)]);
  assert.deepEqual(secondCut.input.filter(item => !item.role), batch);
  assert.deepEqual({ ...secondCut, input: body.input }, body);
});

test('Compaction chronology: summaries stay on their side of retained corrections', async () => {
  const approval = msg('user', 'Approval is pending; do not proceed.');
  const filler = tag => Array.from({ length: 18 }, (_, i) => msg('assistant', `${tag}-${i}`));
  const latest = msg('user', 'Continue with the approved plan.');
  for (const role of ['user', 'developer', 'system']) {
    const correction = msg(role, 'Correction: approval is granted; proceed.');
    const body = { model: 'fixture', input: [approval, ...filler('before-correction'), correction, ...filler('after-correction'), latest] };
    const { input: result } = JSON.parse(await compact(body, { maxInputItems: 5 }));
    assert.deepEqual([result[0], result[2], result[4]], [approval, correction, latest]);
    assert.match(result[1].content, /before-correction-17/);
    assert.doesNotMatch(result[1].content, /after-correction/);
    assert.match(result[3].content, /after-correction-0/);
    assert.doesNotMatch(result[3].content, /before-correction/);
    if (role !== 'user') await assert.rejects(compact(body, { maxInputItems: 4 }), tooLarge);
  }
});

test('Summary regression: terminal-only SSE summary and labeled fallback never impersonate a user', async () => {
  const server = createServer((req, res) => {
    req.resume();
    const response = { status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'summary marker' }] }] };
    if (req.url === '/fallback') response.status = 'incomplete';
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(`event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response })}\n\n`);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    for (const [endpoint, expected] of [['summary', 'summary marker'], ['fallback', 'not a complete summary']]) {
      const body = { model: 'fixture', input: [first, ...notes, last] };
      const result = JSON.parse(await compact(body, { llmSummary: true, summaryTimeoutMs: 2000, summaryMaxOutputTokens: 50 },
        undefined, JSON.stringify(body), { target: `http://127.0.0.1:${server.address().port}/${endpoint}` }));
      const index = result.input.findIndex(item => item.content?.includes(expected));
      assert.ok(index > 0 && index < result.input.length - 1);
      assert.equal(result.input[index].role, 'assistant');
      assert.deepEqual(result.input.filter(item => item.role === 'user'), [first, last]);
    }
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

test('SUM-03/04: one bounded summary request, strict completion, fallback and cancellation', async () => {
  const correction = msg('developer', 'Retained rule');
  const body = { model: 'fixture', input: [first, ...notes, correction, ...notes.slice(0, 6).map((_, i) => msg('assistant', `small-${i}`)), last],
    tools: [{ type: 'function', name: 'lookup' }], store: true, metadata: { fixture: true } };
  const requests = [];
  const controller = new AbortController();
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push(JSON.parse(Buffer.concat(chunks)));
    if (req.url === '/cancel') { controller.abort(); return; }
    if (req.url === '/timeout') return;
    if (req.url === '/http') { res.writeHead(503); res.end('unavailable'); return; }
    if (req.url === '/malformed') { res.end('{'); return; }
    if (req.url === '/oversize') { res.end(JSON.stringify({ status: 'completed', output_text: '🌲'.repeat(5000) })); return; }
    if (req.url === '/json') { res.end(JSON.stringify({ status: 'completed', output_text: 'Cedar JSON' })); return; }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const event = data => res.write(`data: ${JSON.stringify(data)}\r\n\r\n`);
    event({ type: 'response.output_text.delta', delta: 'Cedar stream' });
    if (req.url === '/error') event({ type: 'response.failed' });
    if (req.url !== '/truncated') event({ type: 'response.completed', response: {
      status: 'completed', output: req.url === '/tool' ? [{ type: 'function_call' }] : [],
    } });
    res.end('data: [DONE]\r\n\r\n');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    for (const name of ['json', 'stream', 'http', 'malformed', 'truncated', 'error', 'tool', 'oversize', 'timeout', 'cancel']) {
      const before = requests.length;
      const result = await compact(body, { llmSummary: true, maxBodyBytes: 4000, maxInputItems: 5,
        summaryMaxOutputTokens: 50, summaryTimeoutMs: name === 'timeout' ? 250 : 2000 }, 'proactive', JSON.stringify(body), {
        target: `http://127.0.0.1:${server.address().port}/${name}`, signal: controller.signal,
      });
      assert.equal(requests.length, before + 1, name);
      const request = requests.at(-1);
      assert.equal(request.store, false);
      assert.equal(request.max_output_tokens, 50);
      assert.ok(!('tools' in request) && !('metadata' in request));
      assert.match(request.input[0].content, /note-19/);
      assert.doesNotMatch(request.input[0].content, /small-|Retained rule|FIRST|LAST/);
      if (name === 'cancel') { assert.equal(result, null); continue; }
      assert.ok(result.length <= 4000);
      const { input, ...rest } = JSON.parse(result);
      assert.deepEqual({ ...rest, input: body.input }, body);
      assert.deepEqual(input.filter(item => item.role !== 'assistant'), [first, correction, last]);
      assert.equal(input[1].role, 'assistant');
      assert.match(input[3].content, /Extracted history[\s\S]*small-5/);
      if (name === 'json') assert.match(input[1].content, /Cedar JSON$/);
      else if (name === 'stream') assert.match(input[1].content, /Cedar stream$/);
      else {
        assert.match(input[1].content, /Extracted history[\s\S]*note-0/, name);
        assert.doesNotMatch(input[1].content, /Cedar stream|🌲/);
      }
    }
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

test('SUM-05: malformed JSON and SSE text parts cannot be coerced into a completed summary', async () => {
  const body = { model: 'fixture', input: [first, ...notes, last] };
  const server = createServer((req, res) => {
    req.resume();
    const response = { status: 'completed', output: [{ type: 'message', content: [
      { type: 'output_text', text: 'not a valid summary' }, { type: 'output_text', text: {} },
    ] }] };
    if (req.url === '/json') return res.end(JSON.stringify(response));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"type":"response.output_text.delta","delta":"partial"}\n\n');
    res.end(`data: ${JSON.stringify({ type: 'response.completed', response })}\n\n`);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    for (const endpoint of ['json', 'sse']) {
      const result = await compact(body, { llmSummary: true, summaryTimeoutMs: 2000 }, 'proactive', JSON.stringify(body),
        { target: `http://127.0.0.1:${server.address().port}/${endpoint}` });
      const summary = JSON.parse(result).input[1].content;
      assert.match(summary, /Extracted history[\s\S]*note-0/);
      assert.doesNotMatch(summary, /object Object|not a valid summary|partial/);
    }
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

test('ExistingLiveRecallRegressionTests: Cedar checkpoint history below, at and above 120 items (offline)', async () => {
  for (const count of [119, 120, 121]) {
    const developer = msg('developer', 'Return the four project facts separated by |. Do not invent missing facts.');
    const goal = msg('user', 'Resume the fictional Cedar handoff.');
    const facts = 'CEDAR-47 | Tuesday | Li | QA pending';
    const latest = msg('user', 'Return the project checkpoint now.');
    const body = { model: 'fixture', input: [developer, goal, msg('assistant', facts),
      ...Array.from({ length: count - 4 }, (_, i) => msg('assistant', `No change in progress note ${i}.`)), latest] };
    const result = await compact(body, { maxInputItems: 120, minInputItems: 40 });
    if (count <= 120) assert.equal(result, null);
    else assert.ok(result);
    const outgoing = result ? JSON.parse(result) : body;
    assert.deepEqual(outgoing.input[0], developer);
    assert.deepEqual(outgoing.input[1], goal);
    assert.deepEqual(outgoing.input.at(-1), latest);
    assert.ok(outgoing.input.some(item => item.content.includes(facts)));
    assert.ok(outgoing.input.length <= 120);
  }
});
