#!/usr/bin/env node
/**
 * Probe a Responses API endpoint (direct upstream or the ChatFlowAI proxy)
 * with small streaming requests and report latency / success-rate stats.
 *
 * Usage:
 *   CF_KEY=sk-... node probe.mjs --base https://api.example.com/v1 --count 10 --gap 2500 --label direct
 *   CF_KEY=sk-... node probe.mjs --base http://127.0.0.1:8787/v1     --count 10 --gap 2500 --label proxied
 *
 * Options: --model, --prompt, --max-tokens, --timeout-ms, --out <file>, --stream 0|1
 */
import fs from 'node:fs';

function arg(name, def) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] !== undefined ? process.argv[i + 1] : def;
}
const BASE = arg('base', 'https://api.example.com/v1').replace(/\/+$/, '');
const COUNT = Number(arg('count', 5));
const GAP = Number(arg('gap', 2000));
const MODEL = arg('model', 'gpt-6.3-astra');
const PROMPT = arg('prompt', 'Reply with the single word: pong');
const MAX_TOKENS = Number(arg('max-tokens', 32));
const TIMEOUT = Number(arg('timeout-ms', 300000));
const STREAM = arg('stream', '1') !== '0';
const LABEL = arg('label', 'probe');
const OUT = arg('out', '');
const KEY = process.env.CF_KEY || '';
if (!KEY) {
  console.error('CF_KEY environment variable is required');
  process.exit(2);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const round = (n) => (n == null ? null : Math.round(n));

async function one(i) {
  const t0 = performance.now();
  const rec = { i, status: null, ok: false, errorCode: '', errorMessage: '' };
  let reader = null;
  try {
    const res = await fetch(`${BASE}/responses`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${KEY}`,
        'Content-Type': 'application/json',
        Accept: STREAM ? 'text/event-stream' : 'application/json',
      },
      body: JSON.stringify({ model: MODEL, input: PROMPT, max_output_tokens: MAX_TOKENS, stream: STREAM, store: false }),
      signal: AbortSignal.timeout(TIMEOUT),
    });
    rec.status = res.status;
    rec.tHeaders = round(performance.now() - t0);
    const ct = res.headers.get('content-type') || '';
    rec.contentType = ct.split(';')[0];
    rec.proxyHeader = res.headers.get('x-chatflowai-proxy') || '';
    rec.retryAfter = res.headers.get('retry-after');

    if (!res.ok) {
      const txt = await res.text();
      rec.tDone = round(performance.now() - t0);
      try {
        const j = JSON.parse(txt);
        rec.errorCode = j?.error?.code || j?.error?.type || '';
        rec.errorMessage = (j?.error?.message || '').slice(0, 200);
      } catch {
        rec.errorMessage = txt.slice(0, 200);
      }
      return rec;
    }

    if (!STREAM || !/event-stream/i.test(ct)) {
      const txt = await res.text();
      rec.tDone = round(performance.now() - t0);
      try {
        const j = JSON.parse(txt);
        rec.text = (j.output || []).flatMap((o) => o.content || []).filter((c) => c.type === 'output_text').map((c) => c.text).join('') || j.output_text || '';
        rec.ok = res.ok;
      } catch {
        rec.errorMessage = 'non-JSON 2xx body';
      }
      return rec;
    }

    reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    let text = '';
    let events = 0;
    let comments = 0;
    let terminal = '';
    let firstByte = null;
    let firstDelta = null;
    let firstEventT = null;

    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (firstByte == null) {
        firstByte = performance.now() - t0;
        rec.tFirstByte = round(firstByte);
      }
      buf += dec.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).replace(/\r$/, '');
        buf = buf.slice(idx + 1);
        if (line.startsWith(':')) {
          comments++;
          continue;
        }
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (!data) continue;
        if (firstEventT == null) firstEventT = performance.now() - t0;
        events++;
        if (data === '[DONE]') {
          terminal = '[DONE]';
          continue;
        }
        try {
          const ev = JSON.parse(data);
          if (ev.type === 'response.output_text.delta') {
            if (firstDelta == null) firstDelta = performance.now() - t0;
            text += ev.delta || '';
          } else if (ev.type === 'response.completed' || ev.type === 'response.incomplete' || ev.type === 'response.failed' || ev.type === 'error') {
            terminal = ev.type;
            if (ev.type === 'error' || ev.type === 'response.failed') {
              const err = ev.error || ev.response?.error || {};
              rec.errorCode = String(err.code || err.type || ev.type);
              rec.errorMessage = String(err.message || '').slice(0, 200);
            }
          }
        } catch {}
      }
    }
    rec.tDone = round(performance.now() - t0);
    if (firstEventT != null) rec.tFirstEvent = round(firstEventT);
    if (firstDelta != null) rec.tFirstDelta = round(firstDelta);
    rec.events = events;
    rec.sseComments = comments;
    rec.terminal = terminal;
    rec.text = text;
    rec.ok = (terminal === 'response.completed' || terminal === 'response.incomplete' || terminal === '[DONE]') && text.trim().length > 0;
    if (!rec.ok && !rec.errorMessage) rec.errorMessage = terminal ? `terminal=${terminal}` : 'stream ended without terminal event';
  } catch (e) {
    rec.tDone = round(performance.now() - t0);
    rec.errorCode = e?.cause?.code || e?.name || 'exception';
    rec.errorMessage = String(e?.cause?.message || e?.message || e).slice(0, 200);
  } finally {
    try {
      await reader?.cancel();
    } catch {}
  }
  return rec;
}

function stats(values) {
  const v = values.filter((x) => typeof x === 'number').sort((a, b) => a - b);
  if (!v.length) return null;
  const sum = v.reduce((a, b) => a + b, 0);
  const q = (p) => v[Math.min(v.length - 1, Math.floor(p * (v.length - 1)))];
  return { n: v.length, min: v[0], median: round(q(0.5)), mean: round(sum / v.length), max: v[v.length - 1] };
}

const results = [];
for (let i = 1; i <= COUNT; i++) {
  const r = await one(i);
  results.push(r);
  const bits = [
    `#${String(i).padStart(2)}`,
    `status=${r.status ?? 'ERR'}`,
    r.ok ? 'OK' : 'FAIL',
    r.text ? `text=${JSON.stringify(r.text.slice(0, 30))}` : '',
    r.errorCode ? `err=${r.errorCode}` : '',
    r.tHeaders != null ? `headers=${r.tHeaders}ms` : '',
    r.tFirstByte != null ? `firstByte=${r.tFirstByte}ms` : '',
    r.tFirstDelta != null ? `firstDelta=${r.tFirstDelta}ms` : '',
    r.tDone != null ? `total=${r.tDone}ms` : '',
    r.sseComments ? `comments=${r.sseComments}` : '',
    r.terminal ? `terminal=${r.terminal}` : '',
  ].filter(Boolean);
  console.log(bits.join(' '));
  if (i < COUNT) await sleep(GAP);
}

const ok = results.filter((r) => r.ok);
const bad = results.filter((r) => !r.ok);
const errBreakdown = {};
for (const r of bad) {
  const k = r.errorCode || (r.status ? `http_${r.status}` : 'unknown');
  errBreakdown[k] = (errBreakdown[k] || 0) + 1;
}
const summary = {
  label: LABEL,
  base: BASE,
  model: MODEL,
  prompt: PROMPT,
  count: COUNT,
  gapMs: GAP,
  timestamp: new Date().toISOString(),
  success: ok.length,
  failed: bad.length,
  successRatePct: Math.round((ok.length / COUNT) * 1000) / 10,
  errorBreakdown: errBreakdown,
  latencyMs: {
    headers: stats(results.map((r) => r.tHeaders)),
    headersOnSuccess: stats(ok.map((r) => r.tHeaders)),
    firstByteOnSuccess: stats(ok.map((r) => r.tFirstByte)),
    firstTextDeltaOnSuccess: stats(ok.map((r) => r.tFirstDelta)),
    totalOnSuccess: stats(ok.map((r) => r.tDone)),
    failedRequestMs: stats(bad.map((r) => r.tDone)),
  },
  results,
};
console.log('\n=== SUMMARY ' + LABEL + ' ===');
console.log(
  JSON.stringify(
    { ...summary, results: undefined },
    null,
    2,
  ),
);
if (OUT) {
  fs.writeFileSync(OUT, JSON.stringify(summary, null, 2));
  console.log(`saved: ${OUT}`);
}
