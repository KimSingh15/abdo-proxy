// Deterministic tests for the ChatFlowAI retry proxy using a mock upstream.
// Run: node proxy.test.mjs
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROXY_PORT = 18799;
const PROXY = `http://127.0.0.1:${PROXY_PORT}`;
const LOG = path.join(os.tmpdir(), `chatflowai-proxy-test-${process.pid}.log`);
// Every spawned proxy in this file must be isolated from the repo's runtime
// src/config.json (which holds production providers and tuning in live
// checkouts). A non-existent explicit path makes loadConfig() use DEFAULTS.
const ISOLATED_CONFIG = path.join(os.tmpdir(), `chatflowai-proxy-test-config-${process.pid}.json`);

const hits = {};
let mock;
let child;

function sseHeaders(res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    'x-codex-turn-state': 'turn-state-123',
  });
}
function ev(res, type, obj = {}) {
  res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...obj })}\n\n`);
}
function writePrelude(res) {
  ev(res, 'response.created', { sequence_number: 0, response: { id: 'resp_test', status: 'in_progress', output: [] } });
  ev(res, 'response.in_progress', { sequence_number: 1, response: { id: 'resp_test', status: 'in_progress', output: [] } });
}
function writeFullOk(res, text = 'pong') {
  sseHeaders(res);
  writePrelude(res);
  ev(res, 'response.output_item.added', { sequence_number: 2, output_index: 0, item: { type: 'message', id: 'msg_test', role: 'assistant', status: 'in_progress', content: [] } });
  ev(res, 'response.content_part.added', { sequence_number: 3, item_id: 'msg_test', output_index: 0, content_index: 0, part: { type: 'output_text', text: '' } });
  ev(res, 'response.output_text.delta', { sequence_number: 4, item_id: 'msg_test', output_index: 0, content_index: 0, delta: text });
  ev(res, 'response.output_text.done', { sequence_number: 5, item_id: 'msg_test', output_index: 0, content_index: 0, text });
  ev(res, 'response.output_item.done', { sequence_number: 6, output_index: 0, item: { type: 'message', id: 'msg_test', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text }] } });
  ev(res, 'response.completed', { sequence_number: 7, response: { id: 'resp_test', status: 'completed', output: [] } });
  res.end();
}
function queueFull(res) {
  res.writeHead(429, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify({ error: { code: 'gateway_queue_full', message: 'Too many pending requests, please retry later', type: 'rate_limit_error' } }));
}

function startMock() {
  return new Promise((resolve) => {
    mock = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const bodyText = Buffer.concat(chunks).toString('utf8');
      let body = null;
      try { body = JSON.parse(bodyText); } catch {}
      const scenario = String(req.headers['x-test-scenario'] || 'ok');
      hits[scenario] = (hits[scenario] || 0) + 1;
      const n = hits[scenario];
      const isStream = body?.stream === true;

      switch (scenario) {
        case 'ok':
          assert.equal(req.url, '/v1/responses?q=1');
          assert.equal(req.headers.authorization, 'Bearer test-key');
          return writeFullOk(res);
        case '429x2-ok':
          if (n <= 2) return queueFull(res);
          return writeFullOk(res);
        case '429x3-ok':
          if (n <= 3) return queueFull(res);
          return writeFullOk(res);
        case '429x3-ok-nonstream':
          if (n <= 3) return queueFull(res);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ id: 'resp_ns', object: 'response', status: 'completed', output_text: 'pong' }));
          return;
        case '503-ok':
          if (n === 1) {
            res.writeHead(503, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { code: 'service_unavailable', message: 'try later', type: 'server_error' } }));
            return;
          }
          return writeFullOk(res);
        case 'drop-precommit':
          if (n === 1) {
            sseHeaders(res);
            writePrelude(res);
            setTimeout(() => res.socket.destroy(), 20);
            return;
          }
          return writeFullOk(res);
        case 'retryable-error-event':
          if (n === 1) {
            res.writeHead(200, { 'Content-Type': 'text/event-stream' });
            ev(res, 'response.created', { sequence_number: 0, response: { id: 'resp_bad', status: 'in_progress' } });
            ev(res, 'error', { code: 'server_error', message: 'upstream overloaded', param: null });
            res.end();
            return;
          }
          return writeFullOk(res);
        case '400':
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { code: 'invalid_request_error', message: 'bad model', type: 'invalid_request_error' } }));
          return;
        case '404-tryagain':
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { code: 'not_found', message: 'Resource not found, please try again later', type: 'invalid_request_error' } }));
          return;
        case 'nonstream':
          if (n === 1) return queueFull(res);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ id: 'resp_ns', object: 'response', status: 'completed', output_text: 'pong' }));
          return;
        case 'heartbeat':
          if (n === 1) return queueFull(res);
          sseHeaders(res);
          writePrelude(res);
          setTimeout(() => {
            ev(res, 'response.output_text.delta', { sequence_number: 2, delta: 'pong' });
            ev(res, 'response.completed', { sequence_number: 3, response: { id: 'resp_hb', status: 'completed' } });
            res.end();
          }, 1300);
          return;
        case 'always-429':
          return queueFull(res);
        case 'always-503':
        case 'always-503-buffered':
        case 'always-503-budget':
          res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: { code: 'api_error', message: 'Service temporarily unavailable', type: 'service_unavailable' } }));
          return;
        case '503-service-paused':
        case '503-service-paused-buffered':
          res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: { code: 'service_paused', message: 'Upstream account paused', type: 'service_paused' } }));
          return;
        case '502-upstream-unauthorized':
          res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: { code: 'upstream_unauthorized', message: 'Upstream rejected credentials', type: 'upstream_unauthorized' } }));
          return;
        case '503-then-paused':
          res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify(n === 1
            ? { error: { code: 'service_unavailable', message: 'busy', type: 'server_error' } }
            : { error: { code: 'service_paused', message: 'Upstream account paused', type: 'service_paused' } }));
          return;
        case 'sse-error-budget':
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          ev(res, 'response.created', { sequence_number: 0, response: { id: 'resp_bad', status: 'in_progress' } });
          ev(res, 'error', { code: 'server_error', message: 'upstream overloaded', param: null });
          res.end();
          return;
        case 'empty-stream-budget':
          sseHeaders(res);
          writePrelude(res);
          res.end();
          return;
        case 'sse-error-hard':
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          ev(res, 'response.created', { sequence_number: 0, response: { id: 'resp_bad', status: 'in_progress' } });
          ev(res, 'error', { code: 'service_paused', message: 'Upstream account paused', param: null });
          res.end();
          return;
        case 'never-respond':
          // hold the connection open; client will abort
          return;
        default:
          res.writeHead(500);
          res.end('unknown scenario');
      }
      void isStream;
    });
    mock.listen(0, '127.0.0.1', () => resolve(mock.address().port));
  });
}

function startProxy(mockPort) {
  return new Promise((resolve, reject) => {
    try { fs.unlinkSync(LOG); } catch {}
    child = spawn(process.execPath, [(fs.existsSync(path.join(__dirname, '..', 'src', 'server.mjs')) ? path.join(__dirname, '..', 'src', 'server.mjs') : path.join(__dirname, 'server.mjs'))], {
      env: {
        ...process.env,
        ABDO_PROXY_CONFIG: ISOLATED_CONFIG,
        CHATFLOWAI_PROXY_PORT: String(PROXY_PORT),
        CHATFLOWAI_UPSTREAM: `http://127.0.0.1:${mockPort}/v1`,
        CHATFLOWAI_PROXY_LOG: LOG,
        CHATFLOWAI_HEARTBEAT_MS: '250',
        CHATFLOWAI_EARLY_GRACE_MS: '600',
        CHATFLOWAI_BACKOFF_INITIAL_MS: '120',
        CHATFLOWAI_BACKOFF_MAX_MS: '500',
        // Keep the core proxy tests deterministic: at most 2 transient
        // retries (3 attempts) with no wall-clock budget.
        CHATFLOWAI_MAX_RETRIES: '2',
        CHATFLOWAI_RETRY_BUDGET_MS: '0',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stderr = '';
    child.stderr.on('data', (d) => (stderr += d));
    child.on('exit', (code) => reject(new Error(`proxy exited early (${code}): ${stderr}`)));
    const started = Date.now();
    const poll = async () => {
      try {
        const r = await fetch(`${PROXY}/__chatflowai/health`);
        if (r.ok) return resolve();
      } catch {}
      if (Date.now() - started > 8000) return reject(new Error(`proxy did not start: ${stderr}`));
      setTimeout(poll, 100);
    };
    poll();
  });
}

function readLog() {
  return fs.readFileSync(LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
}
function lastRequestLog() {
  const entries = readLog().filter((e) => e.event === 'request');
  return entries[entries.length - 1];
}

async function post(scenario, { stream = true, signal } = {}) {
  const t0 = performance.now();
  const res = await fetch(`${PROXY}/v1/responses?q=1`, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer test-key',
      'Content-Type': 'application/json',
      'x-test-scenario': scenario,
    },
    body: JSON.stringify({ model: 'gpt-6.3-astra', input: 'ping', stream }),
    signal,
  });
  const tHeaders = performance.now() - t0;
  const text = await res.text();
  // Let the proxy append its request summary for this request before tests
  // read the log file (the response can reach the client a tick earlier).
  await new Promise((r) => setTimeout(r, 25));
  const tDone = performance.now() - t0;
  const events = [];
  for (const line of text.split('\n')) {
    if (line.startsWith('data:')) {
      const d = line.slice(5).trim();
      if (d === '[DONE]') { events.push({ type: '[DONE]' }); continue; }
      try { events.push(JSON.parse(d)); } catch {}
    }
  }
  const deltas = events.filter((e) => e.type === 'response.output_text.delta').map((e) => e.delta).join('');
  return { res, text, events, deltas, tHeaders, tDone };
}

// --- tests -----------------------------------------------------------------
const tests = [];
const test = (name, fn) => tests.push({ name, fn });

test('healthy SSE stream: immediate passthrough, no retries', async () => {
  const r = await post('ok');
  assert.equal(r.res.status, 200);
  assert.equal(r.deltas, 'pong');
  assert.ok(r.events.some((e) => e.type === 'response.completed'));
  assert.equal(r.text.includes(': chatflowai-proxy'), false);
  assert.equal(hits.ok, 1);
  const l = lastRequestLog();
  assert.equal(l.outcome, 'ok');
  assert.equal(l.attempts, 1);
  assert.equal(l.retries, 0);
  assert.equal(l.terminal, 'response.completed');
});

test('429 gateway_queue_full x2 then success: one uninterrupted SSE stream', async () => {
  const r = await post('429x2-ok');
  assert.equal(r.res.status, 200);
  assert.equal(r.deltas, 'pong');
  assert.ok(r.events.some((e) => e.type === 'response.completed'));
  assert.equal(r.text.includes('gateway_queue_full'), false, 'upstream error must not leak to client');
  assert.ok(r.text.includes(': chatflowai-proxy'), 'heartbeat comment expected while retrying');
  assert.equal(hits['429x2-ok'], 3);
  const l = lastRequestLog();
  assert.equal(l.outcome, 'ok');
  assert.equal(l.attempts, 3);
  assert.equal(l.retries, 2);
  assert.deepEqual(l.statuses, ['429:gateway_queue_full', '429:gateway_queue_full', '200']);
});

test('429 past maxRetries keeps the stream alive via patient tail and completes', async () => {
  const r = await post('429x3-ok');
  assert.equal(r.res.status, 200);
  assert.equal(r.deltas, 'pong');
  assert.ok(r.events.some((e) => e.type === 'response.completed'));
  assert.ok(r.text.includes(': chatflowai-proxy'), 'heartbeats keep the client stream open');
  assert.equal(r.events.some((e) => e.type === 'error'), false, '429 must not end the turn with an error event');
  assert.equal(hits['429x3-ok'], 4, 'retries continue past maxRetries while within the patient window');
  const l = lastRequestLog();
  assert.equal(l.outcome, 'ok');
  assert.equal(l.attempts, 4);
});

test('429 past maxRetries on NON-streaming path stays alive via patient tail and completes', async () => {
  const r = await post('429x3-ok-nonstream', { stream: false });
  assert.equal(r.res.status, 200);
  assert.equal(JSON.parse(r.text).output_text, 'pong');
  assert.equal(hits['429x3-ok-nonstream'], 4, 'buffered retries continue past maxRetries while within the patient window');
  const l = lastRequestLog();
  assert.equal(l.outcome, 'ok');
  assert.equal(l.attempts, 4);
});

test('503 then success is retried transparently', async () => {
  const r = await post('503-ok');
  assert.equal(r.res.status, 200);
  assert.equal(r.deltas, 'pong');
  assert.equal(hits['503-ok'], 2);
  const l = lastRequestLog();
  assert.equal(l.outcome, 'ok');
  assert.deepEqual(l.statuses, ['503:service_unavailable', '200']);
});

test('pre-commit stream drop (only prelude events) is retried invisibly', async () => {
  const r = await post('drop-precommit');
  assert.equal(r.res.status, 200);
  assert.equal(r.deltas, 'pong');
  // Exactly one response.created in the delivered stream: the dropped attempt was discarded.
  assert.equal(r.events.filter((e) => e.type === 'response.created').length, 1);
  assert.ok(r.events.some((e) => e.type === 'response.completed'));
  assert.equal(hits['drop-precommit'], 2);
  const l = lastRequestLog();
  assert.equal(l.outcome, 'ok');
  assert.equal(l.attempts, 2);
});

test('retryable SSE error event before content is retried invisibly', async () => {
  const r = await post('retryable-error-event');
  assert.equal(r.res.status, 200);
  assert.equal(r.deltas, 'pong');
  assert.equal(r.events.some((e) => e.type === 'error'), false, 'first attempt error event must be swallowed');
  assert.equal(hits['retryable-error-event'], 2);
  const l = lastRequestLog();
  assert.equal(l.outcome, 'ok');
  assert.equal(l.attempts, 2);
});

test('non-retryable 400 is passed through untouched, no retry', async () => {
  const r = await post('400');
  assert.equal(r.res.status, 400);
  assert.equal(JSON.parse(r.text).error.code, 'invalid_request_error');
  assert.equal(hits['400'], 1);
  const l = lastRequestLog();
  assert.equal(l.outcome, 'upstream_error_relayed');
  assert.equal(l.attempts, 1);
});

test('404 whose body says "try again later" is NOT retried (regression)', async () => {
  const r = await post('404-tryagain');
  assert.equal(r.res.status, 404);
  assert.equal(JSON.parse(r.text).error.code, 'not_found');
  assert.equal(hits['404-tryagain'], 1);
  const l = lastRequestLog();
  assert.equal(l.outcome, 'upstream_error_relayed');
  assert.equal(l.attempts, 1);
});

