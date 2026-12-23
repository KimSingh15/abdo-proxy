#!/usr/bin/env node
/**
 * Live dashboard and control companion for the Abdo Proxy retry proxy.
 *
 * Runs as its own process. It never restarts the proxy:
 *  - polls the proxy's  GET /__chatflowai/health  endpoint
 *  - tails proxy.log (JSONL written by server.mjs) incrementally
 *  - forwards provider add/edit/delete and active-switch writes to the proxy
 *    over same-origin /api/* routes so the browser never handles saved keys
 *
 * UI:    http://127.0.0.1:8788/
 * API:   http://127.0.0.1:8788/api/data
 * Info:  http://127.0.0.1:8788/__dashboard/health
 *
 * Env overrides: CHATFLOWAI_DASHBOARD_PORT (8788), CHATFLOWAI_DASHBOARD_HOST
 * (127.0.0.1), CHATFLOWAI_PROXY_URL (http://127.0.0.1:8787),
 * CHATFLOWAI_PROXY_LOG (<this dir>/proxy.log).
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.CHATFLOWAI_DASHBOARD_PORT || 8788);
const HOST = process.env.CHATFLOWAI_DASHBOARD_HOST || '127.0.0.1';
const PROXY_URL = (process.env.CHATFLOWAI_PROXY_URL || 'http://127.0.0.1:8787').replace(/\/+$/, '');
const PROXY_LOG = process.env.CHATFLOWAI_PROXY_LOG || path.join(__dirname, 'proxy.log');
const HTML_PATH = fs.existsSync(path.join(__dirname, 'dashboard.html')) ? path.join(__dirname, 'dashboard.html') : path.join(__dirname, '..', 'public', 'dashboard.html');

const MAX_REQUESTS = 3000;
const MAX_RETRIES = 8000;
const BUCKET_MS = 30_000;
const BUCKET_COUNT = 30; // 15 minutes
const ACTIVE_STALE_MS = 10 * 60_000;

// ---------------------------------------------------------------------------
// Log tailer
// ---------------------------------------------------------------------------
class LogTailer {
  constructor(file) {
    this.file = file;
    this.reset();
  }

  reset() {
    this.offset = 0;
    this.partial = Buffer.alloc(0);
    this.ino = null;
    this.exists = false;
    this.fileSize = 0;
    this.lineCount = 0;
    this.parseErrors = 0;
    this.requests = [];
    this.requestsById = new Map();
    this.retries = [];
    this.blocked = [];
    this.inflight = new Map();
  }

  poll() {
    let st;
    try {
      st = fs.statSync(this.file);
    } catch {
      if (this.exists) this.reset();
      return;
    }
    if (!st.isFile()) return;
    const ino = st.ino ?? 0;
    // Rotation (rename to .1 + new file) or truncation -> start over.
    if (!this.exists || (this.ino && ino && this.ino !== ino) || st.size < this.offset) {
      this.reset();
      this.exists = true;
      this.ino = ino;
    }
    this.fileSize = st.size;
    if (st.size === this.offset) return;

    const len = st.size - this.offset;
    let buf;
    let read = 0;
    let fd;
    try {
      fd = fs.openSync(this.file, 'r');
      buf = Buffer.alloc(len);
      read = fs.readSync(fd, buf, 0, len, this.offset);
    } catch {
      return;
    } finally {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd);
        } catch {}
      }
    }
    if (read <= 0) return;
    this.offset += read;
    const chunk = buf.subarray(0, read);
    const data = this.partial.length ? Buffer.concat([this.partial, chunk]) : chunk;

    let start = 0;
    let nl;
    while ((nl = data.indexOf(0x0a, start)) !== -1) {
      const line = data.subarray(start, nl).toString('utf8').trim();
      if (line) this.ingest(line);
      start = nl + 1;
    }
    this.partial = Buffer.from(data.subarray(start));
    if (this.partial.length > 1_000_000) this.partial = Buffer.alloc(0); // safety valve
  }

  ingest(line) {
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      this.parseErrors++;
      return;
    }
    if (!ev || typeof ev !== 'object') return;
    this.lineCount++;
    const tsMs = Date.parse(ev.ts) || Date.now();

    if (ev.event === 'start' || ev.event === 'stop') {
      // A proxy restart clears any in-flight retry tracking.
      this.inflight.clear();
      return;
    }

    if (ev.event === 'model_blocked') {
      this.blocked.push({
        ts: ev.ts,
        tsMs,
        id: ev.id || '',
        mode: ev.mode || '',
        model: ev.model || '',
        upstreamModel: ev.upstreamModel || '',
        rule: ev.rule || '',
        matched: ev.matched || '',
        code: ev.code || '',
        path: ev.path || '',
        message: ev.message || '',
      });
      if (this.blocked.length > 1000) this.blocked.splice(0, this.blocked.length - 1000);
      return;
    }

    if (ev.event === 'retry') {
      const status = ev.status != null ? String(ev.status) : 'ERR';
      const item = {
        ts: ev.ts,
        tsMs,
        id: ev.id || '',
        mode: ev.mode || '',
        attempt: Number(ev.attempt) || 0,
        status,
        code: ev.code || '',
        reason: ev.reason || '',
        detail: ev.detail || '',
        ms: ev.ms != null ? ev.ms : null,
      };
      this.retries.push(item);
      if (this.retries.length > MAX_RETRIES) this.retries.splice(0, this.retries.length - MAX_RETRIES);

      const cur =
        this.inflight.get(item.id) ||
        {
          id: item.id,
          mode: ev.mode || '',
          model: ev.model || '',
          firstIso: ev.ts,
          firstTs: tsMs,
          failedAttempts: 0,
          history: [],
        };
      cur.lastIso = ev.ts;
      cur.lastTs = tsMs;
      cur.mode = ev.mode || cur.mode || '';
      cur.model = ev.model || cur.model || '';
      cur.failedAttempts = Math.max(cur.failedAttempts, item.attempt || cur.failedAttempts + 1);
      cur.lastStatus = status;
      cur.lastCode = item.code;
      cur.lastReason = item.reason || item.detail || '';
      cur.lastMs = item.ms;
      cur.history = (cur.history || []).concat([{ attempt: item.attempt, status, reason: item.reason || item.detail || '' }]).slice(-10);
      this.inflight.set(item.id, cur);
      return;
    }

    if (ev.event === 'request') {
      const item = { ...ev, tsMs };
      this.requests.push(item);
      if (this.requests.length > MAX_REQUESTS) {
        const dropped = this.requests.splice(0, this.requests.length - MAX_REQUESTS);
        for (const d of dropped) {
          if (this.requestsById.get(d.id) === d) this.requestsById.delete(d.id);
        }
      }
      this.requestsById.set(item.id, item);
      this.inflight.delete(item.id);
    }
  }
}

const tailer = new LogTailer(PROXY_LOG);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function classifyOutcome(outcome) {
  switch (outcome) {
    case 'ok':
    case 'non_stream_passthrough':
      return 'ok';
    case 'mid_stream_drop':
    case 'mid_stream_drop_no_terminal':
      return 'dropped';
    case 'model_blocked':
    case 'model_not_allowed':
      return 'blocked';
    case 'client_disconnected':
      return 'cancelled';
    default:
      return 'failed';
  }
}

function median(sorted) {
  if (!sorted.length) return null;
  const n = sorted.length;
  return n % 2 ? sorted[(n - 1) / 2] : (sorted[n / 2 - 1] + sorted[n / 2]) / 2;
}

function latencyStats(values) {
  const v = values.filter((x) => typeof x === 'number' && Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return { n: 0, min: null, median: null, p95: null, max: null };
  return {
    n: v.length,
    min: v[0],
    median: median(v),
    p95: v[Math.min(v.length - 1, Math.ceil(0.95 * v.length) - 1)],
    max: v[v.length - 1],
  };
}

async function fetchProxyHealth() {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 1500);
  const t0 = Date.now();
  try {
    const res = await fetch(`${PROXY_URL}/__chatflowai/health`, {
      signal: ac.signal,
      headers: { accept: 'application/json' },
    });
    if (!res.ok) return { url: PROXY_URL, up: false, error: `health endpoint returned HTTP ${res.status}` };
    const json = await res.json();
    return { url: PROXY_URL, up: true, latencyMs: Date.now() - t0, ...json };
  } catch (e) {
    return { url: PROXY_URL, up: false, error: String(e?.cause?.code || e?.name || e?.message || e) };
  } finally {
    clearTimeout(timer);
  }
}

function buildPayload(health) {
  const now = Date.now();
  const all = tailer.requests;

  // Clean up stale in-flight entries.
  for (const [id, a] of tailer.inflight) {
    if (now - a.lastTs > ACTIVE_STALE_MS) tailer.inflight.delete(id);
  }

  // Summary counts.
  const counts = { ok: 0, failed: 0, dropped: 0, cancelled: 0, blocked: 0 };
  const okReqs = [];
  for (const r of all) {
    const cls = classifyOutcome(r.outcome);
    counts[cls] = (counts[cls] || 0) + 1;
    if (cls === 'ok') okReqs.push(r);
  }
  const total = all.length;
  const problems = counts.failed + counts.dropped + counts.blocked;
  const retriedRequests = all.filter((r) => (r.retries || 0) > 0).length;
  const retriesTotal = all.reduce((s, r) => s + (Number(r.retries) || 0), 0);

  const firstContent = latencyStats(okReqs.map((r) => r.firstContentMs));
  const totalLatency = latencyStats(okReqs.map((r) => r.totalMs));

  const lastRetry = tailer.retries.length ? tailer.retries[tailer.retries.length - 1] : null;
  const recentRetries = tailer.retries.filter((r) => now - r.tsMs <= 60_000);
  const recent429 = recentRetries.filter((r) => r.status === '429').length;

  const active = [...tailer.inflight.values()]
    .map((a) => {
      const nextStatus = a.lastStatus === 'ERR' ? 'network error' : `HTTP ${a.lastStatus}`;
      return {
        id: a.id,
        mode: a.mode || '',
        model: a.model || '',
        firstIso: a.firstIso,
        lastIso: a.lastIso,
        failedAttempts: a.failedAttempts,
        nextAttempt: a.failedAttempts + 1,
        lastStatus: a.lastStatus,
        lastCode: a.lastCode || '',
        lastReason: a.lastReason || '',
        lastSummary: a.lastReason ? `${nextStatus} · ${a.lastReason}` : nextStatus,
        lastMs: a.lastMs,
        elapsedMs: now - a.firstTs,
        sinceLastMs: now - a.lastTs,
        history: a.history || [],
      };
    })
    .sort((x, y) => x.firstTs - y.firstTs);

  // Per-mode aggregates (covers configured modes plus any historical mode names in logs).
  const modeMap = new Map();
  const ensureMode = (name) => {
    const key = name || 'default';
    let m = modeMap.get(key);
    if (!m) {
      m = { name: key, requests: 0, ok: 0, failed: 0, blocked: 0, retries: 0, active: 0, lastStatus: null, lastTs: null };
      modeMap.set(key, m);
    }
    return m;
  };
  if (Array.isArray(health.modes)) {
    for (const hm of health.modes) {
      const m = ensureMode(hm.name);
      m.baseUrl = hm.baseUrl || '';
      m.model = hm.model || null;
      m.isDefault = !!hm.active;
    }
  }
  for (const r of all) {
    const mName = r.mode || r.upstream || '';
    if (!mName) continue;
    const m = ensureMode(mName);
    m.requests++;
    const cls = classifyOutcome(r.outcome);
    if (cls === 'ok') m.ok++;
    else if (cls === 'blocked') m.blocked++;
    else if (cls === 'failed' || cls === 'dropped') m.failed++;
    m.retries += Number(r.retries) || 0;
    m.lastTs = r.ts;
    m.lastStatus = r.httpStatusToClient != null ? String(r.httpStatusToClient) : (Array.isArray(r.statuses) && r.statuses.length ? String(r.statuses[r.statuses.length - 1]) : r.outcome || null);
  }
  for (const a of active) {
    if (!a.mode) continue;
    ensureMode(a.mode).active++;
  }
  const modeStats = [...modeMap.values()];

  let state = 'healthy';
  if (!health.up) state = 'offline';
  else if (active.length > 0) state = 'overloaded';
  else if (lastRetry && now - lastRetry.tsMs < 20_000) state = 'recovering';

  // Retry events grouped by request id (for the drawer timeline).
  const retriesByReq = new Map();
  for (const ev of tailer.retries) {
    if (!ev.id) continue;
    let arr = retriesByReq.get(ev.id);
    if (!arr) retriesByReq.set(ev.id, (arr = []));
    arr.push(ev);
  }

  const requests = all
    .slice(-120)
    .reverse()
    .map((r) => ({
      id: r.id,
      ts: r.ts,
      tsMs: r.tsMs,
      method: r.method || '',
      path: r.path || '',
      mode: r.mode || r.upstream || '',
      model: r.model || '',
      upstreamModel: r.upstreamModel || '',
      stream: !!r.stream,
      outcome: r.outcome || 'unknown',
      cls: classifyOutcome(r.outcome),
      attempts: Number(r.attempts) || 0,
      retries: Number(r.retries) || 0,
      statuses: Array.isArray(r.statuses) ? r.statuses : [],
      httpStatusToClient: r.httpStatusToClient ?? null,
      headerMs: r.headerMs ?? null,
      lastAttemptHeaderMs: r.lastAttemptHeaderMs ?? null,
      clientHeadersMs: r.clientHeadersMs ?? null,
      firstContentMs: r.firstContentMs ?? null,
      totalMs: r.totalMs ?? null,
      bytesToClient: r.bytesToClient ?? null,
      commitEvent: r.commitEvent || '',
      terminal: r.terminal || '',
      policyRule: r.policyRule || '',
      policyCode: r.policyCode || '',
      blockedBy: r.blockedBy || '',
      blockReason: r.blockReason || '',
      error: r.error || '',
      retryLog: (retriesByReq.get(r.id) || []).slice(-30).map((e) => ({
        ts: e.ts,
        tsMs: e.tsMs,
        attempt: e.attempt,
        status: e.status,
        code: e.code,
        reason: e.reason,
        detail: e.detail,
        ms: e.ms,
      })),
    }));

  const retries = tailer.retries
    .slice(-120)
    .reverse()
    .map((e) => ({
      ts: e.ts,
      tsMs: e.tsMs,
      id: e.id,
      mode: e.mode || '',
      attempt: e.attempt,
      status: e.status,
      code: e.code,
      reason: e.reason,
      detail: e.detail,
      ms: e.ms,
    }));

  const blockedLog = tailer.blocked
    .slice(-80)
    .reverse()
    .map((e) => ({
      ts: e.ts,
      tsMs: e.tsMs,
      id: e.id,
      mode: e.mode,
      model: e.model,
      upstreamModel: e.upstreamModel,
      rule: e.rule,
      matched: e.matched,
      code: e.code,
      path: e.path,
      message: e.message,
    }));

  // Time buckets for traffic/retry chart.
  const end = Math.ceil(now / BUCKET_MS) * BUCKET_MS;
  const start = end - BUCKET_COUNT * BUCKET_MS;
  const buckets = Array.from({ length: BUCKET_COUNT }, (_, i) => ({
    t: start + i * BUCKET_MS,
    total: 0,
    ok: 0,
    failed: 0,
    retries: 0,
  }));
  for (const r of all) {
    if (r.tsMs < start || r.tsMs >= end) continue;
    const idx = Math.floor((r.tsMs - start) / BUCKET_MS);
    const b = buckets[idx];
    if (!b) continue;
    b.total++;
    if (classifyOutcome(r.outcome) === 'ok') b.ok++;
    else b.failed++;
    b.retries += Number(r.retries) || 0;
  }

  const latency = okReqs
    .slice(-60)
    .map((r) => ({
      ts: r.ts,
      tsMs: r.tsMs,
      id: r.id,
      firstContentMs: r.firstContentMs ?? null,
      totalMs: r.totalMs ?? null,
      attempts: Number(r.attempts) || 1,
      retries: Number(r.retries) || 0,
    }));

  return {
    now,
    dashboard: {
      name: 'chatflowai-proxy-dashboard',
      port: PORT,
      uptimeSec: Math.round(process.uptime()),
      pollMs: 1000,
      logPath: PROXY_LOG,
      logLines: tailer.lineCount,
      logSize: tailer.fileSize,
      parseErrors: tailer.parseErrors,
      bufferedRequests: tailer.requests.length,
      bufferedRetries: tailer.retries.length,
    },
    proxy: health,
    state,
    summary: {
      total,
      ok: counts.ok,
      failed: counts.failed,
      dropped: counts.dropped,
      cancelled: counts.cancelled,
      blocked: counts.blocked,
      problems,
      activeCount: active.length,
      retriedRequests,
      retriesTotal,
      recentRetries60s: recentRetries.length,
      recent429_60s: recent429,
      lastRetryTs: lastRetry ? lastRetry.ts : null,
      successRatePct: total ? Math.round((counts.ok / total) * 1000) / 10 : null,
      medianFirstContentMs: firstContent.median,
      minFirstContentMs: firstContent.min,
      maxFirstContentMs: firstContent.max,
      medianTotalMs: totalLatency.median,
      p95TotalMs: totalLatency.p95,
      maxTotalMs: totalLatency.max,
      lastRequestTs: all.length ? all[all.length - 1].ts : null,
    },
    active,
    modeStats,
    requests,
    retries,
    blockedLog,
    series: { bucketMs: BUCKET_MS, buckets, latency },
  };
}

// ---------------------------------------------------------------------------
// HTTP server
// ---------------------------------------------------------------------------
const startedAt = Date.now();
const counters = { dataRequests: 0, htmlRequests: 0 };

const FAVICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#3ddc97"/><stop offset="1" stop-color="#4cc9f0"/></linearGradient></defs><rect width="64" height="64" rx="15" fill="#0b1220"/><rect x="1" y="1" width="62" height="62" rx="14" fill="none" stroke="rgba(148,163,184,.25)"/><path d="M13 39 C22 39 22 24 32 24 C42 24 42 34 51 34" fill="none" stroke="url(#g)" stroke-width="5.5" stroke-linecap="round"/><circle cx="13" cy="39" r="5" fill="#3ddc97"/><circle cx="51" cy="34" r="5" fill="#4cc9f0"/></svg>`;

function sendDashboardJson(res, status, obj, extraHeaders = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extraHeaders });
  res.end(JSON.stringify(obj));
}

// DNS-rebinding guard: accept only loopback / the configured listen host.
function isAllowedDashboardHost(req) {
  const bound = String(HOST || '127.0.0.1').toLowerCase().replace(/^\[|\]$/g, '');
  if (bound === '0.0.0.0' || bound === '::') return true;
  const raw = String(req.headers.host || '').trim();
  if (!raw || /[@/?#\\\s]/.test(raw)) return false;
  let host = '';
  try {
    host = new URL('http://' + raw).hostname.toLowerCase().replace(/^\[|\]$/g, '');
  } catch {
    return false;
  }
  return host === bound || host === '127.0.0.1' || host === 'localhost' || host === '::1';
}

function readSmallBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (chunk) => {
      if (tooLarge) return;
      size += chunk.length;
      if (size > limit) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) {
        const err = new Error('request body too large');
        err.code = 'BODY_TOO_LARGE';
        reject(err);
      } else {
        resolve(Buffer.concat(chunks));
      }
    });
    req.on('error', reject);
  });
}

async function forwardToProxy(proxyPath, method, bodyBuf) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 10000);
  try {
    const headers = { accept: 'application/json' };
    if (bodyBuf && bodyBuf.length) headers['content-type'] = 'application/json';
    const r = await fetch(`${PROXY_URL}${proxyPath}`, {
      method,
      headers,
      body: bodyBuf && bodyBuf.length ? bodyBuf : undefined,
      signal: ac.signal,
    });
    const text = await r.text();
    return { status: r.status, text };
  } catch (e) {
    return {
      status: 502,
      text: JSON.stringify({ ok: false, error: 'proxy unreachable', detail: String(e?.cause?.code || e?.message || e) }),
    };
  } finally {
    clearTimeout(timer);
  }
}

async function readJsonRequest(req, res) {
  const ct = String(req.headers['content-type'] || '').toLowerCase();
  if (!ct.includes('application/json')) {
    sendDashboardJson(res, 415, { ok: false, error: 'Content-Type must be application/json' });
    return null;
  }
  try {
    return await readSmallBody(req, 64 * 1024);
  } catch (e) {
    sendDashboardJson(res, e.code === 'BODY_TOO_LARGE' ? 413 : 400, { ok: false, error: e.code === 'BODY_TOO_LARGE' ? 'request body too large' : 'could not read request body' });
    return null;
  }
}

const server = http.createServer(async (req, res) => {
  const urlPath = (req.url || '/').split('?')[0];
  if (!isAllowedDashboardHost(req)) {
    sendDashboardJson(res, 403, { ok: false, error: 'forbidden Host header; open the dashboard via 127.0.0.1 or localhost' });
    return;
  }

  if (urlPath === '/' || urlPath === '/index.html') {
    counters.htmlRequests++;
    try {
      const html = fs.readFileSync(HTML_PATH);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(html);
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(`dashboard.html is missing next to dashboard.mjs (${e.code || e.message})`);
    }
    return;
  }

  if (urlPath === '/favicon.ico') {
    res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'public, max-age=3600' });
    res.end(FAVICON);
    return;
  }

  // Same-origin Windows settings API: forwards startup toggle and shortcut
  // creation to the local proxy, which owns HKCU Run / Desktop / Start Menu.
  if (urlPath === '/api/settings') {
    let result;
    if (req.method === 'GET') {
      result = await forwardToProxy('/__chatflowai/settings', 'GET', null);
    } else if (req.method === 'POST') {
      const body = await readJsonRequest(req, res);
      if (!body) return;
      result = await forwardToProxy('/__chatflowai/settings', 'POST', body);
    } else {
      sendDashboardJson(res, 405, { ok: false, error: 'method not allowed' }, { Allow: 'GET, POST' });
      return;
    }
    res.writeHead(result.status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(result.text);
    return;
  }

  // Same-origin write API used by the dashboard UI. The dashboard forwards
  // provider CRUD to the local proxy; API keys are accepted only in POST
  // bodies and never echoed back (the proxy strips them from responses).
  if (urlPath === '/api/providers' || urlPath.startsWith('/api/providers/') || urlPath === '/api/activate') {
    let result;
    if (urlPath === '/api/activate') {
      if (req.method !== 'POST') {
        sendDashboardJson(res, 405, { ok: false, error: 'method not allowed' }, { Allow: 'POST' });
        return;
      }
      const body = await readJsonRequest(req, res);
      if (!body) return;
      result = await forwardToProxy('/__chatflowai/mode', 'POST', body);
    } else if (urlPath === '/api/providers') {
      if (req.method === 'GET') {
        result = await forwardToProxy('/__chatflowai/providers', 'GET', null);
      } else if (req.method === 'POST') {
        const body = await readJsonRequest(req, res);
        if (!body) return;
        result = await forwardToProxy('/__chatflowai/providers', 'POST', body);
      } else {
        sendDashboardJson(res, 405, { ok: false, error: 'method not allowed' }, { Allow: 'GET, POST' });
        return;
      }
    } else {
      const sub = urlPath.slice('/api/providers/'.length);
      if (req.method !== 'DELETE') {
        sendDashboardJson(res, 405, { ok: false, error: 'method not allowed' }, { Allow: 'DELETE' });
        return;
      }
      if (!sub || sub.includes('/')) {
        sendDashboardJson(res, 400, { ok: false, error: 'provider name required' });
        return;
      }
      result = await forwardToProxy(`/__chatflowai/providers/${sub}`, 'DELETE', null);
    }
    res.writeHead(result.status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(result.text);
    return;
  }

  if (urlPath === '/api/data') {
    counters.dataRequests++;
    try {
      tailer.poll();
    } catch {}
    const health = await fetchProxyHealth();
    let payload;
    try {
      payload = buildPayload(health);
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ error: 'dashboard_build_failed', message: String(e?.message || e) }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(payload));
    return;
  }

  if (urlPath === '/__dashboard/health') {
    tailer.poll();
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(
      JSON.stringify({
        ok: true,
        name: 'chatflowai-proxy-dashboard',
        port: PORT,
        proxyUrl: PROXY_URL,
        proxyLog: PROXY_LOG,
        uptimeSec: Math.round((Date.now() - startedAt) / 1000),
        logExists: tailer.exists,
        logLinesParsed: tailer.lineCount,
        logSizeBytes: tailer.fileSize,
        parseErrors: tailer.parseErrors,
        counters,
      }),
    );
    return;
  }

  res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify({ error: 'not_found' }));
});

server.keepAliveTimeout = 10000;
server.on('error', (e) => {
  console.error(`chatflowai-dashboard: ${e.code || ''} ${e.message}`);
  process.exit(1);
});
server.listen(PORT, HOST, () => {
  console.log(`Abdo Proxy dashboard (@abdelrhman0536) listening on http://${HOST}:${PORT} (proxy ${PROXY_URL}, log ${PROXY_LOG})`);
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500).unref();
  });
}