test('hard 503 service_paused stream surfaces committed SSE error without retries', async () => {
  const r = await post('503-service-paused');
  assert.equal(r.res.status, 200);
  const err = r.events.find((e) => e.type === 'error');
  assert.ok(err, 'expected SSE error event for hard 5xx stream failure');
  assert.equal(err.error.code, 'service_paused');
  assert.equal(err.error.status, 503);
  assert.equal(hits['503-service-paused'], 1);
  const l = lastRequestLog();
  assert.equal(l.outcome, 'upstream_error_relayed');
  assert.equal(l.attempts, 1);
  assert.equal(l.retries, 0);
  assert.equal(l.httpStatusToClient, 200);
});

test('hard 502 upstream_unauthorized stream surfaces committed SSE error without retries', async () => {
  const r = await post('502-upstream-unauthorized');
  assert.equal(r.res.status, 200);
  const err = r.events.find((e) => e.type === 'error');
  assert.ok(err, 'expected SSE error event for hard 5xx stream failure');
  assert.equal(err.error.code, 'upstream_unauthorized');
  assert.equal(err.error.status, 502);
  assert.equal(hits['502-upstream-unauthorized'], 1);
  const l = lastRequestLog();
  assert.equal(l.outcome, 'upstream_error_relayed');
  assert.equal(l.attempts, 1);
  assert.equal(l.retries, 0);
  assert.equal(l.httpStatusToClient, 200);
});

test('buffered hard 503 service_paused is relayed without retries', async () => {
  const r = await post('503-service-paused-buffered', { stream: false });
  assert.equal(r.res.status, 503);
  assert.equal(JSON.parse(r.text).error.code, 'service_paused');
  assert.equal(hits['503-service-paused-buffered'], 1);
  const l = lastRequestLog();
  assert.equal(l.outcome, 'upstream_error_relayed');
  assert.equal(l.attempts, 1);
  assert.equal(l.retries, 0);
  assert.equal(l.httpStatusToClient, 503);
});

test('hard service_paused after one retryable 503 is relayed on the committed SSE stream', async () => {
  const r = await post('503-then-paused');
  assert.equal(r.res.status, 200);
  const err = r.events.find((e) => e.type === 'error');
  assert.ok(err, 'expected SSE error event from hard failure');
  assert.equal(err.error.code, 'service_paused');
  assert.equal(hits['503-then-paused'], 2, 'must not retry the hard failure');
  const l = lastRequestLog();
  assert.equal(l.outcome, 'upstream_error_relayed');
  assert.equal(l.attempts, 2);
  assert.equal(l.retries, 1);
  assert.equal(l.httpStatusToClient, 200);
});

test('hard service_paused SSE error event before content is relayed, not retried', async () => {
  const r = await post('sse-error-hard');
  assert.equal(r.res.status, 200);
  const err = r.events.find((e) => e.type === 'error');
  assert.ok(err, 'expected relayed SSE error event');
  assert.equal(err.code, 'service_paused');
  assert.equal(hits['sse-error-hard'], 1);
  const l = lastRequestLog();
  assert.equal(l.outcome, 'upstream_failed_event');
  assert.equal(l.attempts, 1);
  assert.equal(l.retries, 0);
});

test('persistent 503 stream exhausts maxRetries and surfaces SSE error', async () => {
  const r = await post('always-503');
  assert.equal(r.res.status, 200);
  const err = r.events.find((e) => e.type === 'error');
  assert.ok(err, 'expected terminal SSE error event');
  assert.equal(err.error.code, 'api_error');
  assert.match(err.error.message, /retry budget exhausted: max_retries/);
  assert.equal(hits['always-503'], 3);
  const l = lastRequestLog();
  assert.equal(l.outcome, 'retry_budget_exhausted');
  assert.equal(l.retryStopReason, 'max_retries');
  assert.equal(l.attempts, 3);
  assert.equal(l.retries, 2);
  assert.equal(l.httpStatusToClient, 200);
});

test('persistent 503 buffered exhausts maxRetries and relays the last HTTP error', async () => {
  const r = await post('always-503-buffered', { stream: false });
  assert.equal(r.res.status, 503);
  assert.equal(JSON.parse(r.text).error.code, 'api_error');
  assert.equal(hits['always-503-buffered'], 3);
  const l = lastRequestLog();
  assert.equal(l.outcome, 'retry_budget_exhausted');
  assert.equal(l.retryStopReason, 'max_retries');
  assert.equal(l.attempts, 3);
  assert.equal(l.retries, 2);
  assert.equal(l.httpStatusToClient, 503);
});

test('persistent pre-commit SSE retryable errors exhaust maxRetries', async () => {
  const r = await post('sse-error-budget');
  assert.equal(r.res.status, 200);
  const err = r.events.find((e) => e.type === 'error');
  assert.ok(err, 'expected terminal SSE error event');
  assert.equal(err.error.code, 'server_error');
  assert.match(err.error.message, /upstream overloaded \(retry budget exhausted: max_retries\)/);
  assert.equal(hits['sse-error-budget'], 3);
  const l = lastRequestLog();
  assert.equal(l.outcome, 'retry_budget_exhausted');
  assert.equal(l.retryStopReason, 'max_retries');
  assert.equal(l.attempts, 3);
  assert.equal(l.retries, 2);
});

test('persistent empty pre-commit streams exhaust maxRetries', async () => {
  const r = await post('empty-stream-budget');
  assert.equal(r.res.status, 200);
  const err = r.events.find((e) => e.type === 'error');
  assert.ok(err, 'expected terminal SSE error event');
  assert.equal(err.error.code, 'empty_stream');
  assert.match(err.error.message, /premature EOF before any content/);
  assert.equal(hits['empty-stream-budget'], 3);
  const l = lastRequestLog();
  assert.equal(l.outcome, 'retry_budget_exhausted');
  assert.equal(l.retryStopReason, 'max_retries');
  assert.equal(l.attempts, 3);
  assert.equal(l.retries, 2);
});

test('retry wall-clock budget stops retrying before maxRetries', async () => {
  const port = 18802;
  const proxyUrl = `http://127.0.0.1:${port}`;
  const budgetLog = path.join(os.tmpdir(), `chatflowai-proxy-budget-test-${process.pid}.log`);
  try { fs.unlinkSync(budgetLog); } catch {}
  const p = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'server.mjs')], {
    env: {
      ...process.env,
      ABDO_PROXY_CONFIG: ISOLATED_CONFIG,
      CHATFLOWAI_PROXY_PORT: String(port),
      CHATFLOWAI_UPSTREAM: `http://127.0.0.1:${mock.address().port}/v1`,
      CHATFLOWAI_PROXY_LOG: budgetLog,
      CHATFLOWAI_HEARTBEAT_MS: '250',
      CHATFLOWAI_EARLY_GRACE_MS: '600',
      CHATFLOWAI_BACKOFF_INITIAL_MS: '120',
      CHATFLOWAI_BACKOFF_MAX_MS: '200',
      CHATFLOWAI_MAX_RETRIES: '50',
      CHATFLOWAI_RETRY_BUDGET_MS: '700',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  try {
    const started = Date.now();
    for (;;) {
      try { if ((await fetch(`${proxyUrl}/__chatflowai/health`)).ok) break; } catch {}
      if (Date.now() - started > 8000) throw new Error('budget test proxy did not start');
      await new Promise((r) => setTimeout(r, 100));
    }
    const before = hits['always-503-budget'] || 0;
    const res = await fetch(`${proxyUrl}/v1/responses?q=1`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-key',
        'Content-Type': 'application/json',
        'x-test-scenario': 'always-503-budget',
      },
      body: JSON.stringify({ model: 'gpt-6.3-astra', input: 'ping', stream: false }),
    });
    const text = await res.text();
    assert.equal(res.status, 503);
    assert.equal(JSON.parse(text).error.code, 'api_error');
    await new Promise((r) => setTimeout(r, 50));
    const attempts = (hits['always-503-budget'] || 0) - before;
    const entries = fs.readFileSync(budgetLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const reqs = entries.filter((e) => e.event === 'request');
    const last = reqs[reqs.length - 1];
    assert.equal(last.outcome, 'retry_budget_exhausted');
    assert.equal(last.retryStopReason, 'retry_budget');
    assert.ok(attempts >= 2 && attempts <= 10, `expected budget-capped attempts, got ${attempts}`);
    assert.equal(last.attempts, attempts);
    assert.equal(last.retries, attempts - 1);
    assert.ok(last.retries < 50, `expected fewer than 50 retries, got ${last.retries}`);
  } finally {
    try { p.kill(); } catch {}
  }
});

test('local /favicon.ico answers 204 and is never forwarded upstream', async () => {
  const before = readLog().filter((e) => e.event === 'request').length;
  const res = await fetch(`${PROXY}/favicon.ico`);
  assert.equal(res.status, 204);
  await new Promise((r) => setTimeout(r, 150));
  const after = readLog().filter((e) => e.event === 'request').length;
  assert.equal(after, before, 'favicon request must not reach request logging/upstream');
});

test('non-streaming request retried and relayed buffered', async () => {
  const r = await post('nonstream', { stream: false });
  assert.equal(r.res.status, 200);
  assert.equal(JSON.parse(r.text).output_text, 'pong');
  assert.equal(hits.nonstream, 2);
  const l = lastRequestLog();
  assert.equal(l.outcome, 'ok');
  assert.equal(l.attempts, 2);
});

test('heartbeats keep flowing while upstream is busy, content resumes cleanly', async () => {
  const r = await post('heartbeat');
  assert.equal(r.res.status, 200);
  assert.equal(r.deltas, 'pong');
  assert.match(r.text, /: chatflowai-proxy queued:/);
  assert.match(r.text, /: chatflowai-proxy waiting for upstream/);
  // Comments must appear before the first real event.
  assert.ok(r.text.indexOf(': chatflowai-proxy') < r.text.indexOf('event: response.created'));
  assert.equal(hits.heartbeat, 2);
});

test('client disconnect stops the retry loop', async () => {
  const before = hits['always-429'] || 0;
  const ac = new AbortController();
  const p = fetch(`${PROXY}/v1/responses?q=1`, {
    method: 'POST',
    headers: { Authorization: 'Bearer test-key', 'Content-Type': 'application/json', 'x-test-scenario': 'always-429' },
    body: JSON.stringify({ model: 'gpt-6.3-astra', input: 'ping', stream: true }),
    signal: ac.signal,
  });
  // Wait until at least one upstream hit, then abort.
  for (let i = 0; i < 50 && (hits['always-429'] || 0) === before; i++) await new Promise((r) => setTimeout(r, 50));
  ac.abort();
  await p.catch(() => {});
  const afterAbort = hits['always-429'];
  await new Promise((r) => setTimeout(r, 2200));
  assert.equal(hits['always-429'], afterAbort, 'no further upstream attempts after client abort');
  assert.ok(afterAbort - before <= 2);
  const entries = readLog().filter((e) => e.event === 'request');
  const last = entries[entries.length - 1];
  assert.equal(last.outcome, 'client_disconnected');
});

test('slow/hung first attempt gets early 200 SSE headers within grace period', async () => {
  const t0 = performance.now();
  const ac = new AbortController();
  const res = await fetch(`${PROXY}/v1/responses?q=1`, {
    method: 'POST',
    headers: { Authorization: 'Bearer test-key', 'Content-Type': 'application/json', 'x-test-scenario': 'never-respond' },
    body: JSON.stringify({ model: 'gpt-6.3-astra', input: 'ping', stream: true }),
    signal: ac.signal,
  });
  const dt = performance.now() - t0;
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/event-stream/);
  assert.ok(dt < 1500, `headers arrived at ${Math.round(dt)}ms (grace is 600ms in tests)`);
  // The stream should already deliver the queued comment.
  const reader = res.body.getReader();
  const first = await reader.read();
  const text = new TextDecoder().decode(first.value);
  assert.match(text, /: chatflowai-proxy/);
  ac.abort();
  await reader.cancel().catch(() => {});
});

// --- proxy modes tests (dedicated proxy instance + two mock upstreams) ------
const AUX_PROXY_PORT = 18801;
const AUX_PROXY = `http://127.0.0.1:${AUX_PROXY_PORT}`;
const AUX_LOG = path.join(os.tmpdir(), `chatflowai-proxy-modes-test-${process.pid}.log`);
const TOK_A = 'mock-tok-primary-alpha';
const TOK_B = 'mock-tok-backup-beta';

function startAuxMock(handler) {
  const records = [];
  const srv = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    let body = null;
    const rawBody = Buffer.concat(chunks).toString('utf8');
    try { body = JSON.parse(rawBody); } catch {}
    const rec = {
      path: req.url,
      auth: req.headers.authorization,
      stream: body?.stream === true,
      bodyModel: body?.model ?? null,
      bodyItems: Array.isArray(body?.input) ? body.input.length : Array.isArray(body?.messages) ? body.messages.length : null,
      scenarioA: req.headers['x-scenario-a'] || '',
      scenarioB: req.headers['x-scenario-b'] || '',
      compactionScenario: req.headers['x-compaction-scenario'] || '',
      ...(req.headers['x-compaction-scenario'] ? { rawBody, body, contentLength: req.headers['content-length'] } : {}),
    };
    records.push(rec);
    handler(req, res, rec);
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve({ srv, records, port: srv.address().port })));
}

function nonstreamJson(res) {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ id: 'resp_ns', object: 'response', status: 'completed', output_text: 'pong' }));
}

test('two modes: primary default, backup explicit, own models & keys, strict errors, switch API', async () => {
  const localConfig = path.join(__dirname, '..', 'src', 'config.json');
  const beforeConfig = fs.existsSync(localConfig) ? fs.readFileSync(localConfig) : null;
  const a = await startAuxMock((req, res, rec) => {
    const sc = rec.scenarioA || 'ok';
    if (sc === '401') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ message: 'quota exhausted', type: 'one_api_error' }));
      return;
    }
    if (rec.stream) writeFullOk(res);
    else nonstreamJson(res);
  });
  const b = await startAuxMock((req, res, rec) => {
    const sc = rec.scenarioB || 'ok';
    if (sc === '503-once') {
      const n = b.records.filter((r) => r.scenarioB === '503-once').length;
      if (n === 1) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'service_unavailable', message: 'busy', type: 'server_error' } }));
        return;
      }
    }
    if (rec.stream) writeFullOk(res);
    else nonstreamJson(res);
  });

  const AUX_CONFIG = path.join(os.tmpdir(), `abdo-proxy-aux-config-${process.pid}.json`);
  try { fs.unlinkSync(AUX_LOG); } catch {}
  try { fs.unlinkSync(AUX_CONFIG); } catch {}
  const env = {
    ...process.env,
    ABDO_PROXY_CONFIG: AUX_CONFIG,
    CHATFLOWAI_PROXY_PORT: String(AUX_PROXY_PORT),
    CHATFLOWAI_PROXY_LOG: AUX_LOG,
    CHATFLOWAI_HEARTBEAT_MS: '200',
    CHATFLOWAI_EARLY_GRACE_MS: '600',
    CHATFLOWAI_BACKOFF_INITIAL_MS: '120',
    CHATFLOWAI_BACKOFF_MAX_MS: '300',
    CHATFLOWAI_MODES: JSON.stringify([
      { name: 'primary', baseUrl: `http://127.0.0.1:${a.port}/v1`, model: 'gpt-6.3-astra', bearerToken: TOK_A },
      { name: 'backup', baseUrl: `http://127.0.0.1:${b.port}/v1`, model: 'backup-model-v1', bearerToken: TOK_B },
    ]),
    CHATFLOWAI_DEFAULT_MODE: 'primary',
  };
  delete env.CHATFLOWAI_UPSTREAM;
  delete env.CHATFLOWAI_UPSTREAMS;
  delete env.CHATFLOWAI_ACTIVE_UPSTREAM;
  delete env.CHATFLOWAI_DEFAULT_MODE;
  env.CHATFLOWAI_DEFAULT_MODE = 'primary';
  const aux = spawn(process.execPath, [fs.existsSync(path.join(__dirname, '..', 'src', 'server.mjs')) ? path.join(__dirname, '..', 'src', 'server.mjs') : path.join(__dirname, 'server.mjs')], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let auxErr = '';
  aux.stderr.on('data', (d) => (auxErr += d));

  const after = (ms = 20) => new Promise((r) => setTimeout(r, ms));
  const auxLog = () => fs.readFileSync(AUX_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const requestLogs = () => auxLog().filter((e) => e.event === 'request');
  const resetHits = () => { a.records.length = 0; b.records.length = 0; };
  const waitSummaryAfter = async (beforeCount) => {
    for (let i = 0; i < 80; i++) {
      const reqs = requestLogs();
      if (reqs.length > beforeCount) return reqs[reqs.length - 1];
      await after(10);
    }
    throw new Error('request summary was not logged');
  };
  const auxPost = async (urlPath, scenarioA, scenarioB, { stream = true, model = 'gpt-6.3-astra' } = {}) => {
    const res = await fetch(`${AUX_PROXY}${urlPath}`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer client-placeholder',
        'Content-Type': 'application/json',
        'x-scenario-a': scenarioA,
        'x-scenario-b': scenarioB,
      },
      body: JSON.stringify({ model, input: 'ping', stream }),
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { res, text, json };
  };
  const call = async (urlPath, scenarioA, scenarioB, opts) => {
    const before = requestLogs().length;
    const r = await auxPost(urlPath, scenarioA, scenarioB, opts);
    return { ...r, log: await waitSummaryAfter(before) };
  };
  const parseJsonOrFail = async (res) => JSON.parse(await res.text());

  try {
    const started = Date.now();
    for (;;) {
      try {
        const r = await fetch(`${AUX_PROXY}/__chatflowai/health`);
        if (r.ok) break;
      } catch {}
      if (Date.now() - started > 8000) throw new Error(`aux proxy did not start: ${auxErr}`);
      await after(100);
    }

    // Health/root describe both modes (with their models) but never expose keys.
    const hText = await (await fetch(`${AUX_PROXY}/__chatflowai/health`)).text();
    const hj = JSON.parse(hText);
    assert.equal(hj.ok, true);
    assert.equal(hj.mode, 'primary');
    assert.equal(hj.model, 'gpt-6.3-astra');
    assert.equal(hj.upstream, `http://127.0.0.1:${a.port}/v1`);
    assert.deepEqual(hj.modes.map((m) => [m.name, m.model, m.active]), [
      ['primary', 'gpt-6.3-astra', true],
      ['backup', 'backup-model-v1', false],
    ]);
    assert.equal(hText.includes(TOK_A) || hText.includes(TOK_B), false, 'health must not leak keys');
    const rootText = await (await fetch(`${AUX_PROXY}/`)).text();
    assert.equal(rootText.includes(TOK_A) || rootText.includes(TOK_B), false, 'root must not leak keys');
    assert.equal(JSON.parse(rootText).mode, 'primary');

    // Default mode 12zx: hits 12zx only, injects 12zx key, uses 12zx model.
    resetHits();
    let r = await call('/v1/responses?q=1', 'ok', 'ok');
    assert.equal(r.res.status, 200);
    assert.ok(r.text.includes('"delta":"pong"'));
    assert.equal(a.records.length, 1);
    assert.equal(b.records.length, 0, 'default mode must not touch chatflowai');
    assert.equal(a.records[0].auth, `Bearer ${TOK_A}`);
    assert.equal(a.records[0].path, '/v1/responses?q=1');
    assert.equal(a.records[0].bodyModel, 'gpt-6.3-astra');
    assert.equal(r.log.mode, 'primary');
    assert.equal(r.log.model, 'gpt-6.3-astra');
    assert.equal(r.log.upstreamModel, 'gpt-6.3-astra');
    assert.equal(r.log.attempts, 1);
    assert.equal(r.log.retries, 0);
    assert.equal(r.log.outcome, 'ok');

    // A mode's configured model overrides whatever model the client asked for.
    resetHits();
    r = await call('/v1/responses', 'ok', 'ok', { model: 'gpt-6.2-sol' });
    assert.equal(r.res.status, 200);
    assert.equal(a.records.length, 1);
    assert.equal(a.records[0].bodyModel, 'gpt-6.3-astra', '12zx mode must rewrite body.model to its own model');
    assert.equal(r.log.model, 'gpt-6.2-sol');
    assert.equal(r.log.upstreamModel, 'gpt-6.3-astra');

    // Explicit chatflowai mode (/m/backup/v1/*): hits chatflowai only,
    // injects its key and rewrites the model to the chatflowai mode's model.
    resetHits();
    r = await call('/m/backup/v1/responses?q=1', 'ok', 'ok');
    assert.equal(r.res.status, 200);
    assert.ok(r.text.includes('"delta":"pong"'));
    assert.equal(a.records.length, 0, 'explicit chatflowai mode must not touch 12zx');
    assert.equal(b.records.length, 1);
    assert.equal(b.records[0].auth, `Bearer ${TOK_B}`);
    assert.equal(b.records[0].path, '/v1/responses?q=1');
    assert.equal(b.records[0].bodyModel, 'backup-model-v1');
    assert.equal(r.log.mode, 'backup');
    assert.equal(r.log.model, 'gpt-6.3-astra');
    assert.equal(r.log.upstreamModel, 'backup-model-v1');
    assert.equal(r.log.attempts, 1);
    assert.equal(r.log.outcome, 'ok');

    // Modes are strict: a fatal 401 in 12zx is relayed, never answered by chatflowai.
    resetHits();
    r = await call('/v1/responses', '401', 'ok');
    assert.equal(r.res.status, 401);
    assert.equal(JSON.parse(r.text).message, 'quota exhausted');
    assert.equal(a.records.length, 1);
    assert.equal(b.records.length, 0, 'chatflowai must not answer for 12zx mode');
    assert.equal(r.log.mode, 'primary');
    assert.equal(r.log.outcome, 'upstream_error_relayed');
    assert.equal(r.log.attempts, 1);
    assert.equal(r.log.retries, 0);
    assert.deepEqual(r.log.statuses, ['401']);
    assert.equal(r.log.httpStatusToClient, 401);

    // Retryable 503 inside a mode is retried on the same mode only.
    resetHits();
    r = await call('/m/backup/v1/responses', 'ok', '503-once');
    assert.equal(r.res.status, 200);
    assert.ok(r.text.includes('"delta":"pong"'));
    assert.equal(a.records.length, 0);
    assert.equal(b.records.length, 2);
    assert.equal(b.records[0].bodyModel, 'backup-model-v1');
    assert.equal(r.log.mode, 'backup');
    assert.equal(r.log.attempts, 2);
    assert.equal(r.log.retries, 1);
    assert.deepEqual(r.log.statuses, ['503:service_unavailable', '200']);
    assert.equal(r.log.outcome, 'ok');

    // Buffered (non-stream) request uses the explicit mode + model rewrite too.
    resetHits();
    r = await call('/m/backup/v1/responses', 'ok', 'ok', { stream: false });
    assert.equal(r.res.status, 200);
    assert.equal(r.json.output_text, 'pong');
    assert.equal(a.records.length, 0);
    assert.equal(b.records.length, 1);
    assert.equal(b.records[0].stream, false);
    assert.equal(b.records[0].bodyModel, 'backup-model-v1');
    assert.equal(r.log.stream, false);
    assert.equal(r.log.mode, 'backup');
    assert.equal(r.log.outcome, 'ok');

    // Unknown explicit mode is a local 404, never forwarded or counted.
    resetHits();
    const reqsBefore = requestLogs().length;
    const badMode = await fetch(`${AUX_PROXY}/m/nope/v1/responses`, {
      method: 'POST',
      headers: { Authorization: 'Bearer client-placeholder', 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-6.3-astra', input: 'ping', stream: true }),
    });
    assert.equal(badMode.status, 404);
    const badJson = JSON.parse(await badMode.text());
    assert.match(badJson.error.message, /unknown proxy mode/);
    assert.deepEqual(badJson.error.available, ['primary', 'backup']);
    assert.equal(a.records.length + b.records.length, 0);
    await after(100);
    assert.equal(requestLogs().length, reqsBefore);

    // Local mode API: read, validation, switch default, legacy alias.
    let m = await parseJsonOrFail(await fetch(`${AUX_PROXY}/__chatflowai/mode`));
    assert.equal(m.mode, 'primary');
    assert.equal(m.model, 'gpt-6.3-astra');
    assert.equal((await fetch(`${AUX_PROXY}/__chatflowai/mode`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'nope' }),
    })).status, 400);
    assert.equal((await fetch(`${AUX_PROXY}/__chatflowai/mode`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{not json',
    })).status, 400);
    assert.equal((await fetch(`${AUX_PROXY}/__chatflowai/mode`, {
      method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify({ name: 'primary' }),
    })).status, 415);
    assert.equal((await fetch(`${AUX_PROXY}/__chatflowai/mode`, { method: 'DELETE' })).status, 405);

    const sw = await fetch(`${AUX_PROXY}/__chatflowai/mode`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'backup' }),
    });
    assert.equal(sw.status, 200);
    const swText = await sw.text();
    const swj = JSON.parse(swText);
    assert.equal(swj.mode, 'backup');
    assert.equal(swj.model, 'backup-model-v1');
    assert.equal(swj.upstream, `http://127.0.0.1:${b.port}/v1`);
    assert.deepEqual(swj.modes.map((u) => [u.name, u.active]), [['primary', false], ['backup', true]]);
    assert.equal(/bearerToken|sk-test-mode/.test(swText), false, 'mode API must not expose keys');
    // Active switch persists to the explicitly configured ABDO_PROXY_CONFIG path.
    const savedCfg = JSON.parse(fs.readFileSync(AUX_CONFIG, 'utf8'));
    assert.equal(savedCfg.defaultMode, 'backup');
    assert.deepEqual(savedCfg.modes.map((u) => u.name), ['primary', 'backup']);
    assert.equal(savedCfg.modes.find((u) => u.name === 'backup').bearerToken, TOK_B);
    const hs = await parseJsonOrFail(await fetch(`${AUX_PROXY}/__chatflowai/health`));
    assert.equal(hs.mode, 'backup');
    assert.equal(hs.model, 'backup-model-v1');
    assert.equal(hs.upstream, `http://127.0.0.1:${b.port}/v1`);
    assert.ok(auxLog().some((e) => e.event === 'mode_switch' && e.from === 'primary' && e.to === 'backup'));

    // New /v1/* requests now use the switched default (backup mode/model).
    resetHits();
    r = await call('/v1/responses', 'ok', 'ok');
    assert.equal(r.res.status, 200);
    assert.ok(r.text.includes('"delta":"pong"'));
    assert.equal(a.records.length, 0);
    assert.equal(b.records.length, 1);
    assert.equal(b.records[0].auth, `Bearer ${TOK_B}`);
    assert.equal(b.records[0].bodyModel, 'backup-model-v1');
    assert.equal(r.log.mode, 'backup');

    // Explicit /m/primary/v1/* still selects primary regardless of the default mode.
    resetHits();
    r = await call('/m/primary/v1/responses', 'ok', 'ok');
    assert.equal(r.res.status, 200);
    assert.equal(a.records.length, 1);
    assert.equal(b.records.length, 0);
    assert.equal(a.records[0].auth, `Bearer ${TOK_A}`);
    assert.equal(a.records[0].bodyModel, 'gpt-6.3-astra');
    assert.equal(r.log.mode, 'primary');
    assert.equal(r.log.upstreamModel, 'gpt-6.3-astra');

    // Legacy /__chatflowai/upstream alias still works (switch back to primary).
    const sw2 = await fetch(`${AUX_PROXY}/__chatflowai/upstream`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'primary' }),
    });
    assert.equal(sw2.status, 200);
    assert.equal((await sw2.json()).mode, 'primary');
    assert.equal((await parseJsonOrFail(await fetch(`${AUX_PROXY}/__chatflowai/upstream`))).mode, 'primary');
    assert.equal((await parseJsonOrFail(await fetch(`${AUX_PROXY}/__chatflowai/modes`))).modes.length, 2);
    assert.equal(JSON.parse(fs.readFileSync(AUX_CONFIG, 'utf8')).defaultMode, 'primary');
    assert.deepEqual(fs.existsSync(localConfig) ? fs.readFileSync(localConfig) : null, beforeConfig, 'tests must not write repo src/config.json');
  } finally {
    try { aux.kill(); } catch {}
    try { a.srv.close(); a.srv.closeAllConnections?.(); } catch {}
    try { b.srv.close(); b.srv.closeAllConnections?.(); } catch {}
    try { fs.unlinkSync(AUX_CONFIG); } catch {}
  }
});



test('502 Bad Gateway x3 then 200 SSE recovers cleanly without leaking HTML', async () => {
  const srv = await startAuxMock((req, res) => {
    const n = srv.records.length;
    if (n <= 3) {
      res.writeHead(502, { 'Content-Type': 'text/html' });
      res.end('<html><body><h1>502 Bad Gateway</h1></body></html>');
      return;
    }
    writeFullOk(res, 'pong-502');
  });
  const port = 18805;
  const log = path.join(os.tmpdir(), `abdo-proxy-502-test-${process.pid}.log`);
  try { fs.unlinkSync(log); } catch {}
  const serverFile = fs.existsSync(path.join(__dirname, '..', 'src', 'server.mjs'))
    ? path.join(__dirname, '..', 'src', 'server.mjs')
    : path.join(__dirname, 'server.mjs');
  const p = spawn(process.execPath, [serverFile], {
    env: {
      ...process.env,
      ABDO_PROXY_CONFIG: ISOLATED_CONFIG,
      CHATFLOWAI_PROXY_PORT: String(port),
      CHATFLOWAI_PROXY_LOG: log,
      CHATFLOWAI_EARLY_GRACE_MS: '50',
      CHATFLOWAI_HEARTBEAT_MS: '120',
      CHATFLOWAI_BACKOFF_INITIAL_MS: '60',
      CHATFLOWAI_BACKOFF_MAX_MS: '150',
      CHATFLOWAI_MODES: JSON.stringify([{ name: 'edge', baseUrl: `http://127.0.0.1:${srv.port}/v1`, bearerToken: 'mock-tok-edge' }]),
      CHATFLOWAI_DEFAULT_MODE: 'edge',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  try {
    await new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error('502 test proxy timeout')), 5000);
      p.stdout.once('data', () => { clearTimeout(t); res(); });
    });
    const r = await fetch(`http://127.0.0.1:${port}/m/edge/v1/responses`, {
      method: 'POST',
      headers: { Authorization: 'Bearer local-placeholder', 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-6.1-sol', input: 'ping', stream: true }),
    });
    const text = await r.text();
    assert.equal(r.status, 200);
    assert.equal(srv.records.length, 4);
    assert.ok(srv.records.every((x) => x.auth === 'Bearer mock-tok-edge'));
    assert.ok(srv.records.every((x) => x.bodyModel === 'gpt-6.1-sol'));
    assert.ok(text.includes('"pong-502"'));
    assert.ok(text.includes('response.completed'));
    assert.equal(text.includes('502 Bad Gateway'), false);
    assert.ok(text.includes(': chatflowai-proxy'));
  } finally {
    try { p.kill(); } catch {}
    try { srv.srv.close(); srv.srv.closeAllConnections?.(); } catch {}
    try { fs.unlinkSync(log); } catch {}
  }
});

test('modelAliases rewrites only targeted models and leaves supported models untouched', async () => {
  const srv = await startAuxMock((req, res) => {
    writeFullOk(res, 'ok-alias');
  });
  const port = 18806;
  const log = path.join(os.tmpdir(), `abdo-proxy-alias-test-${process.pid}.log`);
  try { fs.unlinkSync(log); } catch {}
  const serverFile = fs.existsSync(path.join(__dirname, '..', 'src', 'server.mjs'))
    ? path.join(__dirname, '..', 'src', 'server.mjs')
    : path.join(__dirname, 'server.mjs');
  const p = spawn(process.execPath, [serverFile], {
    env: {
      ...process.env,
      ABDO_PROXY_CONFIG: ISOLATED_CONFIG,
      CHATFLOWAI_PROXY_PORT: String(port),
      CHATFLOWAI_PROXY_LOG: log,
      CHATFLOWAI_MODES: JSON.stringify([
        {
          name: 'aliased',
          baseUrl: `http://127.0.0.1:${srv.port}/v1`,
          bearerToken: 'mock-tok-alias',
          modelAliases: { 'unsupported-mini': 'working-flagship' },
        },
      ]),
      CHATFLOWAI_DEFAULT_MODE: 'aliased',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  try {
    await new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error('alias test proxy timeout')), 5000);
      p.stdout.once('data', () => { clearTimeout(t); res(); });
    });
    const r1 = await fetch(`http://127.0.0.1:${port}/m/aliased/v1/responses`, {
      method: 'POST',
      headers: { Authorization: 'Bearer local', 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'unsupported-mini', input: 'hi', stream: true }),
    });
    await r1.text();
    const r2 = await fetch(`http://127.0.0.1:${port}/m/aliased/v1/responses`, {
      method: 'POST',
      headers: { Authorization: 'Bearer local', 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'native-supported-model', input: 'hi', stream: true }),
    });
    await r2.text();
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    assert.equal(srv.records[0].bodyModel, 'working-flagship');
    assert.equal(srv.records[1].bodyModel, 'native-supported-model');
  } finally {
    try { p.kill(); } catch {}
    try { srv.srv.close(); srv.srv.closeAllConnections?.(); } catch {}
    try { fs.unlinkSync(log); } catch {}
  }
});

test('blockedModels and allowedModels reject disallowed models locally with no fallback', async () => {
  const srv = await startAuxMock((req, res) => {
    writeFullOk(res, 'ok-strict');
  });
  const port = 18807;
  const log = path.join(os.tmpdir(), `abdo-proxy-strict-model-${process.pid}.log`);
  try { fs.unlinkSync(log); } catch {}
  const serverFile = fs.existsSync(path.join(__dirname, '..', 'src', 'server.mjs'))
    ? path.join(__dirname, '..', 'src', 'server.mjs')
    : path.join(__dirname, 'server.mjs');
  const p = spawn(process.execPath, [serverFile], {
    env: {
      ...process.env,
      ABDO_PROXY_CONFIG: ISOLATED_CONFIG,
      CHATFLOWAI_PROXY_PORT: String(port),
      CHATFLOWAI_PROXY_LOG: log,
      CHATFLOWAI_MODES: JSON.stringify([
        {
          name: 'strict',
          baseUrl: `http://127.0.0.1:${srv.port}/v1`,
          bearerToken: 'mock-tok-strict',
          blockedModels: ['gpt-6-luna'],
          allowedModels: ['gpt-6.3-astra', 'gpt-6.1-sol'],
          modelAliases: { 'gpt-6-luna': 'gpt-6.3-astra' },
        },
      ]),
      CHATFLOWAI_DEFAULT_MODE: 'strict',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  try {
    await new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error('strict model test proxy timeout')), 5000);
      p.stdout.once('data', () => { clearTimeout(t); res(); });
    });

    // 1. Blocked model fails fast locally even if an alias existed — never hits upstream.
    const rBlocked = await fetch(`http://127.0.0.1:${port}/m/strict/v1/responses`, {
      method: 'POST',
      headers: { Authorization: 'Bearer local', 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-6-luna', input: 'hi', stream: true }),
    });
    const jBlocked = await rBlocked.json();
    assert.equal(rBlocked.status, 400);
    assert.equal(jBlocked.error.code, 'model_blocked');
    assert.equal(srv.records.length, 0);

    // 2. Model outside allowedModels fails fast locally — never hits upstream.
    const rNotAllowed = await fetch(`http://127.0.0.1:${port}/m/strict/v1/responses`, {
      method: 'POST',
      headers: { Authorization: 'Bearer local', 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'unlisted-model', input: 'hi', stream: true }),
    });
    const jNotAllowed = await rNotAllowed.json();
    assert.equal(rNotAllowed.status, 400);
    assert.equal(jNotAllowed.error.code, 'model_not_allowed');
    assert.equal(srv.records.length, 0);

    // 3. Allowed model passes through untouched with exact name.
    const rOk = await fetch(`http://127.0.0.1:${port}/m/strict/v1/responses`, {
      method: 'POST',
      headers: { Authorization: 'Bearer local', 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-6.3-astra', input: 'hi', stream: true }),
    });
    const okText = await rOk.text();
    assert.equal(rOk.status, 200);
    assert.ok(okText.includes('ok-strict'));
    assert.equal(srv.records.length, 1);
    assert.equal(srv.records[0].bodyModel, 'gpt-6.3-astra');

    // 4. Health exposes policy safely (no secrets).
    const health = await (await fetch(`http://127.0.0.1:${port}/__chatflowai/health`)).json();
    assert.deepEqual(health.modes[0].blockedModels, ['gpt-6-luna']);
    assert.deepEqual(health.modes[0].allowedModels, ['gpt-6.3-astra', 'gpt-6.1-sol']);
  } finally {
    try { p.kill(); } catch {}
    try { srv.srv.close(); srv.srv.closeAllConnections?.(); } catch {}
    try { fs.unlinkSync(log); } catch {}
  }
});

test('global gpt-6-luna deny-list stops fixed-model fallback, prefix/case variants and unsafe rewrites, and logs every rejection', async () => {
  const srv = await startAuxMock((req, res) => {
    writeFullOk(res, 'ok-global-block');
  });
  const port = 18808;
  const log = path.join(os.tmpdir(), `abdo-proxy-global-block-${process.pid}.log`);
  try { fs.unlinkSync(log); } catch {}
  const serverFile = fs.existsSync(path.join(__dirname, '..', 'src', 'server.mjs'))
    ? path.join(__dirname, '..', 'src', 'server.mjs')
    : path.join(__dirname, 'server.mjs');
  const p = spawn(process.execPath, [serverFile], {
    env: {
      ...process.env,
      ABDO_PROXY_CONFIG: ISOLATED_CONFIG,
      CHATFLOWAI_PROXY_PORT: String(port),
      CHATFLOWAI_PROXY_LOG: log,
      CHATFLOWAI_EARLY_GRACE_MS: '80',
      CHATFLOWAI_MODES: JSON.stringify([
        {
          name: 'twelve',
          baseUrl: `http://127.0.0.1:${srv.port}/v1`,
          bearerToken: 'mock-tok-twelve',
          model: 'gpt-6.3-astra',
          allowedModels: ['gpt-6.3-astra', 'gpt-6.1-sol'],
        },
        {
          name: 'badrewrite',
          baseUrl: `http://127.0.0.1:${srv.port}/v1`,
          bearerToken: 'mock-tok-badrewrite',
          model: 'gpt-6-luna',
        },
      ]),
      CHATFLOWAI_DEFAULT_MODE: 'twelve',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let errText = '';
  p.stderr.on('data', (d) => (errText += d));
  const base = `http://127.0.0.1:${port}`;
  const post = async (urlPath, model) => {
    const payload = { input: 'ping', stream: true };
    if (model !== undefined) payload.model = model;
    const r = await fetch(`${base}${urlPath}`, {
      method: 'POST',
      headers: { Authorization: 'Bearer client-placeholder', 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { r, text, json };
  };
  try {
    const started = Date.now();
    for (;;) {
      try { if ((await fetch(`${base}/__chatflowai/health`)).ok) break; } catch {}
      if (Date.now() - started > 8000) throw new Error(`global block proxy did not start: ${errText}`);
      await new Promise((r) => setTimeout(r, 80));
    }

    const h = await (await fetch(`${base}/__chatflowai/health`)).json();
    assert.deepEqual(h.globalBlockedModels, ['gpt-6-luna']);
    assert.deepEqual(h.modes.find((m) => m.name === 'twelve').blockedModels, ['gpt-6-luna']);

    // 1. Case-insensitive + provider-prefixed fallback name is rejected before any rewrite.
    let r = await post('/v1/responses', 'OpenAI/GPT-6-LUNA');
    assert.equal(r.r.status, 400);
    assert.equal(r.json.error.code, 'model_blocked');
    assert.equal(r.json.error.rule, 'blocked');
    assert.match(r.json.error.message, /gpt-6-luna/i);
    assert.equal(srv.records.length, 0, 'blocked fallback must never hit upstream');

    // 2. Whitelisted provider also rejects a JSON request that omits the model.
    r = await post('/v1/responses', undefined);
    assert.equal(r.r.status, 400);
    assert.equal(r.json.error.code, 'model_not_allowed');
    assert.equal(r.json.error.rule, 'missing_model');
    assert.equal(srv.records.length, 0);

    // 3. A fixed model/rewrite that would resolve to a blocked model is rejected too.
    r = await post('/m/badrewrite/v1/responses', 'gpt-6.3-astra');
    assert.equal(r.r.status, 400);
    assert.equal(r.json.error.code, 'model_blocked');
    assert.equal(r.json.error.rule, 'rewrite_to_blocked');
    assert.match(r.json.error.message, /gpt-6-luna/);
    assert.match(r.json.error.message, /nothing was sent upstream/i);
    assert.equal(srv.records.length, 0, 'unsafe rewrite target must never hit upstream');

    // 4. Normal allowed requests still work and use the fixed rewrite.
    r = await post('/v1/responses', 'gpt-6.1-sol');
    assert.equal(r.r.status, 200);
    assert.ok(r.text.includes('ok-global-block'));
    assert.equal(srv.records.length, 1);
    assert.equal(srv.records[0].auth, 'Bearer mock-tok-twelve');
    assert.equal(srv.records[0].bodyModel, 'gpt-6.3-astra');

    await new Promise((res) => setTimeout(res, 40));
    const logText = fs.readFileSync(log, 'utf8');
    assert.equal(logText.includes('mock-tok-twelve') || logText.includes('mock-tok-badrewrite'), false, 'policy log must not contain API keys');
    const events = logText.trim().split('\n').map((l) => JSON.parse(l));
    const blockedEvents = events.filter((e) => e.event === 'model_blocked');
    assert.equal(blockedEvents.length, 3);
    assert.deepEqual(blockedEvents.map((e) => e.rule), ['blocked', 'missing_model', 'rewrite_to_blocked']);
    assert.equal(blockedEvents[0].mode, 'twelve');
    assert.equal(blockedEvents[0].model, 'OpenAI/GPT-6-LUNA');
    assert.equal(blockedEvents[0].matched, 'gpt-6-luna');
    assert.equal(blockedEvents[2].mode, 'badrewrite');
    assert.equal(blockedEvents[2].upstreamModel, 'gpt-6-luna');

    const reqLogs = events.filter((e) => e.event === 'request');
    assert.equal(reqLogs.length, 4);
    const blockedReq = reqLogs[0];
    assert.equal(blockedReq.outcome, 'model_blocked');
    assert.equal(blockedReq.httpStatusToClient, 400);
    assert.deepEqual(blockedReq.statuses, ['400']);
    assert.equal(blockedReq.policyRule, 'blocked');
    assert.equal(blockedReq.blockedBy, 'gpt-6-luna');
    assert.match(blockedReq.blockReason, /No fallback or rewrite was sent upstream/);
    assert.equal(reqLogs[1].outcome, 'model_not_allowed');
    assert.equal(reqLogs[1].policyRule, 'missing_model');
    assert.equal(reqLogs[2].policyRule, 'rewrite_to_blocked');
    assert.equal(reqLogs[3].outcome, 'ok');
  } finally {
    try { p.kill(); } catch {}
    try { srv.srv.close(); srv.srv.closeAllConnections?.(); } catch {}
    try { fs.unlinkSync(log); } catch {}
  }
});

test('dashboard provider API adds providers, keeps keys private, edits whitelists, switches active provider, persists config and logs blocked attempts', async () => {
  const a = await startAuxMock((req, res) => writeFullOk(res, 'ok-alpha'));
  const b = await startAuxMock((req, res) => writeFullOk(res, 'ok-beta'));
  const c = await startAuxMock((req, res) => writeFullOk(res, 'ok-astra'));
  const proxyPort = 18810;
  const dashPort = 18811;
  const proxy = `http://127.0.0.1:${proxyPort}`;
  const dash = `http://127.0.0.1:${dashPort}`;
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'abdo-proxy-api-'));
  const configPath = path.join(tempRoot, 'config.json');
  const log = path.join(tempRoot, 'proxy.log');
  const TOK_ALPHA = 'tok-alpha-secret-9911';
  const TOK_BETA = 'tok-beta-secret-9922';
  const TOK_ASTRA = 'tok-astra-secret-9933';
  fs.writeFileSync(configPath, JSON.stringify({
    host: '127.0.0.1',
    port: proxyPort,
    blockedModels: ['gpt-6-luna'],
    defaultMode: 'alpha',
    modes: [
      { name: 'alpha', baseUrl: `http://127.0.0.1:${a.port}/v1`, bearerToken: TOK_ALPHA, model: 'alpha-fixed', allowedModels: ['alpha-fixed'] },
      { name: 'beta', baseUrl: `http://127.0.0.1:${b.port}/v1`, bearerToken: TOK_BETA },
    ],
  }, null, 2));
  const serverFile = fs.existsSync(path.join(__dirname, '..', 'src', 'server.mjs'))
    ? path.join(__dirname, '..', 'src', 'server.mjs')
    : path.join(__dirname, 'server.mjs');
  const dashFile = fs.existsSync(path.join(__dirname, '..', 'src', 'dashboard.mjs'))
    ? path.join(__dirname, '..', 'src', 'dashboard.mjs')
    : path.join(__dirname, 'dashboard.mjs');
  const p = spawn(process.execPath, [serverFile], {
    env: {
      ...process.env,
      ABDO_PROXY_CONFIG: configPath,
      CHATFLOWAI_PROXY_PORT: String(proxyPort),
      CHATFLOWAI_PROXY_LOG: log,
      CHATFLOWAI_HEARTBEAT_MS: '120',
      CHATFLOWAI_EARLY_GRACE_MS: '80',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const dchild = spawn(process.execPath, [dashFile], {
    env: {
      ...process.env,
      CHATFLOWAI_DASHBOARD_PORT: String(dashPort),
      CHATFLOWAI_PROXY_URL: proxy,
      CHATFLOWAI_PROXY_LOG: log,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let proxyErr = '';
  let dashErr = '';
  p.stderr.on('data', (d) => (proxyErr += d));
  dchild.stderr.on('data', (d) => (dashErr += d));
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const waitOk = async (url, label) => {
    const started = Date.now();
    for (;;) {
      try { if ((await fetch(url)).ok) return; } catch {}
      if (Date.now() - started > 8000) throw new Error(`${label} did not start: ${label === 'proxy' ? proxyErr : dashErr}`);
      await sleep(80);
    }
  };
  const dashJson = async (urlPath, method = 'GET', body, contentType = 'application/json') => {
    const opts = { method, headers: { Accept: 'application/json' } };
    if (body !== undefined) {
      opts.headers['Content-Type'] = contentType;
      opts.body = JSON.stringify(body);
    }
    const res = await fetch(`${dash}${urlPath}`, opts);
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { res, text, json };
  };
  const proxyPost = async (urlPath, model) => {
    const res = await fetch(`${proxy}${urlPath}`, {
      method: 'POST',
      headers: { Authorization: 'Bearer client-placeholder', 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, input: 'ping', stream: true }),
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { res, text, json };
  };
  const disk = () => JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const noSecrets = (text) => !text.includes(TOK_ALPHA) && !text.includes(TOK_BETA) && !text.includes(TOK_ASTRA);

  try {
    await waitOk(`${proxy}/__chatflowai/health`, 'proxy');
    await waitOk(`${dash}/__dashboard/health`, 'dashboard');

    // Listed providers never expose API keys.
    let r = await dashJson('/api/providers');
    assert.equal(r.res.status, 200);
    assert.deepEqual(r.json.modes.map((m) => [m.name, m.active, m.hasToken]), [
      ['alpha', true, true],
      ['beta', false, true],
    ]);
    assert.equal(noSecrets(r.text), true, 'GET /api/providers must never expose API keys');

    // Add a third provider (astra) with whitelist + alias and make it active.
    const astraUrl = `http://127.0.0.1:${c.port}/v1`;
    r = await dashJson('/api/providers', 'POST', {
      name: 'astra',
      baseUrl: astraUrl,
      bearerToken: TOK_ASTRA,
      model: '',
      allowedModels: ['gpt-6.3-astra', 'gpt-6.1-sol'],
      blockedModels: ['gpt-6-luna'],
      modelAliases: 'legacy-mini = gpt-6.1-sol',
      setActive: true,
    });
    assert.equal(r.res.status, 200, r.text);
    assert.equal(r.json.ok, true);
    assert.equal(r.json.created, true);
    assert.equal(r.json.mode, 'astra');
    assert.equal(r.json.provider.active, true);
    assert.equal(r.json.provider.hasToken, true);
    assert.deepEqual(r.json.provider.allowedModels, ['gpt-6.3-astra', 'gpt-6.1-sol']);
    assert.deepEqual(r.json.provider.blockedModels, ['gpt-6-luna']);
    assert.deepEqual(r.json.provider.ownBlockedModels, ['gpt-6-luna']);
    assert.deepEqual(r.json.provider.modelAliases, { 'legacy-mini': 'gpt-6.1-sol' });
    assert.equal(noSecrets(r.text), true, 'provider save response must never expose API keys');

    let dsk = disk();
    assert.equal(dsk.defaultMode, 'astra');
    assert.deepEqual(dsk.modes.map((m) => m.name), ['alpha', 'beta', 'astra']);
    let astraDisk = dsk.modes.find((m) => m.name === 'astra');
    assert.equal(astraDisk.bearerToken, TOK_ASTRA);
    assert.deepEqual(astraDisk.allowedModels, ['gpt-6.3-astra', 'gpt-6.1-sol']);
    assert.deepEqual(astraDisk.blockedModels, ['gpt-6-luna']);
    assert.deepEqual(astraDisk.modelAliases, { 'legacy-mini': 'gpt-6.1-sol' });
    assert.equal(Object.prototype.hasOwnProperty.call(dsk, 'upstreams'), false, 'legacy upstreams key should be removed on save');

    // New default /v1 traffic uses the newly added provider's key and whitelist.
    r = await proxyPost('/v1/responses', 'gpt-6.1-sol');
    assert.equal(r.res.status, 200);
    assert.ok(r.text.includes('ok-astra'));
    assert.equal(a.records.length + b.records.length, 0);
    assert.equal(c.records.length, 1);
    assert.equal(c.records[0].auth, `Bearer ${TOK_ASTRA}`);
    assert.equal(c.records[0].bodyModel, 'gpt-6.1-sol');
    assert.equal(c.records[0].path, '/v1/responses');

    // Blocked fallback and non-whitelisted model are rejected locally with no upstream hit.
    r = await proxyPost('/v1/responses', 'gpt-6-luna');
    assert.equal(r.res.status, 400);
    assert.equal(r.json.error.code, 'model_blocked');
    assert.equal(r.json.error.rule, 'blocked');
    r = await proxyPost('/v1/responses', 'legacy-mini');
    assert.equal(r.res.status, 400);
    assert.equal(r.json.error.code, 'model_not_allowed');
    assert.equal(r.json.error.rule, 'not_whitelisted');
    assert.equal(c.records.length, 1, 'rejected models must not reach the upstream');

    r = await proxyPost('/v1/responses', 'gpt-6.3-astra');
    assert.equal(r.res.status, 200);
    assert.equal(c.records.length, 2);
    assert.equal(c.records[1].bodyModel, 'gpt-6.3-astra');

    // Policy conflicts and bad input are rejected by the API with clear 400s.
    r = await dashJson('/api/providers', 'POST', {
      name: 'alpha', baseUrl: `http://127.0.0.1:${a.port}/v1`, allowedModels: ['gpt-6-luna'], setActive: false,
    });
    assert.equal(r.res.status, 400);
    assert.match(r.json.error, /cannot be whitelisted/i);
    r = await dashJson('/api/providers', 'POST', { name: 'broken', baseUrl: 'ftp://example.com', setActive: false });
    assert.equal(r.res.status, 400);
    assert.match(r.json.error, /Base URL/i);
    assert.deepEqual(disk().modes.map((m) => m.name), ['alpha', 'beta', 'astra']);

    // Edit astra's whitelist without resending its API key: key, alias and blocked list survive.
    r = await dashJson('/api/providers', 'POST', {
      name: 'astra', baseUrl: astraUrl, model: '', allowedModels: ['gpt-6.3-astra'], setActive: false,
    });
    assert.equal(r.res.status, 200, r.text);
    assert.equal(r.json.provider.hasToken, true);
    assert.deepEqual(r.json.provider.allowedModels, ['gpt-6.3-astra']);
    assert.deepEqual(r.json.provider.ownBlockedModels, ['gpt-6-luna']);
    assert.deepEqual(r.json.provider.modelAliases, { 'legacy-mini': 'gpt-6.1-sol' });
    assert.equal(noSecrets(r.text), true);
    astraDisk = disk().modes.find((m) => m.name === 'astra');
    assert.equal(astraDisk.bearerToken, TOK_ASTRA, 'blank API key on edit must keep the saved key');
    assert.deepEqual(astraDisk.allowedModels, ['gpt-6.3-astra']);
    assert.deepEqual(astraDisk.modelAliases, { 'legacy-mini': 'gpt-6.1-sol' });
    assert.deepEqual(astraDisk.blockedModels, ['gpt-6-luna']);

    r = await proxyPost('/v1/responses', 'gpt-6.1-sol');
    assert.equal(r.res.status, 400);
    assert.equal(r.json.error.code, 'model_not_allowed');
    r = await proxyPost('/v1/responses', 'gpt-6.3-astra');
    assert.equal(r.res.status, 200);
    assert.equal(c.records.length, 3);
    assert.equal(c.records[2].auth, `Bearer ${TOK_ASTRA}`, 'edit without a new key must keep using the saved key');

    // Switch the active provider through the dashboard API; new /v1 traffic follows.
    r = await dashJson('/api/activate', 'POST', { name: 'beta' });
    assert.equal(r.res.status, 200, r.text);
    assert.equal(r.json.mode, 'beta');
    assert.equal(disk().defaultMode, 'beta');
    r = await proxyPost('/v1/responses', 'pass-through-model');
    assert.equal(r.res.status, 200);
    assert.ok(r.text.includes('ok-beta'));
    assert.equal(b.records.length, 1);
    assert.equal(b.records[0].auth, `Bearer ${TOK_BETA}`);
    assert.equal(b.records[0].bodyModel, 'pass-through-model');
    assert.equal(c.records.length, 3);

    // Dashboard /api/data exposes blocked-model log entries without any key leakage.
    await sleep(60);
    const dataRes = await fetch(`${dash}/api/data`);
    const dataText = await dataRes.text();
    assert.equal(dataRes.status, 200);
    assert.equal(noSecrets(dataText), true, '/api/data must never expose API keys');
    const data = JSON.parse(dataText);
    assert.ok(data.summary.blocked >= 3, `expected blocked summary >= 3, got ${data.summary.blocked}`);
    const blockedModels = data.blockedLog.map((e) => `${e.mode}:${e.model}:${e.rule}`);
    assert.ok(blockedModels.includes('astra:gpt-6-luna:blocked'));
    assert.ok(blockedModels.includes('astra:legacy-mini:not_whitelisted'));
    assert.ok(blockedModels.some((x) => x === 'astra:gpt-6.1-sol:not_whitelisted'));
    const astraInfo = data.proxy.modes.find((m) => m.name === 'astra');
    assert.equal(astraInfo.hasToken, true);
    assert.equal(Object.prototype.hasOwnProperty.call(astraInfo, 'bearerToken'), false);

    // Delete providers via the dashboard API; deleting the active one promotes the first remaining.
    r = await dashJson('/api/providers/astra', 'DELETE');
    assert.equal(r.res.status, 200, r.text);
    assert.equal(r.json.removed, 'astra');
    assert.deepEqual(r.json.modes.map((m) => m.name), ['alpha', 'beta']);
    assert.deepEqual(disk().modes.map((m) => m.name), ['alpha', 'beta']);
    assert.equal(disk().defaultMode, 'beta');
    assert.equal(noSecrets(r.text), true);

    r = await dashJson('/api/providers/beta', 'DELETE');
    assert.equal(r.res.status, 200, r.text);
    assert.equal(r.json.removed, 'beta');
    assert.equal(r.json.mode, 'alpha');
    assert.deepEqual(r.json.modes.map((m) => [m.name, m.active]), [['alpha', true]]);
    assert.equal(disk().defaultMode, 'alpha');

    r = await dashJson('/api/providers/alpha', 'DELETE');
    assert.equal(r.res.status, 400);
    assert.match(r.json.error, /last remaining provider/i);
    assert.deepEqual(disk().modes.map((m) => m.name), ['alpha']);

    r = await dashJson('/api/providers', 'POST', { name: 'x' }, 'text/plain');
    assert.equal(r.res.status, 415);

    // DNS-rebinding guard: non-loopback Host headers are refused by both servers.
    const rawStatus = (port, urlPath, hostHeader) => new Promise((resolve, reject) => {
      const rq = http.request({ host: '127.0.0.1', port, path: urlPath, method: 'GET', headers: { Host: hostHeader } }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      });
      rq.on('error', reject);
      rq.end();
    });
    assert.equal(await rawStatus(proxyPort, '/__chatflowai/providers', 'rebind.example'), 403);
    assert.equal(await rawStatus(dashPort, '/api/data', 'rebind.example'), 403);
    assert.equal(await rawStatus(dashPort, '/api/providers', `127.0.0.1:${dashPort}`), 200);
  } finally {
    try { p.kill(); } catch {}
    try { dchild.kill(); } catch {}
    try { a.srv.close(); a.srv.closeAllConnections?.(); } catch {}
    try { b.srv.close(); b.srv.closeAllConnections?.(); } catch {}
    try { c.srv.close(); c.srv.closeAllConnections?.(); } catch {}
    await sleep(80);
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('provider disable/enable: disabled provider is used nowhere until re-enabled, disable-active promotes a fallback, all-disabled returns 503', async () => {
  const a = await startAuxMock((req, res) => writeFullOk(res, 'ok-alpha'));
  const b = await startAuxMock((req, res) => writeFullOk(res, 'ok-beta'));
  const proxyPort = 18820;
  const dashPort = 18821;
  const proxy = `http://127.0.0.1:${proxyPort}`;
  const dash = `http://127.0.0.1:${dashPort}`;
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'abdo-proxy-dis-'));
  const configPath = path.join(tempRoot, 'config.json');
  const log = path.join(tempRoot, 'proxy.log');
  const TOK_ALPHA = 'tok-alpha-dis-4401';
  const TOK_BETA = 'tok-beta-dis-4402';
  fs.writeFileSync(configPath, JSON.stringify({
    host: '127.0.0.1',
    port: proxyPort,
    defaultMode: 'alpha',
    modes: [
      { name: 'alpha', baseUrl: `http://127.0.0.1:${a.port}/v1`, bearerToken: TOK_ALPHA },
      { name: 'beta', baseUrl: `http://127.0.0.1:${b.port}/v1`, bearerToken: TOK_BETA },
    ],
  }, null, 2));
  const serverFile = fs.existsSync(path.join(__dirname, '..', 'src', 'server.mjs'))
    ? path.join(__dirname, '..', 'src', 'server.mjs')
    : path.join(__dirname, 'server.mjs');
  const dashFile = fs.existsSync(path.join(__dirname, '..', 'src', 'dashboard.mjs'))
    ? path.join(__dirname, '..', 'src', 'dashboard.mjs')
    : path.join(__dirname, 'dashboard.mjs');
  const p = spawn(process.execPath, [serverFile], {
    env: { ...process.env, ABDO_PROXY_CONFIG: configPath, CHATFLOWAI_PROXY_PORT: String(proxyPort), CHATFLOWAI_PROXY_LOG: log, CHATFLOWAI_HEARTBEAT_MS: '120' },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const dchild = spawn(process.execPath, [dashFile], {
    env: { ...process.env, CHATFLOWAI_DASHBOARD_PORT: String(dashPort), CHATFLOWAI_PROXY_URL: proxy, CHATFLOWAI_PROXY_LOG: log },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let proxyErr = '';
  p.stderr.on('data', (d) => (proxyErr += d));
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const waitOk = async (url, label) => {
    const started = Date.now();
    for (;;) {
      try { if ((await fetch(url)).ok) return; } catch {}
      if (Date.now() - started > 8000) throw new Error(`${label} did not start: ${proxyErr}`);
      await sleep(80);
    }
  };
  const dashJson = async (urlPath, method = 'GET', body) => {
    const opts = { method, headers: { Accept: 'application/json' } };
    if (body !== undefined) { opts.headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(body); }
    const res = await fetch(`${dash}${urlPath}`, opts);
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { res, text, json };
  };
  const proxyPost = async (urlPath, model = 'gpt-6.3-astra') => {
    const res = await fetch(`${proxy}${urlPath}`, {
      method: 'POST',
      headers: { Authorization: 'Bearer client-placeholder', 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, input: 'ping', stream: true }),
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { res, text, json };
  };
  const disk = () => JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const noSecrets = (text) => !text.includes(TOK_ALPHA) && !text.includes(TOK_BETA);

  try {
    await waitOk(`${proxy}/__chatflowai/health`, 'proxy');
    await waitOk(`${dash}/__dashboard/health`, 'dashboard');

    // Baseline: both providers enabled, alpha active, both legs reachable.
    let r = await proxyPost('/m/beta/v1/responses');
    assert.equal(r.res.status, 200);
    assert.ok(r.text.includes('ok-beta'));
    const betaHits = () => b.records.length;

    // Disable beta through the provider API (bare payload: keeps key + settings).
    r = await dashJson('/api/providers', 'POST', { name: 'beta', enabled: false });
    assert.equal(r.res.status, 200, r.text);
    assert.equal(r.json.ok, true);
    const betaInfo = r.json.modes.find((m) => m.name === 'beta');
    assert.equal(betaInfo.enabled, false, 'disabled provider must report enabled:false');
    assert.equal(r.json.modes.find((m) => m.name === 'alpha').enabled, true);
    assert.equal(noSecrets(r.text), true, 'provider toggle response must never expose API keys');
    // Persisted to disk: enabled:false only on the disabled entry.
    assert.equal(disk().modes.find((m) => m.name === 'beta').enabled, false);
    assert.equal(Object.prototype.hasOwnProperty.call(disk().modes.find((m) => m.name === 'alpha'), 'enabled'), false);

    // Disabled provider is used nowhere: explicit /m/beta leg -> 403, no upstream hit.
    const before = betaHits();
    r = await proxyPost('/m/beta/v1/responses');
    assert.equal(r.res.status, 403);
    assert.equal(r.json.error.type, 'provider_disabled');
    assert.deepEqual(r.json.error.available, ['alpha']);
    assert.equal(betaHits(), before, 'disabled provider must receive no upstream traffic');

    // Default /v1 traffic still flows through the enabled provider.
    r = await proxyPost('/v1/responses');
    assert.equal(r.res.status, 200);
    assert.ok(r.text.includes('ok-alpha'));

    // Mode switch onto a disabled provider is refused.
    r = await fetch(`${proxy}/__chatflowai/mode`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'beta' }),
    });
    assert.equal(r.status, 400);
    const switchBody = await r.json();
    assert.match(switchBody.error, /disabled/i);

    // Re-enable: the leg serves traffic again immediately and disk flag is dropped.
    r = await dashJson('/api/providers', 'POST', { name: 'beta', enabled: true });
    assert.equal(r.res.status, 200, r.text);
    assert.equal(r.json.modes.find((m) => m.name === 'beta').enabled, true);
    assert.equal(Object.prototype.hasOwnProperty.call(disk().modes.find((m) => m.name === 'beta'), 'enabled'), false);
    r = await proxyPost('/m/beta/v1/responses');
    assert.equal(r.res.status, 200);
    assert.ok(r.text.includes('ok-beta'));

    // Disabling the ACTIVE provider promotes the next enabled provider.
    const alphaBefore = a.records.length;
    r = await dashJson('/api/providers', 'POST', { name: 'alpha', enabled: false });
    assert.equal(r.res.status, 200, r.text);
    assert.equal(r.json.mode, 'beta', 'disabling the active provider must promote the next enabled one');
    assert.equal(disk().defaultMode, 'beta');
    r = await proxyPost('/v1/responses');
    assert.equal(r.res.status, 200);
    assert.ok(r.text.includes('ok-beta'));
    assert.equal(a.records.length, alphaBefore, 'disabled active provider must receive no new /v1 traffic');
    r = await proxyPost('/m/alpha/v1/responses');
    assert.equal(r.res.status, 403);
    assert.equal(r.json.error.type, 'provider_disabled');

    // setActive on a disabled provider is rejected outright.
    r = await dashJson('/api/providers', 'POST', { name: 'alpha', enabled: false, setActive: true });
    assert.equal(r.res.status, 400);
    assert.match(r.json.error, /disabled/i);

    // Disabling the last remaining provider: /v1 answers 503 until re-enabled.
    r = await dashJson('/api/providers', 'POST', { name: 'beta', enabled: false });
    assert.equal(r.res.status, 200, r.text);
    r = await proxyPost('/v1/responses');
    assert.equal(r.res.status, 503);
    assert.equal(r.json.error.type, 'all_providers_disabled');
    assert.deepEqual(r.json.error.providers.map((p) => [p.name, p.enabled]), [['alpha', false], ['beta', false]]);
    // Admin surface stays alive so the operator can recover.
    r = await dashJson('/api/providers');
    assert.equal(r.res.status, 200);
    assert.equal(noSecrets(r.text), true);
    // Recover.
    r = await dashJson('/api/providers', 'POST', { name: 'beta', enabled: true });
    assert.equal(r.res.status, 200, r.text);
    r = await proxyPost('/v1/responses');
    assert.equal(r.res.status, 200);
    assert.ok(r.text.includes('ok-beta'));
  } finally {
    try { p.kill(); } catch {}
    try { dchild.kill(); } catch {}
    try { a.srv.close(); a.srv.closeAllConnections?.(); } catch {}
    try { b.srv.close(); b.srv.closeAllConnections?.(); } catch {}
    await sleep(80);
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('multi-key pools: round-robin rotates keys per request and per retry, fill-first pins, dead keys self-bypass, dashboard manages keys by index with masked previews', async () => {
  const a = await startAuxMock((req, res, rec) => {
    // Key DEAD is permanently bad: retryable 503, so a request that starts on
    // it must rotate to the next key on its retry (retry logic untouched).
    if (rec.auth === `Bearer ${DEAD}`) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'service_unavailable', message: 'busy', type: 'server_error' } }));
      return;
    }
    writeFullOk(res, 'ok-multi');
  });
  const proxyPort = 18830;
  const proxy = `http://127.0.0.1:${proxyPort}`;
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'abdo-proxy-keys-'));
  const configPath = path.join(tempRoot, 'config.json');
  const log = path.join(tempRoot, 'proxy.log');
  const K1 = 'mk-k1-aaa-0001', K2 = 'mk-k2-bbb-0002', K3 = 'mk-k3-ccc-0003';
  const F1 = 'mk-f1-ddd-0004', F2 = 'mk-f2-eee-0005';
  const DEAD = 'mk-k4-fff-0006', K5 = 'mk-k5-ggg-0007', K6 = 'mk-k6-hhh-0008';
  const LEG = 'mk-leg-iii-0009';
  const M1 = 'mk-m1-jjj-0010', M2 = 'mk-m2-kkk-0011', M3 = 'mk-m3-lll-0012', M4 = 'mk-m4-mmm-0013';
  const S1 = 'mk-s1-nnn-0014';
  const SECRETS = [K1, K2, K3, F1, F2, DEAD, K5, K6, LEG, M1, M2, M3, M4, S1];
  const noSecrets = (text) => !SECRETS.some((s) => text.includes(s));
  fs.writeFileSync(configPath, JSON.stringify({
    host: '127.0.0.1',
    port: proxyPort,
    defaultMode: 'legacy',
    modes: [
      { name: 'pool', baseUrl: `http://127.0.0.1:${a.port}/v1`, bearerTokens: [K1, K2, K3] },
      { name: 'fill', baseUrl: `http://127.0.0.1:${a.port}/v1`, bearerTokens: [F1, F2], keyStrategy: 'fill-first' },
      { name: 'pool2', baseUrl: `http://127.0.0.1:${a.port}/v1`, bearerTokens: [DEAD, K5, K6] },
      { name: 'legacy', baseUrl: `http://127.0.0.1:${a.port}/v1`, bearerToken: LEG },
    ],
  }, null, 2));
  const serverFile = fs.existsSync(path.join(__dirname, '..', 'src', 'server.mjs'))
    ? path.join(__dirname, '..', 'src', 'server.mjs')
    : path.join(__dirname, 'server.mjs');
  const p = spawn(process.execPath, [serverFile], {
    env: { ...process.env, ABDO_PROXY_CONFIG: configPath, CHATFLOWAI_PROXY_PORT: String(proxyPort), CHATFLOWAI_PROXY_LOG: log,
      CHATFLOWAI_HEARTBEAT_MS: '120', CHATFLOWAI_MAX_RETRIES: '2', CHATFLOWAI_RETRY_BUDGET_MS: '0',
      CHATFLOWAI_BACKOFF_INITIAL_MS: '80', CHATFLOWAI_BACKOFF_MAX_MS: '200' },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let proxyErr = '';
  p.stderr.on('data', (d) => (proxyErr += d));
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const waitOk = async (url, label) => {
    const started = Date.now();
    for (;;) {
      try { if ((await fetch(url)).ok) return; } catch {}
      if (Date.now() - started > 8000) throw new Error(`${label} did not start: ${proxyErr}`);
      await sleep(80);
    }
  };
  const legPost = async (urlPath) => {
    const res = await fetch(`${proxy}${urlPath}`, {
      method: 'POST',
      headers: { Authorization: 'Bearer client-placeholder', 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-6.3-astra', input: 'ping', stream: true }),
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { res, text, json };
  };
  const apiJson = async (urlPath, method = 'GET', body) => {
    const opts = { method, headers: { Accept: 'application/json' } };
    if (body !== undefined) { opts.headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(body); }
    const res = await fetch(`${proxy}${urlPath}`, opts);
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { res, text, json };
  };
  const disk = () => JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const requestLogs = () => fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((e) => e.event === 'request');
  const auths = () => a.records.map((r) => r.auth);

  try {
    await waitOk(`${proxy}/__chatflowai/health`, 'proxy');

    // Health/API surfaces report the pool without ever exposing raw keys.
    let r = await apiJson('/__chatflowai/providers');
    assert.equal(r.res.status, 200);
    const info = (name) => r.json.modes.find((m) => m.name === name);
    assert.equal(info('pool').keyCount, 3);
    assert.deepEqual(info('pool').keyMasks, ['····0001', '····0002', '····0003']);
    assert.equal(info('pool').keyStrategy, 'round-robin');
    assert.equal(info('pool').hasToken, true);
    assert.equal(info('fill').keyStrategy, 'fill-first');
    assert.equal(info('legacy').keyCount, 1);
    assert.equal(info('legacy').keyStrategy, null);
    assert.equal(noSecrets(r.text), true, 'providers response must never expose raw keys');

    // round-robin (default): each new request starts on the next key.
    for (let i = 0; i < 4; i++) {
      r = await legPost('/m/pool/v1/responses');
      assert.equal(r.res.status, 200);
    }
    assert.deepEqual(auths(), [`Bearer ${K1}`, `Bearer ${K2}`, `Bearer ${K3}`, `Bearer ${K1}`]);

    // fill-first: every request starts on key 0.
    a.records.length = 0;
    for (let i = 0; i < 3; i++) {
      r = await legPost('/m/fill/v1/responses');
      assert.equal(r.res.status, 200);
    }
    assert.deepEqual(auths(), [`Bearer ${F1}`, `Bearer ${F1}`, `Bearer ${F1}`]);

    // Retries rotate within one request: start key DEAD fails (retryable 503),
    // the retry is served by the next key in the pool; request log records it.
    a.records.length = 0;
    const beforeLogs = requestLogs().length;
    r = await legPost('/m/pool2/v1/responses');
    assert.equal(r.res.status, 200);
    assert.deepEqual(auths(), [`Bearer ${DEAD}`, `Bearer ${K5}`]);
    const newLogs = requestLogs().slice(beforeLogs);
    assert.equal(newLogs.length, 1);
    assert.equal(newLogs[0].keyIndex, 1, 'request summary must record the key index of the successful attempt');

    // Dead key self-bypass: the next request starts past the dead key and
    // succeeds on the first attempt (no retry-logic change needed).
    a.records.length = 0;
    r = await legPost('/m/pool2/v1/responses');
    assert.equal(r.res.status, 200);
    assert.deepEqual(auths(), [`Bearer ${K5}`]);

    // Legacy single-key mode via /v1 default routing is unaffected.
    a.records.length = 0;
    r = await legPost('/v1/responses');
    assert.equal(r.res.status, 200);
    assert.deepEqual(auths(), [`Bearer ${LEG}`]);

    // API: create a multi-key provider with a sticky strategy; persisted whole.
    r = await apiJson('/__chatflowai/providers', 'POST', { name: 'multi', baseUrl: `http://127.0.0.1:${a.port}/v1`, bearerTokens: [M1, M2, M3], keyStrategy: 'round-robin-sticky', stickyRoundRobinLimit: 2 });
    assert.equal(r.res.status, 200, r.text);
    assert.equal(r.json.created, true);
    assert.equal(r.json.provider.keyCount, 3);
    assert.equal(r.json.provider.keyStrategy, 'round-robin-sticky');
    assert.equal(noSecrets(r.text), true);
    const multiDisk = () => disk().modes.find((m) => m.name === 'multi');
    assert.deepEqual(multiDisk().bearerTokens, [M1, M2, M3]);
    assert.equal(multiDisk().keyStrategy, 'round-robin-sticky');
    assert.equal(multiDisk().stickyRoundRobinLimit, 2);
    assert.equal(Object.prototype.hasOwnProperty.call(multiDisk(), 'bearerToken'), false, 'multi-key pools persist as bearerTokens only');

    // sticky: requests 1-2 on key 0, request 3 advances to key 1.
    a.records.length = 0;
    for (let i = 0; i < 3; i++) {
      r = await legPost('/m/multi/v1/responses');
      assert.equal(r.res.status, 200);
    }
    assert.deepEqual(auths(), [`Bearer ${M1}`, `Bearer ${M1}`, `Bearer ${M2}`]);

    // Editing by index: drop key 0, add a new key (dashboard only has masks).
    r = await apiJson('/__chatflowai/providers', 'POST', { name: 'multi', removeKeyIndexes: [0], addKeys: [M4] });
    assert.equal(r.res.status, 200, r.text);
    assert.equal(r.json.provider.keyCount, 3);
    assert.deepEqual(multiDisk().bearerTokens, [M2, M3, M4]);
    assert.equal(noSecrets(r.text), true);

    // Removing down to one key collapses back to the legacy single-key shape.
    r = await apiJson('/__chatflowai/providers', 'POST', { name: 'multi', removeKeyIndexes: [1, 2] });
    assert.equal(r.res.status, 200, r.text);
    assert.equal(r.json.provider.keyCount, 1);
    assert.equal(multiDisk().bearerToken, M2);
    assert.equal(Object.prototype.hasOwnProperty.call(multiDisk(), 'bearerTokens'), false, 'single-key pools persist as bearerToken only');

    // Invalid strategy is rejected; a legacy single-key create still works.
    r = await apiJson('/__chatflowai/providers', 'POST', { name: 'bogus-strat', baseUrl: `http://127.0.0.1:${a.port}/v1`, bearerTokens: [M1, M2], keyStrategy: 'not-a-strategy' });
    assert.equal(r.res.status, 400);
    r = await apiJson('/__chatflowai/providers', 'POST', { name: 'single', baseUrl: `http://127.0.0.1:${a.port}/v1`, bearerToken: S1 });
    assert.equal(r.res.status, 200, r.text);
    assert.equal(r.json.provider.keyCount, 1);
    assert.equal(noSecrets(r.text), true);
    const singleDisk = () => disk().modes.find((m) => m.name === 'single');
    assert.equal(singleDisk().bearerToken, S1);
    assert.equal(Object.prototype.hasOwnProperty.call(singleDisk(), 'bearerTokens'), false);
  } finally {
    try { p.kill(); } catch {}
    try { a.srv.close(); a.srv.closeAllConnections?.(); } catch {}
    await sleep(80);
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('dashboard settings API controls Windows startup, creates real shortcuts, validates input and keeps keys private', async () => {
  if (process.platform !== 'win32') return;
  const proxyPort = 18812;
  const dashPort = 18813;
  const proxy = `http://127.0.0.1:${proxyPort}`;
  const dash = `http://127.0.0.1:${dashPort}`;
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'abdo-proxy-settings-'));
  const installDir = path.join(tempRoot, 'install');
  const desktopDir = path.join(tempRoot, 'desktop');
  const programsDir = path.join(tempRoot, 'programs');
  fs.mkdirSync(installDir, { recursive: true });
  fs.mkdirSync(desktopDir, { recursive: true });
  fs.mkdirSync(programsDir, { recursive: true });
  const serverFile = fs.existsSync(path.join(__dirname, '..', 'src', 'server.mjs'))
    ? path.join(__dirname, '..', 'src', 'server.mjs')
    : path.join(__dirname, 'server.mjs');
  const dashFile = fs.existsSync(path.join(__dirname, '..', 'src', 'dashboard.mjs'))
    ? path.join(__dirname, '..', 'src', 'dashboard.mjs')
    : path.join(__dirname, 'dashboard.mjs');
  const htmlFile = fs.existsSync(path.join(__dirname, '..', 'public', 'dashboard.html'))
    ? path.join(__dirname, '..', 'public', 'dashboard.html')
    : path.join(__dirname, 'dashboard.html');
  fs.copyFileSync(serverFile, path.join(installDir, 'server.mjs'));
  for (const file of ['compaction.mjs', 'summary.mjs']) {
    fs.copyFileSync(path.join(path.dirname(serverFile), file), path.join(installDir, file));
  }
  fs.copyFileSync(dashFile, path.join(installDir, 'dashboard.mjs'));
  fs.copyFileSync(htmlFile, path.join(installDir, 'dashboard.html'));
  for (const launcher of ['start-hidden.vbs', 'start-dashboard-hidden.vbs', 'start-abdo-proxy.vbs']) {
    fs.writeFileSync(path.join(installDir, launcher), `' test launcher ${launcher}\r\n`);
  }
  const configPath = path.join(installDir, 'config.json');
  const log = path.join(installDir, 'proxy.log');
  const regKey = `HKCU\\Software\\AbdoProxySettingsTest-${process.pid}-${Date.now()}`;
  const TOK_SETTINGS = 'tok-settings-secret-0001';
  fs.writeFileSync(configPath, JSON.stringify({
    host: '127.0.0.1',
    port: proxyPort,
    blockedModels: ['gpt-6-luna'],
    defaultMode: 'main',
    modes: [{ name: 'main', baseUrl: 'http://127.0.0.1:9/v1', bearerToken: TOK_SETTINGS }],
  }, null, 2));
  const serverEnv = {
    ...process.env,
    ABDO_PROXY_CONFIG: configPath,
    ABDO_PROXY_STARTUP_REG_KEY: regKey,
    ABDO_PROXY_DESKTOP_DIR: desktopDir,
    ABDO_PROXY_STARTMENU_DIR: programsDir,
    CHATFLOWAI_PROXY_PORT: String(proxyPort),
    CHATFLOWAI_PROXY_LOG: log,
  };
  const p = spawn(process.execPath, [path.join(installDir, 'server.mjs')], { env: serverEnv, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  const dchild = spawn(process.execPath, [path.join(installDir, 'dashboard.mjs')], {
    env: { ...process.env, CHATFLOWAI_DASHBOARD_PORT: String(dashPort), CHATFLOWAI_PROXY_URL: proxy, CHATFLOWAI_PROXY_LOG: log },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let proxyErr = '';
  let dashErr = '';
  p.stderr.on('data', (d) => (proxyErr += d));
  dchild.stderr.on('data', (d) => (dashErr += d));
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const waitOk = async (url, label) => {
    const started = Date.now();
    for (;;) {
      try { if ((await fetch(url)).ok) return; } catch {}
      if (Date.now() - started > 8000) throw new Error(`${label} did not start: ${label === 'proxy' ? proxyErr : dashErr}`);
      await sleep(80);
    }
  };
  const settingsReq = async (method = 'GET', body, contentType = 'application/json') => {
    const opts = { method, headers: { Accept: 'application/json' } };
    if (body !== undefined) {
      opts.headers['Content-Type'] = contentType;
      opts.body = typeof body === 'string' ? body : JSON.stringify(body);
    }
    const res = await fetch(`${dash}/api/settings`, opts);
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { res, text, json };
  };
  const regHas = (name) => spawnSync('reg.exe', ['query', regKey, '/v', name], { encoding: 'utf8', windowsHide: true }).status === 0;
  const readLnk = (lnkPath) => {
    const script = "$ws = New-Object -ComObject WScript.Shell; $sc = $ws.CreateShortcut($env:ABDO_TEST_LNK); Write-Output ($sc.TargetPath + '|' + $sc.Arguments + '|' + $sc.WorkingDirectory)";
    const r = spawnSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
      env: { ...process.env, ABDO_TEST_LNK: lnkPath },
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.equal(r.status, 0, r.stderr);
    return String(r.stdout || '').trim().split('|');
  };

  try {
    await waitOk(`${proxy}/__chatflowai/health`, 'proxy');
    await waitOk(`${dash}/__dashboard/health`, 'dashboard');

    // Initial state: Windows supported, launchers present, startup off, no shortcuts yet.
    let r = await settingsReq();
    assert.equal(r.res.status, 200, r.text);
    assert.equal(r.json.ok, true);
    assert.equal(r.json.windows, true);
    assert.equal(r.json.startup.supported, true);
    assert.equal(r.json.startup.enabled, false);
    assert.equal(r.json.startup.launchersReady, true);
    assert.equal(r.json.shortcuts.supported, true);
    assert.equal(r.json.shortcuts.launchersReady, true);
    assert.equal(r.json.shortcuts.desktop.exists, false);
    assert.equal(r.json.shortcuts.startMenu.exists, false);
    assert.equal(r.text.includes(TOK_SETTINGS), false, 'settings GET must never expose API keys');

    // Enable automatic startup through the dashboard; both HKCU entries are created.
    r = await settingsReq('POST', { startup: true });
    assert.equal(r.res.status, 200, r.text);
    assert.equal(r.json.changed.startup, true);
    assert.equal(r.json.startup.enabled, true);
    assert.equal(regHas('AbdoProxyServer'), true);
    assert.equal(regHas('AbdoProxyDashboard'), true);
    const q = spawnSync('reg.exe', ['query', regKey, '/v', 'AbdoProxyServer'], { encoding: 'utf8', windowsHide: true });
    assert.match(q.stdout, /start-hidden\.vbs/i);

    // Direct proxy GET mirrors the state.
    const direct = await (await fetch(`${proxy}/__chatflowai/settings`)).json();
    assert.equal(direct.startup.enabled, true);

    // Disable startup: both entries are removed again.
    r = await settingsReq('POST', { startup: false });
    assert.equal(r.res.status, 200, r.text);
    assert.equal(r.json.startup.enabled, false);
    assert.equal(regHas('AbdoProxyServer'), false);
    assert.equal(regHas('AbdoProxyDashboard'), false);

    // Create shortcuts + enable startup in one call; real .lnk files target the launcher.
    r = await settingsReq('POST', { startup: true, createShortcuts: true });
    assert.equal(r.res.status, 200, r.text);
    assert.equal(r.json.startup.enabled, true);
    assert.equal(r.json.shortcuts.desktop.exists, true);
    assert.equal(r.json.shortcuts.startMenu.exists, true);
    const desktopLnk = path.join(desktopDir, 'Abdo Proxy.lnk');
    const startMenuLnk = path.join(programsDir, 'Abdo Proxy.lnk');
    assert.ok(fs.statSync(desktopLnk).size > 0);
    assert.ok(fs.statSync(startMenuLnk).size > 0);
    for (const lnk of [desktopLnk, startMenuLnk]) {
      const [target, args, workDir] = readLnk(lnk);
      assert.match(target, /wscript\.exe$/i);
      assert.match(args, /start-abdo-proxy\.vbs/i);
      assert.equal(path.resolve(workDir), path.resolve(installDir));
    }

    // Validation: nothing to update, wrong types, non-JSON content type.
    r = await settingsReq('POST', {});
    assert.equal(r.res.status, 400);
    assert.match(r.json.error, /nothing to update/i);
    r = await settingsReq('POST', { startup: 'yes' });
    assert.equal(r.res.status, 400);
    assert.match(r.json.error, /startup must be true or false/i);
    r = await settingsReq('POST', { createShortcuts: 'yes' });
    assert.equal(r.res.status, 400);
    r = await settingsReq('POST', { startup: false }, 'text/plain');
    assert.equal(r.res.status, 415);
    r = await settingsReq('POST', '{bad json');
    assert.equal(r.res.status, 400);
    r = await settingsReq('DELETE');
    assert.equal(r.res.status, 405);

    // No API key leakage in settings responses, proxy log, or dashboard data.
    await sleep(60);
    const logText = fs.readFileSync(log, 'utf8');
    assert.equal(logText.includes(TOK_SETTINGS), false, 'proxy log must never contain provider keys');
    assert.ok(logText.includes('"event":"settings_updated"'));
    const dataText = await (await fetch(`${dash}/api/data`)).text();
    assert.equal(dataText.includes(TOK_SETTINGS), false, 'dashboard data must never expose API keys');
    assert.equal(r.text.includes(TOK_SETTINGS), false);
  } finally {
    try { p.kill(); } catch {}
    try { dchild.kill(); } catch {}
    await sleep(100);
    try { spawnSync('reg.exe', ['delete', regKey, '/f'], { encoding: 'utf8', windowsHide: true }); } catch {}
    try { fs.rmSync(tempRoot, { recursive: true, force: true }); } catch {}
  }
});

test('compaction proactively reduces history and recovers buffered and SSE turn limits', async () => {
  const upstream = await startAuxMock((req, res, rec) => {
    const scenario = req.headers['x-compaction-scenario'] || 'proactive';
    const seen = upstream.records.filter((item) => item.compactionScenario === scenario).length;
    if (scenario === 'repeat-limit' || (seen === 1 && ['buffered-turn-limit', 'stream-http-limit', 'ambiguous-recovery',
      'buffered-budget', 'already-compacted-budget'].includes(scenario))) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'session_turn_limit_exceeded', message: 'session turn limit exceeded', type: 'invalid_request_error' } }));
      return;
    }
    if (scenario === 'sse-budget') {
      setTimeout(() => {
        sseHeaders(res);
        ev(res, 'response.failed', { response: { error: { code: 'session_turn_limit_exceeded' } } });
        res.end();
      }, 300);
      return;
    }
    if (scenario === 'sse-turn-limit' && seen === 1) {
      sseHeaders(res);
      writePrelude(res);
      ev(res, 'error', { code: 'session_turn_limit_exceeded', message: 'session turn limit exceeded' });
      res.end();
      return;
    }
    if (rec.stream) writeFullOk(res, scenario);
    else nonstreamJson(res);
  });
  const port = 18814;
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'abdo-proxy-compaction-'));
  const log = path.join(tempRoot, 'proxy.log');
  const config = path.join(tempRoot, 'config.json');
  fs.writeFileSync(config, JSON.stringify({
    host: '127.0.0.1', port, logFile: log, earlyHeadersGraceMs: 75,
    compaction: {
      enabled: true, maxInputItems: 6, minInputItems: 2, llmSummary: false,
      summaryMaxOutputTokens: 32, summaryTimeoutMs: 1000, maxBodyBytes: 1500000,
      preserveFirstUserTurn: true, preserveAllUserTurns: true,
    },
    modes: [{ name: 'compact', baseUrl: `http://127.0.0.1:${upstream.port}/v1`, bearerToken: 'mock-compaction-token' }],
    defaultMode: 'compact',
  }, null, 2));
  const serverFile = path.join(__dirname, '..', 'src', 'server.mjs');
  const p = spawn(process.execPath, [serverFile], {
    env: { ...process.env, ABDO_PROXY_CONFIG: config, CHATFLOWAI_PROXY_PORT: String(port), CHATFLOWAI_PROXY_LOG: log },
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  const waitProxy = async () => {
    const started = Date.now();
    for (;;) {
      try { if ((await fetch(`http://127.0.0.1:${port}/__chatflowai/health`)).ok) return; } catch {}
      if (Date.now() - started > 8000) throw new Error('compaction proxy did not start');
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  };
  const history = (count = 8) => Array.from({ length: count }, (_, i) => ({
    type: 'message', role: 'user', content: [{ type: 'input_text', text: `history-${i}` }],
  }));
  const requestBody = (stream, input = history()) => ({ model: 'gpt-6.3-astra', input,
    instructions: 'Retain this exact instruction.', stream, store: false, tools: [], metadata: { fixture: 'keep' } });
  const base = `http://127.0.0.1:${port}`;
  const postRaw = (scenario, body, route = '/v1/responses') => fetch(`${base}${route}`, {
    method: 'POST',
    headers: { Authorization: 'Bearer local', 'Content-Type': 'application/json', 'x-compaction-scenario': scenario },
    body, signal: AbortSignal.timeout(8000),
  });
  const postCompaction = (scenario, stream, input) => postRaw(scenario, JSON.stringify(requestBody(stream, input)));
  const recordsFor = scenario => upstream.records.filter(rec => rec.compactionScenario === scenario);
  const update = async compaction => {
    const response = await fetch(`${base}/__chatflowai/settings`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ compaction }),
    });
    await response.json();
    return response.status;
  };
  const effective = async () => (await (await fetch(`${base}/__chatflowai/health`)).json()).compaction;
  const saved = () => JSON.parse(fs.readFileSync(config, 'utf8')).compaction;
  try {
    await waitProxy();
    const proactive = await postCompaction('proactive', false);
    assert.equal(proactive.status, 200);
    assert.equal(upstream.records[0].compactionScenario, 'proactive');
    assert.ok(upstream.records[0].bodyItems < 8, 'proactive compaction must reduce the input history');

    const recoveryHistory = history(6); // No proactive cut; the mock triggers reactive compaction.
    const buffered = await postCompaction('buffered-turn-limit', false, recoveryHistory);
    assert.equal(buffered.status, 200);
    assert.equal((await buffered.json()).status, 'completed');
    const bufferedHits = upstream.records.filter((item) => item.compactionScenario === 'buffered-turn-limit');
    assert.equal(bufferedHits.length, 2);
    assert.equal(bufferedHits[0].bodyItems, recoveryHistory.length);
    assert.ok(bufferedHits[1].bodyItems < recoveryHistory.length, 'buffered recovery must retry with compacted history');

    const streamed = await postCompaction('sse-turn-limit', true, recoveryHistory);
    assert.equal(streamed.status, 200);
    assert.match(await streamed.text(), /response\.completed/);
    const streamHits = upstream.records.filter((item) => item.compactionScenario === 'sse-turn-limit');
    assert.equal(streamHits.length, 2);
    assert.equal(streamHits[0].bodyItems, recoveryHistory.length);
    assert.ok(streamHits[1].bodyItems < recoveryHistory.length, 'SSE recovery must retry with compacted history');

    for (const rec of upstream.records) {
      const { input, ...actual } = rec.body;
      const { input: original, ...expected } = requestBody(rec.compactionScenario === 'sse-turn-limit',
        rec.compactionScenario.endsWith('turn-limit') ? recoveryHistory : history());
      assert.deepEqual(actual, expected, 'every non-history field must survive on the wire');
      assert.equal(Number(rec.contentLength), Buffer.byteLength(rec.rawBody));
      assert.deepEqual(input[0], original[0]);
      assert.deepEqual(input.at(-1), original.at(-1));
    }

    const protectedItems = [{ role: 'developer', content: 'initial' }, history()[0],
      { role: 'developer', content: 'later' }, history().at(-1)];
    const rejected = await postCompaction('proactive-budget', false, [...protectedItems,
      ...history(), ...['third', 'fourth', 'fifth'].map(content => ({ role: 'developer', content }))]);
    assert.equal(rejected.status, 413);
    assert.equal((await rejected.json()).error.code, 'relay_context_too_large');
    assert.equal(upstream.records.filter(item => item.compactionScenario === 'proactive-budget').length, 0);

    const bufferedRejected = await postCompaction('buffered-budget', false, protectedItems);
    assert.equal(bufferedRejected.status, 413);
    assert.equal((await bufferedRejected.json()).error.code, 'relay_context_too_large');
    assert.equal(upstream.records.filter(item => item.compactionScenario === 'buffered-budget').length, 1);

    const streamingHttp = await postCompaction('stream-http-limit', true, recoveryHistory);
    assert.equal(streamingHttp.status, 200);
    assert.match(await streamingHttp.text(), /response\.completed/);
    const repeated = await postCompaction('repeat-limit', false, recoveryHistory);
    assert.equal(repeated.status, 400);
    assert.equal((await repeated.json()).error.code, 'session_turn_limit_exceeded');
    for (const scenario of ['stream-http-limit', 'repeat-limit']) {
      const hits = recordsFor(scenario);
      assert.equal(hits.length, 2);
      assert.equal(hits[0].bodyItems, recoveryHistory.length);
      assert.ok(hits[1].bodyItems < recoveryHistory.length);
      assert.equal(Number(hits[1].contentLength), Buffer.byteLength(hits[1].rawBody));
      assert.deepEqual({ ...hits[1].body, input: recoveryHistory }, hits[0].body);
    }

    const chatBatch = [{ role: 'assistant', tool_calls: ['A', 'B'].map(id => ({
      id, type: 'function', function: { name: 'lookup', arguments: '{}' },
    })) }, ...['B', 'A'].map(tool_call_id => ({ role: 'tool', tool_call_id, content: `result-${tool_call_id}` }))];
    const chat = { model: 'fixture', messages: [{ role: 'user', content: 'Keep 🌲' },
      ...history().map((_, i) => ({ role: 'assistant', content: `note-${i}` })), ...chatBatch,
      { role: 'user', content: 'Continue' }], stream: false, store: false, tools: [], metadata: { input: [1, 2] } };
    const chatRaw = JSON.stringify(chat, null, 2).replace('"messages":', '"mess\\u0061ges":');
    const chatResponse = await postRaw('chat', chatRaw, '/v1/chat/completions?test=1');
    assert.equal(chatResponse.status, 200);
    await chatResponse.json();
    const [chatHit] = recordsFor('chat');
    assert.equal(chatHit.path, '/v1/chat/completions?test=1');
    assert.equal(chatHit.bodyItems, 6);
    assert.deepEqual(chatHit.body.messages.slice(2, -1), chatBatch);
    assert.equal(chatHit.body.messages[1].role, 'assistant');
    assert.equal('type' in chatHit.body.messages[1], false);
    assert.equal(Number(chatHit.contentLength), Buffer.byteLength(chatHit.rawBody));
    assert.ok(chatHit.rawBody.startsWith(chatRaw.slice(0, chatRaw.indexOf('[') + 1)));
    assert.ok(chatHit.rawBody.endsWith(chatRaw.slice(chatRaw.indexOf('],\n  "stream"'))));
    const linked = JSON.stringify({ ...requestBody(false), previous_response_id: 'resp_kept' }, null, 2);
    const linkedResponse = await postRaw('linked', linked);
    assert.equal(linkedResponse.status, 200);
    await linkedResponse.json();
    assert.equal(recordsFor('linked')[0].rawBody, linked);

    assert.equal(await update({ maxInputItems: 4 }), 200);
    const alreadyCompacted = await postCompaction('already-compacted-budget', false);
    assert.equal(alreadyCompacted.status, 413);
    assert.equal((await alreadyCompacted.json()).error.code, 'relay_context_too_large');
    const compactedHits = upstream.records.filter(item => item.compactionScenario === 'already-compacted-budget');
    assert.equal(compactedHits.length, 1);
    assert.equal(compactedHits[0].bodyItems, 4);
    assert.ok(compactedHits[0].body.input.some(item => item.content?.startsWith?.('[Earlier conversation history')));

    const streamedRejected = await postCompaction('sse-budget', true, protectedItems);
    assert.equal(streamedRejected.status, 200, 'early SSE headers already committed');
    const failure = await streamedRejected.text();
    assert.match(failure, /event: error\ndata: .*relay_context_too_large/);
    assert.equal(failure.match(/^event: error$/gm)?.length, 1);
    assert.doesNotMatch(failure, /response\.failed|response\.completed/);
    assert.equal(upstream.records.filter(item => item.compactionScenario === 'sse-budget').length, 1);

    const settings = await (await fetch(`http://127.0.0.1:${port}/__chatflowai/settings`)).json();
    assert.equal(settings.compaction.enabled, true);
    assert.equal(settings.compaction.llmSummary, false);

    assert.equal(await update({ maxInputItems: 10 }), 200);
    const parallel = [
      { type: 'function_call', call_id: 'call_a', name: 'lookup', arguments: '{}' },
      { type: 'function_call', call_id: 'call_b', name: 'lookup', arguments: '{}' },
      { type: 'function_call_output', call_id: 'call_b', output: 'B' },
      { type: 'function_call_output', call_id: 'call_a', output: 'A' },
    ];
    const progress = label => history(20).map((_, i) => ({ role: 'assistant', content: `${label} ${i}` }));
    const combinedHistory = [...protectedItems.slice(0, 2), ...progress('before correction'),
      protectedItems[2], ...progress('after correction'), ...parallel, protectedItems[3]];
    const combined = await postCompaction('combined', true, combinedHistory);
    assert.equal(combined.status, 200);
    assert.match(await combined.text(), /response\.completed/);
    const [combinedHit] = upstream.records.filter(item => item.compactionScenario === 'combined');
    const { input: actualInput, ...otherFields } = combinedHit.body;
    assert.deepEqual({ input: combinedHistory, ...otherFields }, requestBody(true, combinedHistory));
    assert.deepEqual(actualInput.filter(item => item.role !== 'assistant'), [...protectedItems.slice(0, 3), ...parallel, protectedItems[3]]);
    const correction = actualInput.findIndex(item => item.role === 'developer' && item.content === 'later');
    assert.match(actualInput[correction - 1].content, /before correction 19/);
    assert.doesNotMatch(actualInput[correction - 1].content, /after correction/);
    assert.match(actualInput[correction + 1].content, /after correction 0/);
    assert.doesNotMatch(actualInput[correction + 1].content, /before correction/);
    assert.equal(Number(combinedHit.contentLength), Buffer.byteLength(combinedHit.rawBody));
    assert.ok(actualInput.length <= 10);

    const originalSettings = await effective();
    for (const invalid of [{ enabled: 'false' }, { maxInputItems: 0 }, { minInputItems: 11 }, { maxBodyBytes: 1.5 }]) {
      assert.equal(await update(invalid), 400);
    }
    // A directory in place of the private staging file forces a write failure on all platforms.
    const occupied = path.join(tempRoot, `.config.json.${p.pid}.tmp`);
    fs.mkdirSync(occupied);
    try {
      assert.equal(await update({ enabled: false }), 500);
      assert.deepEqual(saved(), originalSettings);
      assert.deepEqual(await effective(), originalSettings, 'failed save must not change active compaction');
    } finally { fs.rmdirSync(occupied); }

    const large = requestBody(false, history(15));
    const ambiguous = { ...large, messages: chat.messages };
    const shortAmbiguous = { ...requestBody(false, history(2)), messages: chat.messages.slice(0, 2) };
    for (const [scenario, raw, expectedHits] of [
      ['duplicate', JSON.stringify(large).replace('"input":', '"in\\u0070ut":[],"input":'), 0],
      ['ambiguous', JSON.stringify(ambiguous), 0],
      ['ambiguous-chat-long', JSON.stringify({ ...ambiguous, input: [] }), 0],
      ['ambiguous-recovery', JSON.stringify(shortAmbiguous), 1],
      ['orphan', JSON.stringify(requestBody(false, [...history(12), parallel[2]])), 0],
      ['nested-tool', JSON.stringify(requestBody(false, [...history(12),
        { role: 'assistant', content: [{ type: 'server_tool_use', id: 's' }] },
        { role: 'assistant', content: [{ type: 'web_search_tool_result', tool_use_id: 's' }] }])), 0],
    ]) {
      const response = await postRaw(scenario, raw);
      assert.equal(response.status, 413, scenario);
      assert.equal((await response.json()).error.code, 'relay_context_too_large', scenario);
      assert.equal(recordsFor(scenario).length, expectedHits, scenario);
      if (expectedHits) assert.equal(recordsFor(scenario)[0].rawBody, raw);
    }

    const disabled = { enabled: false, llmSummary: false, preserveFirstUserTurn: false, preserveAllUserTurns: false };
    assert.equal(await update(disabled), 200);
    assert.deepEqual(saved(), { ...originalSettings, ...disabled });
    assert.deepEqual(await effective(), saved());
    const raw = JSON.stringify(large, null, 2);
    const passthrough = await postRaw('disabled', raw);
    assert.equal(passthrough.status, 200);
    await passthrough.json();
    assert.equal(recordsFor('disabled')[0].rawBody, raw);
  } finally {
    try { p.kill(); } catch {}
    try { upstream.srv.close(); upstream.srv.closeAllConnections?.(); } catch {}
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 3 });
  }
});

// --- runner ----------------------------------------------------------------
let failed = 0;
try {
  const mockPort = await startMock();
  await startProxy(mockPort);
  for (const t of tests) {
    const s = performance.now();
    try {
      await t.fn();
      console.log(`PASS  ${t.name}  (${Math.round(performance.now() - s)}ms)`);
    } catch (e) {
      failed++;
      console.log(`FAIL  ${t.name}\n      ${e?.stack || e}`);
    }
  }
} finally {
  try { child?.kill(); } catch {}
  try { mock?.close(); mock?.closeAllConnections?.(); } catch {}
}
console.log(failed ? `\n${failed} test(s) failed` : '\nAll tests passed');
process.exit(failed ? 1 : 0);
