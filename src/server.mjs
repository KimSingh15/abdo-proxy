#!/usr/bin/env node
/**
 * ChatFlowAI retry proxy for Codex CLI.
 *
 * Sits on 127.0.0.1 and forwards OpenAI Responses API traffic to a selected
 * upstream "mode" (e.g. primary, backup). Each mode has its own baseUrl,
 * bearerToken and model. /v1/* requests use the default mode (configured in
 * config.json); an explicit mode can be selected per request via
 * /m/<mode>/v1/*. When a mode defines "model", the outgoing request's model
 * field is rewritten to it, so Codex only ever talks to the local proxy while
 * every upstream gets its own model name.
 *
 * When the selected upstream is overloaded (HTTP 429 gateway_queue_full, 5xx,
 * timeouts, dropped connections) it retries with jittered exponential backoff
 * within a finite budget (maxRetries and retryBudgetMs; when exhausted the last
 * upstream failure is surfaced so an outer router can fail over). Non-retryable
 * responses (400/401/403/404/422, or persistent hard error codes such as
 * service_paused / upstream_unauthorized even on 5xx) are relayed straight
 * back; modes never silently answer for each other.
 *
 * Key behaviours:
 *  - Streams (POST .../responses with "stream": true):
 *      * immediately relays a healthy upstream SSE stream (no buffering);
 *      * if upstream is busy, sends HTTP 200 SSE headers early and writes SSE
 *        comment heartbeats every few seconds so Codex stays connected while
 *        the upstream is retried within the finite budget;
 *      * holds back only prelude events (response.created, *.added, etc.) so a
 *        failed/dropped attempt that produced no content yet can be retried
 *        without Codex ever seeing it;
 *      * once real content starts (first delta / done / terminal event) the
 *        stream is passed through byte-for-byte;
 *      * if retries are exhausted or the upstream hard-fails with 5xx before
 *        any content, the failure is surfaced as a committed 200 SSE `error`
 *        event. Outer routers (9Router) peek the empty/error stream and fail
 *        over immediately, whereas a raw 502/503 status would first trigger
 *        their own 3x status retries with multi-second sleeps.
 *  - Non-streaming requests are retried the same way, then relayed buffered
 *    with the real HTTP status (5xx relayed or budget-exhausted errors too).
 *  - Non-retryable 4xx responses on streaming requests are still passed through
 *    with their real HTTP status while the SSE stream is uncommitted; after
 *    commit (or for 5xx) they are reported as an SSE error event.
 *
 * Zero external dependencies (Node >= 20, uses built-in fetch/undici).
 */
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { compactBody } from './summary.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const DEFAULTS = {
  host: '127.0.0.1',
  port: 8787,
  upstream: 'https://api.example.com/v1',
  // Global model deny-list applied to EVERY provider/mode. Per-mode entries are
  // added on top of this list; set to [] in config.json to disable globally.
  blockedModels: ['gpt-6-luna'],
  // Optional upstream client identity override. Some providers only accept
  // requests whose User-Agent identifies the official Codex CLI.
  userAgent: 'codex_cli_rs/0.159.0',
  originator: 'codex_cli_rs',
  version: '0.159.0',
  compaction: {
    enabled: true,
    maxInputItems: 120,
    minInputItems: 40,
    llmSummary: true,
    summaryMaxOutputTokens: 400,
    summaryTimeoutMs: 10000,
    maxBodyBytes: 1500000,
    preserveFirstUserTurn: true,
    preserveAllUserTurns: true,
  },
  // Max time to wait for upstream response headers for one attempt.
  headerTimeoutMs: 180000,
  // Once upstream sent SSE headers but before any real content arrives, max
  // silence (no bytes at all) before the attempt is abandoned and retried.
  precommitStallTimeoutMs: 120000,
  // How often SSE comment heartbeats are written to Codex while waiting.
  heartbeatIntervalMs: 5000,
  // If no upstream headers have arrived after this long, open the 200 SSE
  // stream to Codex early (with heartbeats) so client-side timeouts can't fire.
  earlyHeadersGraceMs: 3000,
  // Retry backoff: exponential from initial to max, with +/- jitter.
  backoffInitialMs: 500,
  backoffMaxMs: 5000,
  backoffJitter: 0.25,
  // Cap on Retry-After we are willing to honour (ms).
  retryAfterMaxMs: 60000,
  // Finite retry budget for transient failures: at most maxRetries retries
  // after the first attempt, and no new retry once retryBudgetMs of wall-clock
  // time would be exceeded (0 disables the time budget).
  maxRetries: 5,
  retryBudgetMs: 30000,
  // Rate limits are time-based: ending the client stream on a 429 kills the
  // caller's turn (Codex reports a disconnected stream and the user must
  // continue manually). After the fast-fail budget above is spent on a rate
  // limit, keep the SSE stream alive with heartbeats and keep retrying up to
  // this long so the turn survives. 0 disables the patient tail (strict
  // fail-fast for outer routers). 5xx and hard failures are unaffected.
  rateLimitPatientMs: 180000,
  // Persistent error codes that must never be retried regardless of the HTTP
  // status (e.g. 503 service_paused, 502 upstream_unauthorized). Relaying these
  // immediately lets an outer router fail over to another provider.
  nonRetryableErrorCodes: [
    'service_paused',
    'upstream_unauthorized',
    'invalid_api_key',
    'insufficient_quota',
  ],
  maxBodyBytes: 64 * 1024 * 1024,
  logFile: 'proxy.log',
  retryHttpStatuses: [408, 425, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524, 529],
  retryErrorCodes: [
    'gateway_queue_full',
    'server_is_overloaded',
    'overloaded',
    'overloaded_error',
    'rate_limit_exceeded',
    'rate_limit_error',
    'server_error',
    'internal_error',
    'service_unavailable',
    'temporarily_unavailable',
    'too_many_requests',
    'capacity_exceeded',
  ],
};

/**
 * Canonical form used ONLY for policy comparisons (blocked/allowed matching).
 * Matching is case-insensitive, ignores surrounding whitespace and accepts a
 * provider-prefixed name such as "openai/gpt-6-luna" for the rule "gpt-6-luna".
 * The model string sent upstream is never rewritten by this helper.
 */
function canonicalModel(value) {
  let s = String(value ?? '').trim();
  if (!s) return '';
  const slash = s.lastIndexOf('/');
  if (slash >= 0 && slash < s.length - 1) s = s.slice(slash + 1);
  return s.trim().toLowerCase();
}

/** Accept an array or a comma/newline separated string; trims and dedupes. */
function normalizeModelList(raw) {
  const arr = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(/[\n,]+/) : [];
  const out = [];
  const seen = new Set();
  for (const item of arr) {
    const value = String(item ?? '').trim();
    const key = canonicalModel(value);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(value);
  }
  return out;
}

/** Accept an array or newline/comma-separated string of API keys; dedupes (case-insensitive). */
function normalizeTokens(raw) {
  const arr = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(/[\n,]+/) : [];
  const out = [];
  const seen = new Set();
  for (const t of arr) {
    const v = String(t ?? '').trim();
    if (!v) continue;
    const k = v.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(v);
  }
  return out;
}

/** Multi-key rotation strategies (mirrors 9Router's provider strategies). */
const KEY_STRATEGIES = new Set(['round-robin', 'round-robin-sticky', 'fill-first']);

/** Accept an object or "from = to" lines (one per line) for modelAliases. */
function normalizeAliases(raw) {  let src = raw;
  if (typeof raw === 'string') {
    const map = {};
    for (const line of raw.split(/\r?\n/)) {
      const m = /^\s*([^=]+?)\s*=\s*(\S.*?)\s*$/.exec(line);
      if (m) map[m[1].trim()] = m[2].trim();
    }
    src = map;
  }
  if (!src || typeof src !== 'object' || Array.isArray(src)) return {};
  const out = {};
  for (const [k, v] of Object.entries(src)) {
    const from = String(k ?? '').trim();
    const to = String(v ?? '').trim();
    if (from && to) out[from] = to;
  }
  return out;
}

function findModelRule(list, model) {
  const key = canonicalModel(model);
  if (!key) return null;
  for (const rule of list || []) {
    if (canonicalModel(rule) === key) return rule;
  }
  return null;
}

function toUpstreamEntry(raw, fallbackName) {
  if (!raw || typeof raw !== 'object') throw new Error(`invalid upstream entry (${fallbackName})`);
  const name = String(raw.name || fallbackName || '').trim();
  const baseUrl = String(raw.baseUrl || raw.url || '').trim().replace(/\/+$/, '');
  if (!name) throw new Error(`upstream entry ${fallbackName} needs a name`);
  if (!baseUrl) throw new Error(`upstream "${name}" needs a baseUrl`);
  const out = { name, baseUrl };
  // Optional per-mode credential. When omitted, the client's Authorization
  // header is forwarded unchanged (legacy single-upstream behaviour).
  if (raw.bearerToken) out.bearerToken = String(raw.bearerToken).trim();
  // Optional multi-key pool: several credentials for one upstream, rotated per
  // request/attempt (see pickKey). A legacy single bearerToken is a pool of 1.
  const tokens = normalizeTokens(raw.bearerTokens);
  if (tokens.length) out.bearerTokens = tokens;
  // Key rotation strategy for pools with more than one key.
  const strategy = String(raw.keyStrategy ?? '').trim();
  if (KEY_STRATEGIES.has(strategy)) out.keyStrategy = strategy;
  const stickyLimit = Number(raw.stickyRoundRobinLimit);
  if (Number.isInteger(stickyLimit) && stickyLimit > 0) out.stickyRoundRobinLimit = stickyLimit;
  if (typeof raw.userAgent === 'string' && raw.userAgent.trim()) out.userAgent = raw.userAgent.trim();
  if (typeof raw.originator === 'string' && raw.originator.trim()) out.originator = raw.originator.trim();
  if (typeof raw.version === 'string' && raw.version.trim()) out.version = raw.version.trim();
  // Optional per-mode model: the outgoing request body's "model" field is
  // rewritten to this value so each upstream receives its own model name.
  if (typeof raw.model === 'string' && raw.model.trim()) out.model = raw.model.trim();
  // Optional per-mode modelAliases: map specific unsupported model names to a
  // working model on that upstream without overwriting supported models.
  const aliases = normalizeAliases(raw.modelAliases);
  if (Object.keys(aliases).length) out.modelAliases = aliases;
  // Optional strict model policy (no silent fallback):
  // - blockedModels: reject these requested models locally with HTTP 400.
  // - allowedModels: allow ONLY these requested models; reject all others.
  // Matching is case-insensitive and also matches provider-prefixed names.
  const blocked = normalizeModelList(raw.blockedModels);
  if (blocked.length) out.blockedModels = blocked;
  const allowed = normalizeModelList(raw.allowedModels);
  if (allowed.length) out.allowedModels = allowed;
  // Optional provider-level kill switch: a disabled provider stays in config
  // (key, whitelist and stats intact) but is used nowhere until re-enabled.
  if (raw.enabled === false) out.enabled = false;
  return out;
}

function loadConfig() {
  let fileCfg = {};
  // An explicit ABDO_PROXY_CONFIG path is authoritative even when the file does
  // not exist yet (it will be created on the first provider/active switch).
  const explicitCfgPath = process.env.ABDO_PROXY_CONFIG;
  const cfgCandidates = [path.join(__dirname, 'config.json'), path.join(__dirname, '..', 'config.json')];
  const cfgPath = explicitCfgPath || cfgCandidates.find((p) => fs.existsSync(p)) || cfgCandidates[0];
  try {
    fileCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  } catch (e) {
    if (e.code !== 'ENOENT') {
      console.error(`chatflowai-proxy: ignoring invalid or unreadable config.json (${e.code || e.name || 'error'})`);
    }
  }
  const cfg = { ...DEFAULTS, ...fileCfg };
  cfg.configPath = cfgPath;
  const env = process.env;
  if (env.CHATFLOWAI_GLOBAL_BLOCKED_MODELS !== undefined) cfg.blockedModels = env.CHATFLOWAI_GLOBAL_BLOCKED_MODELS;
  cfg.globalBlockedModels = normalizeModelList(cfg.blockedModels);
  cfg.compaction = { ...DEFAULTS.compaction, ...(fileCfg.compaction || {}) };
  if (env.CHATFLOWAI_PROXY_HOST) cfg.host = env.CHATFLOWAI_PROXY_HOST;
  if (env.CHATFLOWAI_PROXY_PORT) cfg.port = Number(env.CHATFLOWAI_PROXY_PORT);
  if (env.CHATFLOWAI_PROXY_LOG) cfg.logFile = env.CHATFLOWAI_PROXY_LOG;
  // Optional tuning overrides (useful for tests).
  if (env.CHATFLOWAI_HEARTBEAT_MS) cfg.heartbeatIntervalMs = Number(env.CHATFLOWAI_HEARTBEAT_MS);
  if (env.CHATFLOWAI_EARLY_GRACE_MS) cfg.earlyHeadersGraceMs = Number(env.CHATFLOWAI_EARLY_GRACE_MS);
  if (env.CHATFLOWAI_BACKOFF_INITIAL_MS) cfg.backoffInitialMs = Number(env.CHATFLOWAI_BACKOFF_INITIAL_MS);
  if (env.CHATFLOWAI_BACKOFF_MAX_MS) cfg.backoffMaxMs = Number(env.CHATFLOWAI_BACKOFF_MAX_MS);
  if (env.CHATFLOWAI_HEADER_TIMEOUT_MS) cfg.headerTimeoutMs = Number(env.CHATFLOWAI_HEADER_TIMEOUT_MS);
  if (env.CHATFLOWAI_STALL_TIMEOUT_MS) cfg.precommitStallTimeoutMs = Number(env.CHATFLOWAI_STALL_TIMEOUT_MS);
  if (env.CHATFLOWAI_MAX_RETRIES) cfg.maxRetries = Number(env.CHATFLOWAI_MAX_RETRIES);
  if (env.CHATFLOWAI_RETRY_BUDGET_MS) cfg.retryBudgetMs = Number(env.CHATFLOWAI_RETRY_BUDGET_MS);
  if (env.CHATFLOWAI_RATE_LIMIT_PATIENT_MS) cfg.rateLimitPatientMs = Number(env.CHATFLOWAI_RATE_LIMIT_PATIENT_MS);
  const parsedMaxRetries = Number(cfg.maxRetries);
  cfg.maxRetries = Number.isFinite(parsedMaxRetries) ? Math.max(0, Math.floor(parsedMaxRetries)) : DEFAULTS.maxRetries;
  const parsedRetryBudget = Number(cfg.retryBudgetMs);
  cfg.retryBudgetMs = Number.isFinite(parsedRetryBudget) && parsedRetryBudget >= 0 ? parsedRetryBudget : DEFAULTS.retryBudgetMs;
  const parsedPatient = Number(cfg.rateLimitPatientMs);
  cfg.rateLimitPatientMs = Number.isFinite(parsedPatient) && parsedPatient >= 0 ? parsedPatient : DEFAULTS.rateLimitPatientMs;
  cfg.nonRetryableCodeSet = new Set((Array.isArray(cfg.nonRetryableErrorCodes) ? cfg.nonRetryableErrorCodes : [])
    .map((s) => String(s).trim().toLowerCase()).filter(Boolean));
  if (!Number.isInteger(cfg.port) || cfg.port <= 0 || cfg.port > 65535) {
    throw new Error(`invalid port: ${cfg.port}`);
  }
  cfg.logPath = path.isAbsolute(cfg.logFile) ? cfg.logFile : path.join(__dirname, cfg.logFile);

  // Modes (upstreams). Precedence:
  // CHATFLOWAI_MODES / CHATFLOWAI_UPSTREAMS (JSON array) >
  // CHATFLOWAI_UPSTREAM (single URL) > config.json "modes" / "upstreams" >
  // legacy "upstream".
  const envModes = env.CHATFLOWAI_MODES || env.CHATFLOWAI_UPSTREAMS;
  const fileModes = Array.isArray(fileCfg.modes) && fileCfg.modes.length ? fileCfg.modes : fileCfg.upstreams;
  let list;
  if (envModes) {
    let parsed;
    try {
      parsed = JSON.parse(envModes);
    } catch (e) {
      throw new Error(`invalid CHATFLOWAI_MODES JSON: ${e.message}`);
    }
    if (!Array.isArray(parsed) || !parsed.length) throw new Error('CHATFLOWAI_MODES must be a non-empty JSON array');
    list = parsed.map((u, i) => toUpstreamEntry(u, `env${i + 1}`));
  } else if (env.CHATFLOWAI_UPSTREAM) {
    list = [toUpstreamEntry({ name: 'env', baseUrl: env.CHATFLOWAI_UPSTREAM }, 'env')];
  } else if (Array.isArray(fileModes) && fileModes.length) {
    list = fileModes.map((u, i) => toUpstreamEntry(u, `mode${i + 1}`));
  } else {
    list = [toUpstreamEntry({ name: 'default', baseUrl: cfg.upstream }, 'default')];
  }
  const names = new Set();
  for (const u of list) {
    if (names.has(u.name)) throw new Error(`duplicate mode name "${u.name}"`);
    names.add(u.name);
  }
  // Resolve each mode's key pool: bearerTokens wins; else the legacy single
  // bearerToken becomes a 1-key pool; else keyless (client header forwarded).
  for (const u of list) {
    u.bearerTokens = u.bearerTokens?.length ? u.bearerTokens : normalizeTokens(u.bearerToken ? [u.bearerToken] : []);
    u.bearerToken = u.bearerTokens[0] || '';
  }
  cfg.upstreams = list;
  const wanted = String(env.CHATFLOWAI_DEFAULT_MODE || env.CHATFLOWAI_ACTIVE_UPSTREAM || cfg.defaultMode || cfg.activeUpstream || '').trim();
  const wantedEntry = names.has(wanted) ? list.find((u) => u.name === wanted) : null;
  const firstEntry = isEnabled(wantedEntry) ? wantedEntry : (list.find(isEnabled) || list[0]);
  const firstActive = firstEntry.name;
  if (wanted && !wantedEntry) {
    console.error(`chatflowai-proxy: default mode "${wanted}" not found; using "${firstActive}"`);
  } else if (wanted && !isEnabled(wantedEntry)) {
    console.error(`chatflowai-proxy: default mode "${wanted}" is disabled; using "${firstActive}"`);
  }
  cfg.activeUpstream = firstActive;
  cfg.upstream = list.find((u) => u.name === firstActive).baseUrl;
  cfg.retryStatusSet = new Set(cfg.retryHttpStatuses.map(Number));
  cfg.retryCodes = new Set(cfg.retryErrorCodes.map((s) => String(s).toLowerCase()));
  return cfg;
}

const cfg = loadConfig();

// Default mode for /v1/* requests; switchable at runtime for NEW requests via
// POST /__chatflowai/mode {"name":"..."} (in-flight requests keep the mode
// they started with). /m/<mode>/v1/* requests always use that explicit mode.
let defaultModeName = cfg.activeUpstream;

function getMode(name) {
  return cfg.upstreams.find((u) => u.name === name) || null;
}

// A provider is disabled only by an explicit `enabled: false`; absent = enabled.
function isEnabled(mode) {
  return !!mode && mode.enabled !== false;
}

// ---------------------------------------------------------------------------
// Multi-key rotation. Pools of 1 (or 0) always resolve to that single key, so
// single-key providers behave byte-for-byte as before. Rotation state is a
// module-level pointer per mode name; stale pointers are harmless (indices are
// taken modulo the pool size).
// ---------------------------------------------------------------------------
const keyStartPtr = new Map(); // mode name -> { idx, stickyLeft }

function modeKeyCount(mode) {
  return mode?.bearerTokens?.length || 0;
}

/**
 * Start index for a new request, per the mode's strategy:
 * - round-robin: advance the pointer every request (spreads quota usage)
 * - round-robin-sticky: advance every stickyRoundRobinLimit requests
 * - fill-first: never advance (always key 0; retries still walk the pool)
 */
function nextKeyStart(mode) {
  const n = modeKeyCount(mode);
  if (n <= 1) return 0;
  if (!mode.keyStrategy || mode.keyStrategy === 'round-robin') {
    const st = keyStartPtr.get(mode.name) || { idx: 0 };
    const cur = st.idx;
    st.idx = (st.idx + 1) % n;
    keyStartPtr.set(mode.name, st);
    return cur;
  }
  if (mode.keyStrategy === 'round-robin-sticky') {
    const limit = Math.max(1, mode.stickyRoundRobinLimit || 3);
    // Stay on the current key for `limit` requests, then advance. A fresh
    // state starts on key 0, so a limit of 1 degrades to plain round-robin.
    const st = keyStartPtr.get(mode.name) || { idx: 0, served: 0 };
    if (st.served < limit) {
      st.served++;
      keyStartPtr.set(mode.name, st);
      return st.idx;
    }
    st.idx = (st.idx + 1) % n;
    st.served = 1;
    keyStartPtr.set(mode.name, st);
    return st.idx;
  }
  return 0; // fill-first
}

/** Index of the key an attempt uses (attempts walk the pool from keyStart). */
function keyIndexOf(mode, attempt, keyStart) {
  const n = modeKeyCount(mode);
  return n > 0 ? (keyStart + Math.max(1, attempt) - 1) % n : -1;
}

/** The credential for a given attempt; '' when the mode is keyless. */
function pickKey(mode, attempt, keyStart) {
  const n = modeKeyCount(mode);
  if (!n) return '';
  return mode.bearerTokens[keyIndexOf(mode, attempt, keyStart)];
}

// ---------------------------------------------------------------------------
// Windows startup + shortcut settings (HKCU Run, Desktop, Start Menu)
// ---------------------------------------------------------------------------
const IS_WINDOWS = process.platform === 'win32';
const STARTUP_REG_KEY = process.env.ABDO_PROXY_STARTUP_REG_KEY || 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const STARTUP_VALUE_SERVER = process.env.ABDO_PROXY_STARTUP_VALUE_SERVER || 'AbdoProxyServer';
const STARTUP_VALUE_DASHBOARD = process.env.ABDO_PROXY_STARTUP_VALUE_DASHBOARD || 'AbdoProxyDashboard';
const SHORTCUT_NAME = 'Abdo Proxy.lnk';
const knownFolderCache = new Map();

function settingsError(message, status = 500) {
  const err = new Error(message);
  err.httpStatus = status;
  return err;
}

function runReg(args) {
  try {
    return spawnSync('reg.exe', args, { encoding: 'utf8', windowsHide: true, timeout: 10000 });
  } catch (e) {
    return { error: e, status: null, stdout: '', stderr: '' };
  }
}

function regValueExists(name) {
  const r = runReg(['query', STARTUP_REG_KEY, '/v', name]);
  return !r.error && r.status === 0;
}

function regSetValue(name, value) {
  const r = runReg(['add', STARTUP_REG_KEY, '/v', name, '/t', 'REG_SZ', '/d', value, '/f']);
  if (r.error || r.status !== 0) throw settingsError('Could not update the Windows startup registry entry.', 500);
}

function regDeleteValue(name) {
  if (!regValueExists(name)) return;
  const r = runReg(['delete', STARTUP_REG_KEY, '/v', name, '/f']);
  if (r.error || r.status !== 0) throw settingsError('Could not remove the Windows startup registry entry.', 500);
}

function windowsKnownFolder(name) {
  const override = name === 'Desktop' ? process.env.ABDO_PROXY_DESKTOP_DIR : name === 'Programs' ? process.env.ABDO_PROXY_STARTMENU_DIR : '';
  if (override) return override;
  if (knownFolderCache.has(name)) return knownFolderCache.get(name);
  let dir = '';
  if (IS_WINDOWS) {
    const r = spawnSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', `[Environment]::GetFolderPath('${name}')`], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 8000,
    });
    if (!r.error && r.status === 0) {
      const lines = String(r.stdout || '')
        .trim()
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      dir = lines[lines.length - 1] || '';
    }
  }
  if (!dir) {
    const home = process.env.USERPROFILE || os.homedir();
    if (name === 'Desktop') dir = path.join(home, 'Desktop');
    else if (name === 'Programs') dir = path.join(process.env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'Microsoft', 'Windows', 'Start Menu', 'Programs');
  }
  if (dir) knownFolderCache.set(name, dir);
  return dir;
}

function launcherPaths() {
  return {
    all: path.join(__dirname, 'start-abdo-proxy.vbs'),
    server: path.join(__dirname, 'start-hidden.vbs'),
    dashboard: path.join(__dirname, 'start-dashboard-hidden.vbs'),
  };
}

function getStartupInfo() {
  if (!IS_WINDOWS) return { supported: false, enabled: false, partial: false, launchersReady: false };
  const launchers = launcherPaths();
  const launchersReady = fs.existsSync(launchers.server) && fs.existsSync(launchers.dashboard);
  const serverEntry = regValueExists(STARTUP_VALUE_SERVER);
  const dashboardEntry = regValueExists(STARTUP_VALUE_DASHBOARD);
  return {
    supported: true,
    enabled: serverEntry && dashboardEntry,
    partial: serverEntry !== dashboardEntry,
    launchersReady,
    entries: { server: serverEntry, dashboard: dashboardEntry },
  };
}

function getShortcutInfo() {
  if (!IS_WINDOWS) {
    return { supported: false, launchersReady: false, desktop: { exists: false }, startMenu: { exists: false } };
  }
  const launchers = launcherPaths();
  const desktopDir = windowsKnownFolder('Desktop');
  const programsDir = windowsKnownFolder('Programs');
  return {
    supported: true,
    launchersReady: fs.existsSync(launchers.all),
    desktop: { exists: !!desktopDir && fs.existsSync(path.join(desktopDir, SHORTCUT_NAME)) },
    startMenu: { exists: !!programsDir && fs.existsSync(path.join(programsDir, SHORTCUT_NAME)) },
  };
}

function getPlatformSettingsInfo() {
  return {
    platform: process.platform,
    windows: IS_WINDOWS,
    compaction: { ...cfg.compaction },
    startup: getStartupInfo(),
    shortcuts: getShortcutInfo(),
  };
}

function setStartupEnabled(enabled) {
  if (!IS_WINDOWS) throw settingsError('Windows startup settings are only available on Windows.', 400);
  const launchers = launcherPaths();
  if (enabled) {
    if (!fs.existsSync(launchers.server) || !fs.existsSync(launchers.dashboard)) {
      throw settingsError('Launcher files start-hidden.vbs / start-dashboard-hidden.vbs were not found next to server.mjs. Re-run install-abdo-proxy.ps1 or update-abdo-proxy.ps1 first.', 400);
    }
    regSetValue(STARTUP_VALUE_SERVER, `wscript.exe "${launchers.server}"`);
    regSetValue(STARTUP_VALUE_DASHBOARD, `wscript.exe "${launchers.dashboard}"`);
  } else {
    regDeleteValue(STARTUP_VALUE_SERVER);
    regDeleteValue(STARTUP_VALUE_DASHBOARD);
  }
}

function createShortcutFiles() {
  if (!IS_WINDOWS) throw settingsError('Windows shortcuts can only be created on Windows.', 400);
  const launchers = launcherPaths();
  if (!fs.existsSync(launchers.all)) {
    throw settingsError('Launcher file start-abdo-proxy.vbs was not found next to server.mjs. Re-run install-abdo-proxy.ps1 or update-abdo-proxy.ps1 first.', 400);
  }
  const desktopLink = path.join(windowsKnownFolder('Desktop'), SHORTCUT_NAME);
  const startMenuLink = path.join(windowsKnownFolder('Programs'), SHORTCUT_NAME);
  const psScript = [
    "$ErrorActionPreference = 'Stop'",
    '$ws = New-Object -ComObject WScript.Shell',
    'function New-AbdoLink([string]$linkPath) {',
    '  $dir = Split-Path -Parent $linkPath',
    '  if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }',
    '  $sc = $ws.CreateShortcut($linkPath)',
    "  $sc.TargetPath = Join-Path $env:SystemRoot 'System32\\wscript.exe'",
    "  $sc.Arguments = '\"' + $env:ABDO_LINK_LAUNCHER + '\"'",
    '  $sc.WorkingDirectory = $env:ABDO_LINK_WORKDIR',
    "  $sc.Description = 'Abdo Proxy - Codex Retry Proxy & Live Dashboard (Discord: @abdelrhman0536)'",
    '  $sc.Save()',
    '}',
    'New-AbdoLink $env:ABDO_LINK_DESKTOP',
    'New-AbdoLink $env:ABDO_LINK_STARTMENU',
  ].join('\n');
  const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
  const r = spawnSync(
    'powershell.exe',
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
    {
      env: {
        ...process.env,
        ABDO_LINK_DESKTOP: desktopLink,
        ABDO_LINK_STARTMENU: startMenuLink,
        ABDO_LINK_LAUNCHER: launchers.all,
        ABDO_LINK_WORKDIR: __dirname,
      },
      encoding: 'utf8',
      windowsHide: true,
      timeout: 20000,
    },
  );
  if (r.error || r.status !== 0) {
    throw settingsError('Could not create the Desktop / Start Menu shortcuts. Check that PowerShell and Windows Script Host are available.', 500);
  }
}

// DNS-rebinding guard: only accept requests addressed to loopback or the
// configured listen host. If deliberately bound to all interfaces (0.0.0.0 / ::),
// any Host is accepted because the operator chose network exposure.
function requestHostname(req) {
  const raw = String(req.headers.host || '').trim();
  if (!raw || /[@/?#\\\s]/.test(raw)) return '';
  try {
    return new URL('http://' + raw).hostname.toLowerCase().replace(/^\[|\]$/g, '');
  } catch {
    return '';
  }
}

function isAllowedRequestHost(req) {
  const bound = String(cfg.host || '127.0.0.1').toLowerCase().replace(/^\[|\]$/g, '');
  if (bound === '0.0.0.0' || bound === '::') return true;
  const host = requestHostname(req);
  return !!host && (host === bound || host === '127.0.0.1' || host === 'localhost' || host === '::1');
}

// Default mode for new /v1/* requests. A disabled default is skipped in favour
// of the first enabled provider; null means every provider is disabled and
// /v1/* requests are answered with 503 until one is re-enabled.
function defaultMode() {
  const named = getMode(defaultModeName);
  if (isEnabled(named)) return named;
  return cfg.upstreams.find(isEnabled) || null;
}

// Effective deny-list for a provider = global deny-list + provider's own list.
function effectiveBlockedModels(mode) {
  return normalizeModelList([...(cfg.globalBlockedModels || []), ...(mode?.blockedModels || [])]);
}

/**
 * Strict model policy. `requestedModel` is what Codex asked for and
 * `upstreamModel` is the model that would actually be sent (after optional
 * fixed-model / alias rewrite). Both are checked so a rewrite can never smuggle
 * a blocked model upstream. Returns {allowed:true} or a rejection descriptor.
 */
function policyForModel(mode, requestedModel, upstreamModel, { hasJsonBody = false } = {}) {
  const blocked = effectiveBlockedModels(mode);
  const reqKey = canonicalModel(requestedModel);
  const upKey = canonicalModel(upstreamModel);
  if (!reqKey) {
    if (hasJsonBody && mode.allowedModels?.length) {
      return { allowed: false, code: 'model_not_allowed', outcome: 'model_not_allowed', rule: 'missing_model', matched: null };
    }
  } else {
    const hit = findModelRule(blocked, requestedModel);
    if (hit) return { allowed: false, code: 'model_blocked', outcome: 'model_blocked', rule: 'blocked', matched: hit };
    if (mode.allowedModels?.length && !findModelRule(mode.allowedModels, requestedModel)) {
      return { allowed: false, code: 'model_not_allowed', outcome: 'model_not_allowed', rule: 'not_whitelisted', matched: null };
    }
  }
  if (upKey && upKey !== reqKey) {
    const hit = findModelRule(blocked, upstreamModel);
    if (hit) return { allowed: false, code: 'model_blocked', outcome: 'model_blocked', rule: 'rewrite_to_blocked', matched: hit };
  }
  return { allowed: true };
}

function modelBlockedMessage(mode, requestedModel, upstreamModel, decision) {
  const allowed = mode.allowedModels?.length ? ` Allowed models: ${mode.allowedModels.join(', ')}.` : '';
  if (decision.rule === 'not_whitelisted') {
    return `Model "${requestedModel}" is not on the whitelist for provider "${mode.name}".${allowed} No fallback or rewrite was sent upstream.`;
  }
  if (decision.rule === 'missing_model') {
    return `A model is required for provider "${mode.name}" because a model whitelist is configured.${allowed} No fallback or rewrite was sent upstream.`;
  }
  if (decision.rule === 'rewrite_to_blocked') {
    return `Provider "${mode.name}" would rewrite "${requestedModel || '(no model)'}" to blocked model "${upstreamModel}" (rule: ${decision.matched}). Request rejected locally; nothing was sent upstream.`;
  }
  return `Model "${requestedModel}" is blocked on provider "${mode.name}" (rule: ${decision.matched}).${allowed} No fallback or rewrite was sent upstream.`;
}

function resolveAlias(aliases, model) {
  if (!aliases) return '';
  const key = canonicalModel(model);
  if (!key) return '';
  for (const [from, to] of Object.entries(aliases)) {
    if (canonicalModel(from) === key) return to;
  }
  return '';
}

// Public mode info (names, URLs, models, non-secret policy only; bearer tokens
// are NEVER exposed). Logged-in/dashboard clients only learn whether a token
// exists via hasToken.
function publicModeInfo() {
  const active = defaultMode();
  const modes = cfg.upstreams.map((u) => ({
    name: u.name,
    baseUrl: u.baseUrl,
    model: u.model || null,
    allowedModels: u.allowedModels?.length ? u.allowedModels : null,
    blockedModels: effectiveBlockedModels(u),
    ownBlockedModels: u.blockedModels?.length ? u.blockedModels : [],
    modelAliases: u.modelAliases && Object.keys(u.modelAliases).length ? { ...u.modelAliases } : null,
    userAgent: u.userAgent || cfg.userAgent,
    originator: u.originator || cfg.originator,
    version: u.version || cfg.version,
    hasToken: modeKeyCount(u) > 0,
    keyCount: modeKeyCount(u),
    // Masked previews (last 4 chars only, like 9Router's key rows) so the
    // dashboard can list and manage keys without ever exposing them.
    keyMasks: modeKeyCount(u) ? u.bearerTokens.map((k) => '····' + k.slice(-4)) : null,
    keyStrategy: modeKeyCount(u) > 1 ? (KEY_STRATEGIES.has(u.keyStrategy) ? u.keyStrategy : 'round-robin') : null,
    stickyRoundRobinLimit: modeKeyCount(u) > 1 ? (Number.isInteger(u.stickyRoundRobinLimit) ? u.stickyRoundRobinLimit : 3) : null,
    enabled: isEnabled(u),
    active: !!active && u.name === active.name,
  }));
  return {
    mode: active ? active.name : null,
    model: active ? (active.model || null) : null,
    activeUpstream: active ? active.name : null,
    upstream: active ? active.baseUrl : null,
    globalBlockedModels: [...(cfg.globalBlockedModels || [])],
    compaction: Object.fromEntries(Object.keys(DEFAULTS.compaction).map(key => [key, cfg.compaction[key]])),
    modes,
    upstreams: modes, // legacy alias
  };
}

// ---------------------------------------------------------------------------
// Runtime provider management (dashboard/API) + config.json persistence
// ---------------------------------------------------------------------------
function providerValidationError(message) {
  const err = new Error(message);
  err.httpStatus = 400;
  return err;
}

function modeToDisk(u) {
  const out = { name: u.name, baseUrl: u.baseUrl };
  if (u.bearerTokens?.length > 1) {
    // Multi-key pool: persisted as bearerTokens (never also as bearerToken).
    out.bearerTokens = [...u.bearerTokens];
    if (KEY_STRATEGIES.has(u.keyStrategy)) out.keyStrategy = u.keyStrategy;
    if (Number.isInteger(u.stickyRoundRobinLimit) && u.stickyRoundRobinLimit > 0) out.stickyRoundRobinLimit = u.stickyRoundRobinLimit;
  } else if (u.bearerToken) {
    out.bearerToken = u.bearerToken;
  }
  if (u.userAgent) out.userAgent = u.userAgent;
  if (u.originator) out.originator = u.originator;
  if (u.version) out.version = u.version;
  if (u.model) out.model = u.model;
  if (u.modelAliases && Object.keys(u.modelAliases).length) out.modelAliases = { ...u.modelAliases };
  if (u.blockedModels?.length) out.blockedModels = [...u.blockedModels];
  if (u.allowedModels?.length) out.allowedModels = [...u.allowedModels];
  if (u.enabled === false) out.enabled = false;
  return out;
}

function buildModeFromApi(raw, existing) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw providerValidationError('JSON object body required');
  const has = (key) => Object.prototype.hasOwnProperty.call(raw, key);
  const name = String(raw.name ?? existing?.name ?? '').trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/.test(name)) {
    throw providerValidationError('Provider name must be 1-40 letters, numbers, dots, hyphens or underscores (starting with a letter or number)');
  }
  const rawBase = String(raw.baseUrl ?? existing?.baseUrl ?? '').trim();
  let parsed;
  try {
    parsed = new URL(rawBase);
  } catch {
    throw providerValidationError('Base URL must be a valid http:// or https:// URL');
  }
  if (!/^https?:$/.test(parsed.protocol) || parsed.username || parsed.password) {
    throw providerValidationError('Base URL must use http:// or https:// and must not contain credentials');
  }
  const next = { name, baseUrl: rawBase.replace(/\/+$/, '') };

  // Key pool. Legacy single bearerToken/apiKey input replaces the pool with one
  // key; bearerTokens replaces it wholesale; addKeys/removeKeyIndexes edit an
  // existing pool in place (the dashboard only ever sees masked previews, so it
  // cannot send full keys back).
  let pool = modeKeyCount(existing) ? [...existing.bearerTokens] : [];
  if (raw.clearBearerToken === true) pool = [];
  if (Array.isArray(raw.removeKeyIndexes)) {
    const drop = new Set(raw.removeKeyIndexes.map(Number).filter((i) => Number.isInteger(i) && i >= 0 && i < pool.length));
    pool = pool.filter((_, i) => !drop.has(i));
  }
  if (Array.isArray(raw.addKeys)) {
    for (const k of raw.addKeys) {
      const v = String(k ?? '').trim();
      if (v && !pool.some((p) => p.toLowerCase() === v.toLowerCase())) pool.push(v);
    }
  }
  if (has('bearerTokens')) pool = normalizeTokens(raw.bearerTokens);
  const tokenInput = has('bearerToken') ? raw.bearerToken : raw.apiKey;
  if (typeof tokenInput === 'string' && tokenInput.trim()) pool = [tokenInput.trim()];
  // Resolve the runtime pool (empty = keyless, client header is forwarded).
  next.bearerTokens = pool;
  next.bearerToken = pool[0] || '';
  // Rotation strategy is only meaningful for multi-key pools.
  if (has('keyStrategy')) {
    const s = String(raw.keyStrategy ?? '').trim();
    if (s && !KEY_STRATEGIES.has(s)) throw providerValidationError(`keyStrategy must be one of: ${[...KEY_STRATEGIES].join(', ')}`);
    if (s) next.keyStrategy = s;
  }
  const stickyLimit = has('stickyRoundRobinLimit') ? Number(raw.stickyRoundRobinLimit) : existing?.stickyRoundRobinLimit;
  if (Number.isInteger(stickyLimit) && stickyLimit > 0) next.stickyRoundRobinLimit = stickyLimit;

  const model = has('model') ? String(raw.model ?? '').trim() : existing?.model || '';
  if (model) next.model = model;

  for (const key of ['userAgent', 'originator', 'version']) {
    const value = has(key) ? String(raw[key] ?? '').trim() : (existing?.[key] || '');
    if (value) next[key] = value;
  }

  const aliases = normalizeAliases(has('modelAliases') ? raw.modelAliases : existing?.modelAliases);
  if (Object.keys(aliases).length) next.modelAliases = aliases;

  const blocked = normalizeModelList(has('blockedModels') ? raw.blockedModels : existing?.blockedModels);
  if (blocked.length) next.blockedModels = blocked;

  const allowed = normalizeModelList(has('allowedModels') ? raw.allowedModels : existing?.allowedModels);
  if (allowed.length) next.allowedModels = allowed;

  // Provider-level kill switch: explicit body value wins, then existing state,
  // then enabled by default (absent = enabled, same as config.json).
  next.enabled = has('enabled') ? raw.enabled !== false : (existing ? isEnabled(existing) : true);

  const effectiveBlocked = normalizeModelList([...(cfg.globalBlockedModels || []), ...(next.blockedModels || [])]);
  for (const m of next.allowedModels || []) {
    const hit = findModelRule(effectiveBlocked, m);
    if (hit) throw providerValidationError(`Model "${m}" cannot be whitelisted because it is also blocked (rule: ${hit})`);
  }
  if (next.model) {
    const hit = findModelRule(effectiveBlocked, next.model);
    if (hit) throw providerValidationError(`Fixed model "${next.model}" is blocked (rule: ${hit})`);
  }
  for (const [from, to] of Object.entries(next.modelAliases || {})) {
    const hit = findModelRule(effectiveBlocked, to);
    if (hit) throw providerValidationError(`Alias "${from}" targets blocked model "${to}" (rule: ${hit})`);
  }
  return next;
}

/** Persist current runtime providers + defaultMode into config.json. */
function persistRuntimeConfig(compaction = cfg.compaction) {
  const filePath = cfg.configPath;
  if (!filePath) throw new Error('no config path available');
  let raw = {};
  try {
    raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (e) {
    // Never log e.message here: JSON.parse errors can include a snippet of the
    // input, which may contain API keys. Log only a non-sensitive error class.
    if (e.code !== 'ENOENT') logEvent({ event: 'config_read_warning', code: e.code || e.name || 'parse_error' });
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) raw = {};
  const next = { ...raw };
  if (next.host === undefined) next.host = cfg.host;
  if (next.port === undefined) next.port = cfg.port;
  if (next.blockedModels === undefined && process.env.CHATFLOWAI_GLOBAL_BLOCKED_MODELS === undefined) {
    next.blockedModels = [...(cfg.globalBlockedModels || [])];
  }
  next.compaction = { ...DEFAULTS.compaction, ...compaction };
  next.defaultMode = defaultModeName;
  next.modes = cfg.upstreams.map(modeToDisk);
  delete next.upstreams;
  delete next.upstream;
  delete next.activeUpstream;
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  // Write a private sibling temp file then replace config.json so a crash or
  // disk error never leaves a half-written config.
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.${process.pid}.tmp`);
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(next, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    try {
      fs.chmodSync(tmpPath, 0o600);
    } catch {}
    fs.renameSync(tmpPath, filePath);
  } catch (e) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {}
    throw e;
  }
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {}
}

// ---------------------------------------------------------------------------
// Logging
// ---------------------------------------------------------------------------
try {
  // Simple size-based rotation at startup (keep one previous log).
  const st = fs.statSync(cfg.logPath);
  if (st.size > 5 * 1024 * 1024) fs.renameSync(cfg.logPath, `${cfg.logPath}.1`);
} catch {
  /* no existing log */
}

function logEvent(obj) {
  try {
    fs.appendFileSync(cfg.logPath, JSON.stringify({ ts: new Date().toISOString(), ...obj }) + '\n');
  } catch {
    /* logging must never take the proxy down */
  }
}

// ---------------------------------------------------------------------------
// Small utilities
// ---------------------------------------------------------------------------
const nowMs = () => Number(process.hrtime.bigint()) / 1e6;
const sleep = (ms, signal) =>
  new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      resolve();
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });

function linkAbort(parent, child) {
  if (!parent) return () => {};
  if (parent.aborted) {
    child.abort(parent.reason);
    return () => {};
  }
  const onAbort = () => child.abort(parent.reason);
  parent.addEventListener('abort', onAbort, { once: true });
  return () => parent.removeEventListener('abort', onAbort);
}

function parseRetryAfter(value) {
  if (!value) return null;
  const v = String(value).trim();
  if (/^\d+(\.\d+)?$/.test(v)) return Math.round(Number(v) * 1000);
  const d = Date.parse(v);
  if (!Number.isNaN(d)) return Math.max(0, d - Date.now());
  return null;
}

function backoffDelay(retryNumber, retryAfterHeader) {
  const ra = parseRetryAfter(retryAfterHeader);
  if (ra != null && ra > 0) return Math.min(ra, cfg.retryAfterMaxMs);
  const exp = Math.min(cfg.backoffMaxMs, cfg.backoffInitialMs * 2 ** Math.max(0, retryNumber - 1));
  const jitter = 1 + (Math.random() * 2 - 1) * cfg.backoffJitter;
  return Math.max(50, Math.round(exp * jitter));
}

function isRetryableStatus(status) {
  return status >= 500 || cfg.retryStatusSet.has(status);
}

/**
 * Return the matched persistent error code (if any). Hard failures override
 * HTTP-status retryability: a 503 service_paused or 502 upstream_unauthorized
 * will not succeed on the same upstream by retrying, so it must be surfaced
 * for failover immediately.
 */
function nonRetryableCode(err, fallbackText = '') {
  const code = String(err?.code ?? '').trim().toLowerCase();
  const type = String(err?.type ?? '').trim().toLowerCase();
  const direct = [code, type].find((c) => c && cfg.nonRetryableCodeSet.has(c));
  if (direct) return direct;
  const hay = `${code} ${type} ${String(err?.message ?? '')} ${fallbackText ?? ''}`.toLowerCase();
  for (const c of cfg.nonRetryableCodeSet) {
    if (c && hay.includes(c)) return c;
  }
  return '';
}

/**
 * Decide whether another transient retry is allowed by the finite retry
 * budget. `nextDelayMs` is the planned backoff before the next attempt; if
 * waiting that long would cross retryBudgetMs, do not start the retry.
 * Returns '' when allowed, otherwise the stop reason.
 */
function retryBudgetStop(stats, retriesUsed, nextDelayMs = 0) {
  if (retriesUsed >= cfg.maxRetries) return 'max_retries';
  if (cfg.retryBudgetMs > 0 && nowMs() - stats.t0 + Math.max(0, nextDelayMs) >= cfg.retryBudgetMs) {
    return 'retry_budget';
  }
  return '';
}

/**
 * A rate limit (429 / rate_limit_exceeded) is time-based and clears on the
 * same upstream. Ending the client stream on it makes Codex report a
 * disconnected turn, forcing a manual "continue". So rate limits get a
 * patient tail after the fast-fail budget: heartbeats keep the stream alive
 * and retries continue up to rateLimitPatientMs. Hard failures and 5xx are
 * unaffected and still surface so an outer router fails over immediately.
 */
function isRateLimitFailure(parsed = null, status = 0, text = '') {
  if (status === 429) return true;
  const code = String(parsed?.code ?? '').toLowerCase();
  const kind = String(parsed?.type ?? '').toLowerCase();
  if (code === 'rate_limit_exceeded' || code === 'rate_limit_error' || code === 'too_many_requests') return true;
  if (kind === 'rate_limit_exceeded' || kind === 'rate_limit_error') return true;
  return /rate.?limit|too many requests|per-minute limit|requests per minute/i.test(`${parsed?.message ?? ''} ${text ?? ''}`);
}

// Rate-limit patient tail: after the fast-fail budget is spent on a rate
// limit, keep retrying while within rateLimitPatientMs. Shared by the
// streaming and non-streaming relay paths so a 429 does not end the turn.
function rateLimitPatientAllows(stats) {
  return cfg.rateLimitPatientMs > 0 && nowMs() - stats.t0 < cfg.rateLimitPatientMs;
}

// A rate limit clears on its own. Once the fast-fail budget is spent, extend
// it up to rateLimitPatientMs so a 429 does not end the caller's turn.
// Non-rate-limit failures keep the strict budget so outer routers still fail
// over on 5xx. Returns '' to keep retrying, or the original stop reason.
function patientBudgetStop(stats, up, budgetStop, rateLimited, attempt, status, code, reason, waitMs) {
  if (!budgetStop || !rateLimited || !rateLimitPatientAllows(stats)) return budgetStop;
  logEvent({ id: stats.id, event: 'retry_patient', attempt, mode: up.name, model: stats.upstreamModel || stats.model, status, code: String(code || ''), reason: String(reason || '').slice(0, 120), waitMs: Math.round(waitMs), elapsedMs: Math.round(nowMs() - stats.t0) });
  return '';
}

/**
 * Inspect an error object / error body text and decide whether it describes a
 * transient overload condition worth retrying.
 */
function classifyError(err, fallbackText = '') {
  const code = String(err?.code ?? '').toLowerCase();
  const type = String(err?.type ?? '').toLowerCase();
  const msg = String(err?.message ?? fallbackText ?? '').toLowerCase();
  const hay = `${code} ${type} ${msg}`;
  if (isTurnLimitError(hay)) return { retryable: false, turnLimit: true, detail: 'session_turn_limit_exceeded' };
  const hard = nonRetryableCode(err, fallbackText);
  if (hard) return { retryable: false, hard: true, detail: hard };
  const hit = [...cfg.retryCodes].some((c) => hay.includes(c));
  if (hit) return { retryable: true, detail: code || type || 'transient' };
  if (/overload|rate.?limit|too many|queue.?full|temporar|try again|timed? ?out|capacity|unavailable|internal error|server error|bad gateway/.test(hay)) {
    return { retryable: true, detail: code || type || 'transient' };
  }
  if (code || type) return { retryable: false, detail: code || type };
  return { retryable: true, detail: 'unknown-error' }; // bare error event: assume transient
}

/**
 * Strict code-based check for non-2xx HTTP error bodies: only retry when the
 * gateway's error code/type is a known transient one. Free-text matching is
 * deliberately NOT used here, so a 404/400 body that happens to say
 * "try again" or "not found" can never trap the proxy in a retry loop.
 */
function isRetryableErrorCode(err) {
  const code = String(err?.code ?? '').toLowerCase();
  const type = String(err?.type ?? '').toLowerCase();
  return (!!code && cfg.retryCodes.has(code)) || (!!type && cfg.retryCodes.has(type));
}

function parseErrorBody(text) {
  try {
    const j = JSON.parse(text);
    const err = j?.error ?? j;
    return { error: err, code: String(err?.code ?? ''), type: String(err?.type ?? ''), message: String(err?.message ?? '') };
  } catch {
    return { error: null, code: '', type: '', message: String(text || '').slice(0, 300) };
  }
}

function isTurnLimitError(text) {
  return /session_turn_limit_exceeded|\b\d+\s*model\s*turns\b|\d+\s*轮|(?:session|会话)[^\r\n]{0,40}达到上限/i.test(String(text || ''));
}

async function compactRequestBuffer(bodyBuf, upstream, reason, signal, req, keyInfo = {}) {
  if (!cfg.compaction.enabled || req.method !== 'POST' || !/^\/v1\/(responses|chat\/completions)(?:\?|$)/.test(req.url)) return null;
  let body;
  try { body = JSON.parse(bodyBuf.toString('utf8')); } catch { return null; }
  if (!body || Array.isArray(body) || typeof body.model !== 'string') return null;
  const forwarded = buildUpstreamHeaders(req, 1, upstream, keyInfo.attempt ?? 1, keyInfo.keyStart ?? 0);
  const headers = { accept: 'text/event-stream', 'content-type': 'application/json' };
  for (const name of ['authorization', 'api-key', 'x-api-key', 'openai-organization', 'openai-project', 'user-agent', 'originator', 'version']) {
    if (forwarded[name]) headers[name] = forwarded[name];
  }
  return compactBody(body, {
    settings: cfg.compaction, bodyBuf, signal, headers,
    target: buildTargetUrl('/v1/responses', upstream),
  }, reason);
}

function summarizeErrorText(status, text) {
  const p = parseErrorBody(text);
  return `${status}${p.code ? `:${p.code}` : ''}`;
}

// ---------------------------------------------------------------------------
// Request / response header handling
// ---------------------------------------------------------------------------
const SKIP_REQUEST_HEADERS = new Set([
  'host',
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'content-length',
  'accept-encoding',
  'expect',
]);

function buildUpstreamHeaders(req, bodyLen, upstream, attempt = 1, keyStart = 0) {
  const out = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (SKIP_REQUEST_HEADERS.has(k.toLowerCase())) continue;
    out[k] = Array.isArray(v) ? v.join(', ') : v;
  }
  const token = pickKey(upstream, attempt, keyStart);
  if (token) {
    // Upstream-specific key: Codex only needs a placeholder bearer token to
    // talk to this local proxy; the real credential is injected per upstream,
    // rotating across the pool on retries for multi-key providers.
    for (const k of Object.keys(out)) if (k.toLowerCase() === 'authorization') delete out[k];
    out.authorization = `Bearer ${token}`;
  }
  const userAgent = String(upstream?.userAgent ?? cfg.userAgent ?? '').trim();
  if (userAgent) out['user-agent'] = userAgent;
  const originator = String(upstream?.originator ?? cfg.originator ?? '').trim();
  const version = String(upstream?.version ?? cfg.version ?? '').trim();
  if (originator) out.originator = originator;
  if (version) out.version = version;
  if (bodyLen > 0 && !out['content-type'] && !out['Content-Type']) out['content-type'] = 'application/json';
  return out;
}

function buildTargetUrl(reqUrl, upstream) {
  const qIdx = reqUrl.indexOf('?');
  let p = qIdx >= 0 ? reqUrl.slice(0, qIdx) : reqUrl;
  const q = qIdx >= 0 ? reqUrl.slice(qIdx) : '';
  const base = upstream.baseUrl;
  // Codex targets http://127.0.0.1:8787/v1/responses; upstream already ends in /v1.
  if (/\/v1$/.test(base) && (p === '/v1' || p.startsWith('/v1/'))) {
    p = p.slice(3) || '/';
  }
  return `${base}${p.startsWith('/') ? '' : '/'}${p}${q}`;
}

/**
 * Rewrite the top-level "model" field of a JSON request body to the mode's
 * configured model. Returns {buf, model} on success, or null when the body is
 * not JSON / carries no string model (body is then forwarded unchanged).
 */
function rewriteBodyModel(bodyBuf, model) {
  let j;
  try {
    j = JSON.parse(bodyBuf.toString('utf8'));
  } catch {
    return null;
  }
  if (!j || typeof j !== 'object' || Array.isArray(j) || typeof j.model !== 'string') return null;
  if (j.model === model) return { buf: bodyBuf, model };
  j.model = model;
  return { buf: Buffer.from(JSON.stringify(j)), model };
}

const SSE_HEADERS_BASE = {
  'Content-Type': 'text/event-stream; charset=utf-8',
  'Cache-Control': 'no-cache, no-transform',
  Connection: 'keep-alive',
  'X-Accel-Buffering': 'no',
};

function sendJson(res, status, obj) {
  if (res.headersSent) {
    res.end();
    return;
  }
  const body = Buffer.from(JSON.stringify(obj));
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': body.length });
  res.end(body);
}

function sendCompactionFailure(res, stats, error) {
  if (error?.code !== 'relay_context_too_large') return false;
  stats.outcome = 'compaction_rejected';
  stats.error = error.code;
  stats.httpStatusToClient = res.headersSent ? 200 : 413;
  const payload = { code: error.code, message: error.message };
  if (!res.destroyed) {
    if (res.headersSent) res.end(`event: error\ndata: ${JSON.stringify({ type: 'error', ...payload })}\n\n`);
    else sendJson(res, 413, { error: { type: 'invalid_request_error', ...payload } });
  }
  return true;
}

async function readRequestBody(req, maxBytes) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) {
      const err = new Error('request body too large');
      err.code = 'BODY_TOO_LARGE';
      throw err;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

// ---------------------------------------------------------------------------
// SSE parsing (incremental, works on decoded text)
// ---------------------------------------------------------------------------
const SSE_SEP = /\r?\n\r?\n/;

/**
 * Accumulates decoded text and yields complete raw SSE event blocks
 * (including their trailing blank line).
 */
class SseScanner {
  constructor(initial = '') {
    this.buf = initial;
  }
  /** @returns {string[]} complete raw event blocks */
  push(text) {
    this.buf += text;
    const events = [];
    for (;;) {
      const m = SSE_SEP.exec(this.buf);
      if (!m) break;
      const end = m.index + m[0].length;
      events.push(this.buf.slice(0, end));
      this.buf = this.buf.slice(end);
    }
    return events;
  }
}

function parseSseEvent(raw) {
  let type = '';
  const dataLines = [];
  for (const line of raw.split(/\r?\n/)) {
    if (line.startsWith(':')) continue;
    if (line.startsWith('event:')) type = line.slice(6).trim();
    else if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''));
  }
  const dataText = dataLines.join('\n');
  let json = null;
  if (dataText && dataText !== '[DONE]') {
    try {
      json = JSON.parse(dataText);
    } catch {
      /* non-JSON data line */
    }
  }
  if (!type && json && typeof json.type === 'string') type = json.type;
  if (!type && dataText === '[DONE]') type = '[DONE]';
  return { type, json, dataText };
}

/**
 * Pure prelude events carry no generated content yet. Everything else
 * (deltas, *.done, completed/incomplete/failed/error) is a commit point.
 */
function isPreludeEvent(type) {
  if (!type) return true; // comment / keepalive / empty
  if (
    type === 'response.created' ||
    type === 'response.in_progress' ||
    type === 'response.queued' ||
    type === 'response.metadata'
  ) {
    return true;
  }
  if (type.startsWith('response.') && type.endsWith('.added')) return true;
  return false;
}

const TERMINAL_TYPES = new Set(['response.completed', 'response.incomplete', 'response.failed', 'response.cancelled', 'error', '[DONE]']);

function isTerminalEvent(type) {
  return TERMINAL_TYPES.has(type) || (!!type && type.endsWith('.completed'));
}

/** For terminal failure events arriving before any content, decide retry vs relay. */
function failureEventInfo(ev) {
  if (ev.type !== 'error' && ev.type !== 'response.failed') return null;
  const j = ev.json || {};
  const err = j.error && typeof j.error === 'object' ? j.error : j.response?.error || { message: j.message, code: j.code, type: j.type };
  const c = classifyError(err, ev.dataText);
  return { retryable: c.retryable, turnLimit: !!c.turnLimit, detail: c.detail || ev.type, error: err };
}

// ---------------------------------------------------------------------------
// Upstream attempt helpers
// ---------------------------------------------------------------------------
class AttemptError extends Error {
  constructor(message, { retryable = true, status = 0, text = '', code = '' } = {}) {
    super(message);
    this.retryable = retryable;
    this.status = status;
    this.text = text;
    this.code = code;
  }
}

async function drainSmall(upstreamRes, limit = 16384) {
  try {
    const buf = await upstreamRes.arrayBuffer();
    return Buffer.from(buf.slice(0, limit)).toString('utf8').slice(0, limit);
  } catch {
    return '';
  }
}

function makeRequestAbort(ctx) {
  const ac = new AbortController();
  const unlink = linkAbort(ctx.clientAbort.signal, ac);
  return { ac, unlink };
}

function parseStreamFlag(method, pathname, bodyBuf) {
  if (method !== 'POST' || !bodyBuf?.length) return { isStreaming: false, model: '', isJson: false };
  try {
    const j = JSON.parse(bodyBuf.toString('utf8'));
    const isJson = !!j && typeof j === 'object' && !Array.isArray(j);
    return { isStreaming: j?.stream === true, model: isJson && typeof j.model === 'string' ? j.model : '', isJson };
  } catch {
    return { isStreaming: false, model: '', isJson: false };
  }
}

// ---------------------------------------------------------------------------
// Streaming proxy (SSE)
// ---------------------------------------------------------------------------
async function relayStreaming(ctx, req, res, bodyBuf) {
  const { stats, clientAbort, mode: up } = ctx;
  let clientHeadSent = false;
  let committed = false;
  let finished = false;
  let lastFailure = 'starting';
  let heartbeatTimer = null;
  let graceTimer = null;
  let attempt = 0;
  let terminalSeen = false;
  let terminalType = '';
  let compacted = false;
  let transientRetries = 0;
  let bytesToClient = 0;

  const method = req.method || 'POST';

  function clientGone() {
    return clientAbort.signal.aborted || res.destroyed;
  }

  function writeClient(s) {
    if (finished || clientGone()) return;
    bytesToClient += Buffer.byteLength(s);
    try {
      res.write(s);
    } catch {
      /* handled by close event */
    }
  }

  function startHeartbeat() {
    if (heartbeatTimer) return;
    heartbeatTimer = setInterval(() => {
      if (finished || committed || clientGone()) return;
      const elapsed = ((nowMs() - stats.t0) / 1000).toFixed(1);
      writeClient(`: chatflowai-proxy waiting for upstream (attempt ${attempt}, elapsed ${elapsed}s)\n\n`);
    }, cfg.heartbeatIntervalMs);
    heartbeatTimer.unref?.();
  }

  function stopHeartbeat() {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  }

  function openSseHeaders(upstreamRes) {
    if (clientHeadSent || res.headersSent) {
      clientHeadSent = true;
      return;
    }
    const headers = { ...SSE_HEADERS_BASE, 'X-ChatFlowAI-Proxy': 'chatflowai-retry-proxy' };
    const turnState = upstreamRes?.headers?.get('x-codex-turn-state');
    if (turnState) headers['x-codex-turn-state'] = turnState;
    try {
      res.writeHead(200, headers);
      res.flushHeaders?.();
      res.socket?.setNoDelay?.(true);
    } catch {
      /* client gone */
    }
    clientHeadSent = true;
    stats.tHeaders = nowMs() - stats.t0;
  }

  function enterEarlySse(reason) {
    if (clientHeadSent || committed) return;
    lastFailure = reason || lastFailure;
    openSseHeaders(null);
    writeClient(`: chatflowai-proxy queued: upstream is busy, retrying automatically (attempt ${attempt})\n\n`);
    startHeartbeat();
  }

  // Emit a terminal error as a committed 200 SSE error event. Outer routers
  // (9Router) peek at the SSE stream and fail over as soon as they see an
  // empty/error stream; returning a raw 502/503 status instead would trigger
  // 9Router's fetch-layer status retries (3x with 3s/2s sleeps) before combo
  // failover even starts.
  function emitSseError(code, message, status = 0) {
    openSseHeaders(null);
    const payload = JSON.stringify({
      type: 'error',
      error: {
        type: 'upstream_error',
        code: code || (status ? `http_${status}` : 'upstream_error'),
        message: message || 'upstream request failed',
        ...(status ? { status } : {}),
      },
    });
    writeClient(`event: error\ndata: ${payload}\n\n`);
    try {
      res.end();
    } catch {}
    stats.httpStatusToClient = res.statusCode || 200;
  }

  // If upstream is slow to answer the very first attempt, still open the
  // client SSE stream early so Codex cannot hit a first-byte timeout.
  if (cfg.earlyHeadersGraceMs > 0) {
    graceTimer = setTimeout(() => {
      graceTimer = null;
      if (!committed && !clientHeadSent && !finished) enterEarlySse('awaiting upstream response');
    }, cfg.earlyHeadersGraceMs);
    graceTimer.unref?.();
  }

  function cleanup() {
    stopHeartbeat();
    if (graceTimer) {
      clearTimeout(graceTimer);
      graceTimer = null;
    }
  }

  // Surface the final transient failure once the retry budget is exhausted.
  // Always emit a committed 200 SSE error event: 9Router's peek sees zero
  // content and immediately falls through to the next combo candidate.
  function endStreamingExhausted({ stopReason, status = 0, parsed = null, text = '', networkReason = '', code: forcedCode = '' }) {
    stats.retryStopReason = stopReason;
    stats.outcome = 'retry_budget_exhausted';
    const hasHttpFailure = status >= 400;
    const code = forcedCode || parsed?.code || parsed?.type || (hasHttpFailure ? `http_${status}` : 'retry_budget_exhausted');
    const message = parsed?.message || networkReason || text || (status ? `upstream returned HTTP ${status}` : 'upstream request failed');
    emitSseError(code, `${message} (retry budget exhausted: ${stopReason})`, status || 0);
    stats.bytesToClient = bytesToClient;
    finished = true;
    cleanup();
  }

  // Make sure cleanup happens if the client goes away.
  const onClose = () => {
    if (!res.writableEnded) {
      finished = true;
      cleanup();
    }
  };
  res.on('close', onClose);

  try {
    while (!clientGone()) {
      attempt++;
      stats.attempts = attempt;
      stats.keyIndex = keyIndexOf(up, attempt, stats.keyStart);
      stats.mode = up.name;
      stats.upstream = up.name;
      const target = buildTargetUrl(req.url, up);
      const upstreamHeaders = buildUpstreamHeaders(req, bodyBuf.length, up, attempt, stats.keyStart);
      const tAttempt = nowMs();
      const { ac, unlink } = makeRequestAbort(ctx);
      const headerTimer = setTimeout(() => {
        ac.abort(new Error(`header timeout after ${cfg.headerTimeoutMs}ms`));
      }, cfg.headerTimeoutMs);
      headerTimer.unref?.();

      let upstreamRes;
      try {
        upstreamRes = await fetch(target, {
          method,
          headers: upstreamHeaders,
          body: bodyBuf.length ? bodyBuf : undefined,
          signal: ac.signal,
          redirect: 'manual',
        });
      } catch (e) {
        clearTimeout(headerTimer);
        unlink();
        if (clientGone()) break;
        const code = e?.cause?.code || e?.code || e?.name || 'fetch_error';
        const msg = e?.cause?.message || e?.message || String(e);
        lastFailure = `network error ${code}`;
        stats.statuses.push(`ERR:${code}`);
        const delay = backoffDelay(stats.retries + 1);
        const budgetStop = retryBudgetStop(stats, transientRetries, delay);
        if (budgetStop) {
          logEvent({ id: stats.id, event: 'retry_exhausted', attempt, mode: up.name, model: stats.model, reason: lastFailure, detail: msg.slice(0, 160), stop: budgetStop, retries: stats.retries, elapsedMs: Math.round(nowMs() - stats.t0) });
          endStreamingExhausted({ stopReason: budgetStop, networkReason: lastFailure });
          return;
        }
        logEvent({ id: stats.id, event: 'retry', attempt, mode: up.name, model: stats.model, reason: lastFailure, detail: msg.slice(0, 160), ms: Math.round(nowMs() - tAttempt) });
        enterEarlySse(lastFailure);
        await sleep(delay, clientAbort.signal);
        stats.retries++;
        transientRetries++;
        continue;
      }
      clearTimeout(headerTimer);

      const status = upstreamRes.status;
      if (stats.headerMs == null) stats.headerMs = nowMs() - stats.t0;
      stats.lastAttemptHeaderMs = nowMs() - tAttempt;

      if (status < 200 || status >= 300) {
        const text = await drainSmall(upstreamRes);
        unlink();
        if (clientGone()) break;
        const parsed = parseErrorBody(text);
        const code = parsed.code || parsed.type || '';
        stats.statuses.push(summarizeErrorText(status, text));

        const turnLimit = isTurnLimitError(`${code} ${parsed.message}`);
        if (!compacted && turnLimit) {
          const compactedBody = await compactRequestBuffer(bodyBuf, up, 'turn-limit', clientAbort.signal, req, { attempt, keyStart: stats.keyStart });
          if (compactedBody) {
            bodyBuf = compactedBody;
            compacted = true;
            stats.retries++;
            stats.compaction = 'turn-limit';
            logEvent({ id: stats.id, event: 'compaction', reason: 'turn-limit', mode: up.name });
            continue;
          }
        }

        const hardCode = nonRetryableCode(parsed.error, text);
        const retryable = !turnLimit && !hardCode && (isRetryableStatus(status) || isRetryableErrorCode(parsed.error));
        if (retryable) {
          const retryAfter = upstreamRes.headers.get('retry-after');
          lastFailure = summarizeErrorText(status, text) + (parsed.message ? ` "${parsed.message.slice(0, 80)}"` : '');
          const rateLimited = isRateLimitFailure(parsed, status, text);
          const delay = backoffDelay(stats.retries + 1, retryAfter);
          const budgetStop = patientBudgetStop(stats, up, retryBudgetStop(stats, transientRetries, delay), rateLimited, attempt, status, code, parsed.message, delay);
          if (budgetStop) {
            logEvent({ id: stats.id, event: 'retry_exhausted', attempt, mode: up.name, model: stats.upstreamModel || stats.model, status, code, reason: parsed.message.slice(0, 120), stop: budgetStop, retries: stats.retries, elapsedMs: Math.round(nowMs() - stats.t0) });
            endStreamingExhausted({ stopReason: budgetStop, status, parsed, text });
            return;
          }
          logEvent({ id: stats.id, event: 'retry', attempt, mode: up.name, model: stats.upstreamModel || stats.model, status, code, reason: parsed.message.slice(0, 120), ms: Math.round(nowMs() - tAttempt) });
          enterEarlySse(lastFailure);
          await sleep(delay, clientAbort.signal);
          stats.retries++;
          transientRetries++;
          continue;
        }
        if (hardCode) {
          logEvent({ id: stats.id, event: 'hard_failure_relayed', attempt, mode: up.name, model: stats.upstreamModel || stats.model, status, code: hardCode, reason: parsed.message.slice(0, 120), ms: Math.round(nowMs() - tAttempt) });
        }

        // Non-retryable (e.g. 400/401/403/404/422 or persistent hard 5xx).
        // 4xx statuses are relayed verbatim while no stream is committed so
        // the caller/router can see the real client error; 5xx failures and
        // anything after commit become an SSE error event inside a 200 stream
        // so 9Router fails over immediately instead of status-retrying 502/503.
        if (!clientHeadSent && !res.headersSent && status < 500) {
          const outHeaders = { 'Content-Type': upstreamRes.headers.get('content-type') || 'application/json' };
          if (upstreamRes.headers.get('retry-after')) outHeaders['retry-after'] = upstreamRes.headers.get('retry-after');
          try {
            res.writeHead(status, outHeaders);
            res.end(text);
          } catch {
            /* ignore */
          }
          stats.httpStatusToClient = status;
        } else {
          emitSseError(code || `http_${status}`, parsed.message || `upstream returned HTTP ${status}`, status);
        }
        stats.outcome = status >= 400 ? 'upstream_error_relayed' : 'unexpected_status';
        finished = true;
        cleanup();
        return;
      }

      // ---- 2xx upstream response ----------------------------------------
      const contentType = upstreamRes.headers.get('content-type') || '';
      if (!/text\/event-stream/i.test(contentType) || !upstreamRes.body) {
        // Upstream answered 2xx but not SSE (unexpected for stream:true).
        const text = await drainSmall(upstreamRes, 1024 * 1024);
        unlink();
        if (!clientHeadSent) {
          try {
            res.writeHead(status, {
              'Content-Type': contentType || 'application/json',
              'X-ChatFlowAI-Proxy': 'chatflowai-retry-proxy',
            });
            res.end(text);
          } catch {}
        } else {
          const payload = JSON.stringify({ type: 'error', error: { type: 'upstream_error', code: 'non_stream_response', message: `upstream returned non-SSE response (${contentType || 'no content-type'})` } });
          writeClient(`event: error\ndata: ${payload}\n\n`);
          try {
            res.end();
          } catch {}
        }
        stats.outcome = 'non_stream_passthrough';
        finished = true;
        cleanup();
        return;
      }

      // Read the SSE stream. Until commit, buffer decoded text in `preBuf`
      // and scan events; after commit, relay everything live.
      const reader = upstreamRes.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let preBuf = '';
      let scanPos = 0;
      let tailScanner = null;
      let retryThisAttempt = null; // {reason, retryAfter?}
      let stallTimer = null;

      const armStall = () => {
        if (stallTimer) clearTimeout(stallTimer);
        if (committed) return;
        stallTimer = setTimeout(() => {
          try {
            ac.abort(new Error('pre-commit stall timeout'));
          } catch {}
        }, cfg.precommitStallTimeoutMs);
        stallTimer.unref?.();
      };
      armStall();

      const commit = (commitEventStart, commitEventType) => {
        if (committed) return;
        committed = true;
        stats.tFirstContent = nowMs() - stats.t0;
        stats.commitEvent = commitEventType;
        stats.statuses.push(String(status));
        stopHeartbeat();
        if (stallTimer) {
          clearTimeout(stallTimer);
          stallTimer = null;
        }
        openSseHeaders(upstreamRes);
        const flushText = preBuf.slice(0, commitEventStart) + preBuf.slice(commitEventStart);
        // Seed the tail scanner with everything from the commit event onward
        // so terminal events inside the same chunk are still detected.
        tailScanner = new SseScanner(preBuf.slice(commitEventStart));
        for (const evRaw of tailScanner.push('')) {
          const ev = parseSseEvent(evRaw);
          if (isTerminalEvent(ev.type)) {
            terminalSeen = true;
            terminalType = ev.type;
          }
        }
        writeClient(flushText);
        preBuf = '';
        scanPos = 0;
      };

      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          const text = decoder.decode(value, { stream: true });
          if (!text) continue;

          if (committed) {
            writeClient(text);
            for (const evRaw of tailScanner.push(text)) {
              const ev = parseSseEvent(evRaw);
              if (isTerminalEvent(ev.type)) {
                terminalSeen = true;
                terminalType = ev.type;
              }
            }
            continue;
          }

          // pre-commit
          armStall();
          preBuf += text;
          for (;;) {
            SSE_SEP.lastIndex = 0;
            const m = SSE_SEP.exec(preBuf.slice(scanPos));
            if (!m) break;
            const evStart = scanPos;
            const evEnd = scanPos + m.index + m[0].length;
            const evRaw = preBuf.slice(evStart, evEnd);
            scanPos = evEnd;
            const ev = parseSseEvent(evRaw);

            if (ev.type === 'error' || ev.type === 'response.failed') {
              const info = failureEventInfo(ev);
              if (info?.turnLimit && !compacted) {
                clearTimeout(stallTimer);
                const compactedBody = await compactRequestBuffer(bodyBuf, up, 'turn-limit', clientAbort.signal, req, { attempt, keyStart: stats.keyStart });
                if (compactedBody) {
                  bodyBuf = compactedBody;
                  compacted = true;
                  stats.compaction = 'turn-limit';
                  logEvent({ id: stats.id, event: 'compaction', reason: 'turn-limit', mode: up.name });
                  retryThisAttempt = { reason: 'sse turn limit; compacted history', status: 200, code: info.detail, compact: true };
                  break;
                }
              }
              if (info?.retryable) {
                const message = info.error?.message || ev.json?.message || '';
                retryThisAttempt = { reason: `sse ${ev.type} ${info.detail}`, status: 200, code: info.detail, message: String(message).slice(0, 300) };
                break;
              }
            }
            if (!isPreludeEvent(ev.type)) {
              commit(evStart, ev.type);
              break;
            }
          }
          if (retryThisAttempt) break;
        }
      } catch (e) {
        if (e?.code === 'relay_context_too_large') {
          ac.abort();
          unlink();
          throw e;
        }
        if (!committed) {
          if (clientGone()) {
            retryThisAttempt = null;
          } else {
            const code = e?.cause?.code || e?.code || e?.name || 'stream_error';
            retryThisAttempt = { reason: `stream error pre-commit ${code}`, status, code: `stream_${code}`, detail: String(e?.message || e).slice(0, 160) };
          }
        } else {
          // Committed stream broke mid-way: cannot retry without duplicating
          // content, so end the client stream and record it.
          stats.outcome = 'mid_stream_drop';
          stats.error = String(e?.message || e).slice(0, 200);
        }
      } finally {
        if (stallTimer) clearTimeout(stallTimer);
      }

      if (retryThisAttempt) {
        try {
          await reader.cancel();
        } catch {}
        try {
          ac.abort();
        } catch {}
        unlink();
        if (clientGone()) break;
        // If upstream sent only prelude events and the stream ended (done)
        // or stalled/failed, nothing was shown to Codex: retry cleanly.
        lastFailure = retryThisAttempt.reason;
        stats.statuses.push(`${status}:${retryThisAttempt.code || 'retry'}`);
        const retryDelay = backoffDelay(stats.retries + 1, retryThisAttempt.retryAfter);
        if (!retryThisAttempt.compact) {
          const rateLimited = isRateLimitFailure(
            { code: retryThisAttempt.code, message: retryThisAttempt.message },
            retryThisAttempt.status,
            retryThisAttempt.reason,
          );
          const budgetStop = patientBudgetStop(
            stats,
            up,
            retryBudgetStop(stats, transientRetries, retryDelay),
            rateLimited,
            attempt,
            retryThisAttempt.status,
            retryThisAttempt.code,
            retryThisAttempt.message || lastFailure,
            retryDelay,
          );
          if (budgetStop) {
            logEvent({ id: stats.id, event: 'retry_exhausted', attempt, mode: up.name, model: stats.upstreamModel || stats.model, status: retryThisAttempt.status, code: retryThisAttempt.code, reason: lastFailure.slice(0, 120), detail: retryThisAttempt.detail, stop: budgetStop, retries: stats.retries, elapsedMs: Math.round(nowMs() - stats.t0) });
            endStreamingExhausted({
              stopReason: budgetStop,
              code: retryThisAttempt.code || '',
              parsed: retryThisAttempt.code || retryThisAttempt.message
                ? { code: retryThisAttempt.code || '', message: retryThisAttempt.message || '' }
                : null,
              networkReason: lastFailure,
            });
            return;
          }
        }
        logEvent({ id: stats.id, event: 'retry', attempt, mode: up.name, model: stats.upstreamModel || stats.model, status: retryThisAttempt.status, reason: lastFailure, detail: retryThisAttempt.detail, ms: Math.round(nowMs() - tAttempt) });
        enterEarlySse(lastFailure);
        await sleep(retryDelay, clientAbort.signal);
        stats.retries++;
        if (!retryThisAttempt.compact) transientRetries++;
        continue;
      }

      unlink();

      if (!committed) {
        // Upstream closed the SSE stream without ever sending a non-prelude
        // event (only response.created / response.in_progress etc., or nothing).
        try {
          await reader.cancel();
        } catch {}
        if (clientGone()) break;
        lastFailure = 'premature EOF before any content';
        stats.statuses.push(`${status}:empty_stream`);
        const delay = backoffDelay(stats.retries + 1);
        const budgetStop = retryBudgetStop(stats, transientRetries, delay);
        if (budgetStop) {
          logEvent({ id: stats.id, event: 'retry_exhausted', attempt, mode: up.name, model: stats.upstreamModel || stats.model, status, code: 'empty_stream', reason: lastFailure, stop: budgetStop, retries: stats.retries, elapsedMs: Math.round(nowMs() - stats.t0) });
          endStreamingExhausted({ stopReason: budgetStop, code: 'empty_stream', networkReason: lastFailure });
          return;
        }
        logEvent({ id: stats.id, event: 'retry', attempt, mode: up.name, model: stats.upstreamModel || stats.model, status, reason: lastFailure, ms: Math.round(nowMs() - tAttempt) });
        enterEarlySse(lastFailure);
        await sleep(delay, clientAbort.signal);
        stats.retries++;
        transientRetries++;
        continue;
      }

      // Committed stream reached EOF.
      if (terminalSeen) {
        stats.outcome = terminalType === 'response.failed' || terminalType === 'error' ? 'upstream_failed_event' : 'ok';
        stats.terminal = terminalType;
      } else {
        stats.outcome = 'mid_stream_drop_no_terminal';
      }
      stats.httpStatusToClient = 200;
      stats.bytesToClient = bytesToClient;
      try {
        res.end();
      } catch {}
      finished = true;
      cleanup();
      return;
    }
    // client gone
    stats.outcome = stats.outcome || 'client_disconnected';
  } catch (e) {
    if (sendCompactionFailure(res, stats, e)) return;
    stats.outcome = 'proxy_error';
    stats.error = String(e?.stack || e).slice(0, 500);
    if (!res.headersSent && !res.destroyed) {
      sendJson(res, 502, { error: { message: 'chatflowai proxy error', type: 'proxy_error' } });
    } else {
      try {
        res.end();
      } catch {}
    }
  } finally {
    finished = true;
    cleanup();
    res.off('close', onClose);
  }
}

// ---------------------------------------------------------------------------
// Buffered proxy (non-streaming requests, /models, etc.)
// ---------------------------------------------------------------------------
async function relayBuffered(ctx, req, res, bodyBuf) {
  const { stats, clientAbort, mode: up } = ctx;
  const method = req.method || 'GET';
  const target = buildTargetUrl(req.url, up);
  let lastErrorText = '';
  let compacted = false;
  let transientRetries = 0;

  function sendBufferedExhausted({ stopReason, status = 0, text = '', parsed = null, contentType = '', retryAfter = '', networkReason = '' }) {
    stats.retryStopReason = stopReason;
    stats.outcome = 'retry_budget_exhausted';
    if (status >= 400) {
      const outHeaders = {
        'Content-Type': contentType || 'application/json',
        'X-ChatFlowAI-Proxy': 'chatflowai-retry-proxy',
      };
      if (retryAfter) outHeaders['retry-after'] = retryAfter;
      const payload = text || JSON.stringify({ error: { type: 'upstream_error', code: parsed?.code || `http_${status}`, message: parsed?.message || `upstream returned HTTP ${status}` } });
      try {
        res.writeHead(status, outHeaders);
        res.end(payload);
      } catch {}
      stats.httpStatusToClient = status;
      stats.bytesToClient = Buffer.byteLength(payload);
      return;
    }
    const message = networkReason || parsed?.message || text || 'upstream request failed';
    const payload = JSON.stringify({
      error: {
        type: 'upstream_error',
        code: parsed?.code || parsed?.type || 'retry_budget_exhausted',
        message: `${message} (retry budget exhausted: ${stopReason})`,
      },
    });
    try {
      res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8', 'X-ChatFlowAI-Proxy': 'chatflowai-retry-proxy' });
      res.end(payload);
    } catch {}
    stats.httpStatusToClient = 502;
    stats.bytesToClient = Buffer.byteLength(payload);
  }

  try {
    while (!clientAbort.signal.aborted) {
      stats.attempts++;
      stats.keyIndex = keyIndexOf(up, stats.attempts, stats.keyStart);
      stats.mode = up.name;
      stats.upstream = up.name;
      const attempt = stats.attempts;
      const upstreamHeaders = buildUpstreamHeaders(req, bodyBuf.length, up, attempt, stats.keyStart);
      const tAttempt = nowMs();
      const { ac, unlink } = makeRequestAbort(ctx);
      const headerTimer = setTimeout(() => ac.abort(new Error(`header timeout after ${cfg.headerTimeoutMs}ms`)), cfg.headerTimeoutMs);
      headerTimer.unref?.();

      let upstreamRes;
      try {
        upstreamRes = await fetch(target, {
          method,
          headers: upstreamHeaders,
          body: bodyBuf.length ? bodyBuf : undefined,
          signal: ac.signal,
          redirect: 'manual',
        });
      } catch (e) {
        clearTimeout(headerTimer);
        unlink();
        if (clientAbort.signal.aborted) break;
        const code = e?.cause?.code || e?.code || e?.name || 'fetch_error';
        lastErrorText = `network error ${code}`;
        stats.statuses.push(`ERR:${code}`);
        const delay = backoffDelay(stats.retries + 1);
        const budgetStop = retryBudgetStop(stats, transientRetries, delay);
        if (budgetStop) {
          logEvent({ id: stats.id, event: 'retry_exhausted', attempt, mode: up.name, model: stats.upstreamModel || stats.model, reason: lastErrorText, stop: budgetStop, retries: stats.retries, elapsedMs: Math.round(nowMs() - stats.t0) });
          sendBufferedExhausted({ stopReason: budgetStop, networkReason: lastErrorText });
          return;
        }
        logEvent({ id: stats.id, event: 'retry', attempt, mode: up.name, model: stats.upstreamModel || stats.model, reason: lastErrorText, ms: Math.round(nowMs() - tAttempt) });
        await sleep(delay, clientAbort.signal);
        stats.retries++;
        transientRetries++;
        continue;
      }
      clearTimeout(headerTimer);
      if (stats.headerMs == null) stats.headerMs = nowMs() - stats.t0;
      stats.lastAttemptHeaderMs = nowMs() - tAttempt;

      if (upstreamRes.status >= 200 && upstreamRes.status < 300) {
        let buf;
        try {
          buf = Buffer.from(await upstreamRes.arrayBuffer());
        } catch (e) {
          unlink();
          if (clientAbort.signal.aborted) break;
          lastErrorText = `body read error ${e?.code || e?.name || 'error'}`;
          stats.statuses.push('ERR:body_read');
          const delay = backoffDelay(stats.retries + 1);
          const budgetStop = retryBudgetStop(stats, transientRetries, delay);
          if (budgetStop) {
            logEvent({ id: stats.id, event: 'retry_exhausted', attempt, mode: up.name, model: stats.upstreamModel || stats.model, reason: lastErrorText, stop: budgetStop, retries: stats.retries, elapsedMs: Math.round(nowMs() - stats.t0) });
            sendBufferedExhausted({ stopReason: budgetStop, networkReason: lastErrorText });
            return;
          }
          logEvent({ id: stats.id, event: 'retry', attempt, mode: up.name, model: stats.upstreamModel || stats.model, reason: lastErrorText, ms: Math.round(nowMs() - tAttempt) });
          await sleep(delay, clientAbort.signal);
          stats.retries++;
          transientRetries++;
          continue;
        }
        unlink();
        const outHeaders = {
          'Content-Type': upstreamRes.headers.get('content-type') || 'application/json',
          'X-ChatFlowAI-Proxy': 'chatflowai-retry-proxy',
        };
        for (const h of ['x-request-id', 'x-codex-turn-state', 'retry-after']) {
          const v = upstreamRes.headers.get(h);
          if (v) outHeaders[h] = v;
        }
        try {
          res.writeHead(upstreamRes.status, outHeaders);
          res.end(buf);
        } catch {}
        stats.outcome = 'ok';
        stats.httpStatusToClient = upstreamRes.status;
        stats.bytesToClient = buf.length;
        return;
      }

      const text = await drainSmall(upstreamRes, 65536);
      unlink();
      if (clientAbort.signal.aborted) break;
      const parsed = parseErrorBody(text);
      const turnLimit = isTurnLimitError(`${parsed.code} ${parsed.type} ${parsed.message}`);
      if (!compacted && turnLimit) {
        const compactedBody = await compactRequestBuffer(bodyBuf, up, 'turn-limit', clientAbort.signal, req, { attempt, keyStart: stats.keyStart });
        if (compactedBody) {
          bodyBuf = compactedBody;
          compacted = true;
          stats.retries++;
          stats.statuses.push(summarizeErrorText(upstreamRes.status, text));
          stats.compaction = 'turn-limit';
          logEvent({ id: stats.id, event: 'compaction', reason: 'turn-limit', mode: up.name });
          continue;
        }
      }
      const contentType = upstreamRes.headers.get('content-type') || '';
      const retryAfter = upstreamRes.headers.get('retry-after');
      const hardCode = nonRetryableCode(parsed.error, text);
      const retryable = !turnLimit && !hardCode && (isRetryableStatus(upstreamRes.status) || isRetryableErrorCode(parsed.error));
      if (retryable) {
        lastErrorText = summarizeErrorText(upstreamRes.status, text);
        stats.statuses.push(lastErrorText);
        const rateLimited = isRateLimitFailure(parsed, upstreamRes.status, text);
        const delay = backoffDelay(stats.retries + 1, retryAfter);
        const budgetStop = patientBudgetStop(stats, up, retryBudgetStop(stats, transientRetries, delay), rateLimited, attempt, upstreamRes.status, parsed.code, parsed.message, delay);
        if (budgetStop) {
          logEvent({ id: stats.id, event: 'retry_exhausted', attempt, mode: up.name, model: stats.upstreamModel || stats.model, status: upstreamRes.status, code: parsed.code, reason: parsed.message.slice(0, 120), stop: budgetStop, retries: stats.retries, elapsedMs: Math.round(nowMs() - stats.t0) });
          sendBufferedExhausted({
            stopReason: budgetStop,
            status: upstreamRes.status,
            text,
            parsed,
            contentType,
            retryAfter: retryAfter || '',
          });
          return;
        }
        logEvent({ id: stats.id, event: 'retry', attempt, mode: up.name, model: stats.upstreamModel || stats.model, status: upstreamRes.status, reason: lastErrorText, ms: Math.round(nowMs() - tAttempt) });
        await sleep(delay, clientAbort.signal);
        stats.retries++;
        transientRetries++;
        continue;
      }
      if (hardCode) {
        logEvent({ id: stats.id, event: 'hard_failure_relayed', attempt, mode: up.name, model: stats.upstreamModel || stats.model, status: upstreamRes.status, code: hardCode, reason: parsed.message.slice(0, 120), ms: Math.round(nowMs() - tAttempt) });
      }

      // Non-retryable error for the selected mode: relay untouched.
      const outHeaders = {
        'Content-Type': contentType || 'application/json',
        'X-ChatFlowAI-Proxy': 'chatflowai-retry-proxy',
      };
      if (retryAfter) outHeaders['retry-after'] = retryAfter;
      try {
        res.writeHead(upstreamRes.status, outHeaders);
        res.end(text);
      } catch {}
      stats.outcome = 'upstream_error_relayed';
      stats.httpStatusToClient = upstreamRes.status;
      return;
    }
    stats.outcome = stats.outcome || 'client_disconnected';
  } catch (e) {
    if (sendCompactionFailure(res, stats, e)) return;
    stats.outcome = 'proxy_error';
    stats.error = String(e?.stack || e).slice(0, 500);
    sendJson(res, 502, { error: { message: 'chatflowai proxy error', type: 'proxy_error' } });
  }
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------
const counters = {
  startedAt: new Date().toISOString(),
  requests: 0,
  ok: 0,
  retriedRequests: 0,
  retriesTotal: 0,
  errors: 0,
};
let lastSummary = null;

function compactSummary(stats) {
  return {
    id: stats.id,
    ts: new Date().toISOString(),
    method: stats.method,
    path: stats.path,
    model: stats.model || undefined,
    upstreamModel: stats.upstreamModel || undefined,
    mode: stats.mode || undefined,
    upstream: stats.upstream || undefined,
    stream: stats.stream,
    keyIndex: stats.keyIndex >= 0 ? stats.keyIndex : undefined,
    outcome: stats.outcome || 'unknown',
    attempts: stats.attempts,
    retries: stats.retries,
    retryStopReason: stats.retryStopReason,
    compaction: stats.compaction,
    statuses: stats.statuses,
    httpStatusToClient: stats.httpStatusToClient,
    headerMs: stats.headerMs != null ? Math.round(stats.headerMs) : undefined,
    lastAttemptHeaderMs: stats.lastAttemptHeaderMs != null ? Math.round(stats.lastAttemptHeaderMs) : undefined,
    clientHeadersMs: stats.tHeaders != null ? Math.round(stats.tHeaders) : undefined,
    commitEvent: stats.commitEvent,
    firstContentMs: stats.tFirstContent != null ? Math.round(stats.tFirstContent) : undefined,
    totalMs: Math.round(nowMs() - stats.t0),
    bytesToClient: stats.bytesToClient,
    terminal: stats.terminal,
    error: stats.error,
    policyRule: stats.policyRule,
    policyCode: stats.policyCode,
    blockedBy: stats.blockedBy,
    blockReason: stats.blockReason,
  };
}

const server = http.createServer(async (req, res) => {
  const urlPath = (req.url || '/').split('?')[0];
  if (!isAllowedRequestHost(req)) {
    sendJson(res, 403, { error: { type: 'invalid_request_error', message: 'forbidden Host header; open the proxy via 127.0.0.1 or localhost' } });
    return;
  }

  // Local-only endpoints: never forwarded upstream.
  if (req.method === 'GET' && urlPath === '/favicon.ico') {
    res.writeHead(204, { 'Cache-Control': 'public, max-age=86400' });
    res.end();
    return;
  }
  if (req.method === 'GET' && urlPath === '/') {
    const info = publicModeInfo();
    sendJson(res, 200, {
      ok: true,
      name: 'chatflowai-proxy',
      ...info,
      health: '/__chatflowai/health',
      modeControl: '/__chatflowai/mode',
      dashboard: `http://127.0.0.1:${process.env.CHATFLOWAI_DASHBOARD_PORT || 8788}`,
      hint: 'Use base_url http://127.0.0.1:8787/v1 (default mode) or http://127.0.0.1:8787/m/<mode>/v1 from Codex.',
    });
    return;
  }

  if (urlPath === '/__chatflowai/health' || urlPath === '/__chatflowai/status') {
    sendJson(res, 200, {
      ok: true,
      name: 'chatflowai-proxy',
      ...publicModeInfo(),
      port: cfg.port,
      pid: process.pid,
      uptimeSec: Math.round(process.uptime()),
      counters,
      last: lastSummary,
    });
    return;
  }

  // Local-only Windows settings used by the dashboard Settings panel:
  // GET  /__chatflowai/settings             -> startup + shortcut status
  // POST /__chatflowai/settings             -> {"startup":true|false} and/or {"createShortcuts":true}
  if (urlPath === '/__chatflowai/settings') {
    if (req.method === 'GET' || req.method === 'HEAD') {
      sendJson(res, 200, { ok: true, ...getPlatformSettingsInfo() });
      return;
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { Allow: 'GET, POST', 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: 'method not allowed' }));
      return;
    }
    const ct = String(req.headers['content-type'] || '').toLowerCase();
    if (!ct.includes('application/json')) {
      sendJson(res, 415, { ok: false, error: 'Content-Type must be application/json' });
      return;
    }
    let body;
    try {
      body = await readRequestBody(req, 4096);
    } catch (e) {
      sendJson(res, e.code === 'BODY_TOO_LARGE' ? 413 : 400, { ok: false, error: 'could not read request body' });
      return;
    }
    let parsed;
    try {
      parsed = JSON.parse(body.toString('utf8'));
    } catch {
      sendJson(res, 400, { ok: false, error: 'invalid JSON body' });
      return;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      sendJson(res, 400, { ok: false, error: 'JSON object body required' });
      return;
    }
    const hasOwn = (key) => Object.prototype.hasOwnProperty.call(parsed, key);
    const hasStartup = hasOwn('startup');
    const hasShortcuts = hasOwn('createShortcuts');
    const hasCompaction = hasOwn('compaction');
    if (hasStartup && typeof parsed.startup !== 'boolean') {
      sendJson(res, 400, { ok: false, error: 'startup must be true or false' });
      return;
    }
    if (hasShortcuts && typeof parsed.createShortcuts !== 'boolean') {
      sendJson(res, 400, { ok: false, error: 'createShortcuts must be true or false' });
      return;
    }
    const createShortcuts = parsed.createShortcuts === true;
    let nextCompaction;
    if (hasCompaction) {
      const next = parsed.compaction;
      if (!next || typeof next !== 'object' || Array.isArray(next)) { sendJson(res, 400, { ok: false, error: 'compaction must be an object' }); return; }
      const boolKeys = ['enabled', 'llmSummary', 'preserveFirstUserTurn', 'preserveAllUserTurns'];
      for (const key of boolKeys) if (next[key] !== undefined && typeof next[key] !== 'boolean') { sendJson(res, 400, { ok: false, error: `${key} must be true or false` }); return; }
      const numKeys = ['maxInputItems', 'minInputItems', 'summaryMaxOutputTokens', 'summaryTimeoutMs', 'maxBodyBytes'];
      for (const key of numKeys) if (next[key] !== undefined && (!Number.isInteger(next[key]) || next[key] < 1)) { sendJson(res, 400, { ok: false, error: `${key} must be a positive integer` }); return; }
      const candidate = { ...cfg.compaction, ...Object.fromEntries([...boolKeys, ...numKeys].filter(key => next[key] !== undefined).map(key => [key, next[key]])) };
      if (candidate.minInputItems > candidate.maxInputItems) {
        sendJson(res, 400, { ok: false, error: 'minInputItems cannot exceed maxInputItems' });
        return;
      }
      nextCompaction = candidate;
    }
    if (!hasStartup && !createShortcuts && !hasCompaction) {
      sendJson(res, 400, { ok: false, error: 'nothing to update: send {"startup":true|false} and/or {"createShortcuts":true}' });
      return;
    }
    try {
      if (hasCompaction) {
        persistRuntimeConfig(nextCompaction);
        cfg.compaction = nextCompaction;
      }
      if (hasStartup) setStartupEnabled(parsed.startup);
      if (createShortcuts) createShortcutFiles();
    } catch (e) {
      logEvent({
        event: 'settings_update_failed',
        action: hasCompaction ? 'compaction' : hasStartup && createShortcuts ? 'startup+shortcuts' : hasStartup ? 'startup' : 'shortcuts',
        error: String(e?.message || e).slice(0, 200),
      });
      sendJson(res, e.httpStatus || 500, { ok: false, error: String(e?.message || 'could not update Windows settings') });
      return;
    }
    logEvent({
      event: 'settings_updated',
      startup: hasStartup ? parsed.startup : undefined,
      shortcutsCreated: createShortcuts || undefined,
      by: 'local-api',
    });
    sendJson(res, 200, {
      ok: true,
      changed: {
        ...(hasStartup ? { startup: parsed.startup } : {}),
        ...(createShortcuts ? { shortcuts: true } : {}),
        ...(hasCompaction ? { compaction: cfg.compaction } : {}),
      },
      ...getPlatformSettingsInfo(),
    });
    return;
  }

  // Local-only mode control:
  // GET  /__chatflowai/mode                 -> {ok, mode, model, modes:[...]}
  // POST /__chatflowai/mode {"name":"..."}  -> switch default mode for NEW /v1/* requests
  // (/__chatflowai/upstream and /__chatflowai/modes are aliases)
  if (urlPath === '/__chatflowai/mode' || urlPath === '/__chatflowai/modes' || urlPath === '/__chatflowai/upstream' || urlPath === '/__chatflowai/upstreams') {
    if (req.method === 'GET' || req.method === 'HEAD') {
      sendJson(res, 200, { ok: true, ...publicModeInfo() });
      return;
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { Allow: 'GET, POST', 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: 'method not allowed' }));
      return;
    }
    const ct = String(req.headers['content-type'] || '').toLowerCase();
    if (!ct.includes('application/json')) {
      sendJson(res, 415, { ok: false, error: 'Content-Type must be application/json' });
      return;
    }
    let body;
    try {
      body = await readRequestBody(req, 4096);
    } catch (e) {
      sendJson(res, e.code === 'BODY_TOO_LARGE' ? 413 : 400, { ok: false, error: 'could not read request body' });
      return;
    }
    let name = '';
    try {
      name = String(JSON.parse(body.toString('utf8'))?.name || '');
    } catch {
      sendJson(res, 400, { ok: false, error: 'invalid JSON body' });
      return;
    }
    const target = getMode(name);
    if (!target) {
      sendJson(res, 400, { ok: false, error: 'unknown mode', modes: cfg.upstreams.map((u) => u.name) });
      return;
    }
    if (!isEnabled(target)) {
      sendJson(res, 400, { ok: false, error: `provider "${name}" is disabled; enable it before switching`, modes: cfg.upstreams.filter(isEnabled).map((u) => u.name) });
      return;
    }
    const from = defaultModeName;
    const prevDefault = defaultModeName;
    const prevUpstream = cfg.upstream;
    defaultModeName = target.name;
    cfg.upstream = target.baseUrl;
    try {
      persistRuntimeConfig();
    } catch (e) {
      defaultModeName = prevDefault;
      cfg.upstream = prevUpstream;
      logEvent({ event: 'mode_switch_failed', from, to: target.name, error: String(e?.message || e).slice(0, 200) });
      sendJson(res, 500, { ok: false, error: 'could not persist active provider: ' + String(e?.message || e) });
      return;
    }
    if (from !== target.name) logEvent({ event: 'mode_switch', from, to: target.name, by: 'local-api' });
    sendJson(res, 200, { ok: true, ...publicModeInfo() });
    return;
  }

  // Local-only provider management API (used by the dashboard):
  // GET    /__chatflowai/providers          -> list providers (never tokens)
  // POST   /__chatflowai/providers          -> add or update a provider (+ whitelist/blocklist)
  // DELETE /__chatflowai/providers/<name>   -> remove a provider (not the last one)
  if (urlPath === '/__chatflowai/providers' || urlPath.startsWith('/__chatflowai/providers/')) {
    const sub = urlPath === '/__chatflowai/providers' ? '' : urlPath.slice('/__chatflowai/providers/'.length);
    if (req.method === 'GET' && !sub) {
      sendJson(res, 200, { ok: true, ...publicModeInfo() });
      return;
    }
    if (req.method === 'POST' && !sub) {
      const ct = String(req.headers['content-type'] || '').toLowerCase();
      if (!ct.includes('application/json')) {
        sendJson(res, 415, { ok: false, error: 'Content-Type must be application/json' });
        return;
      }
      let body;
      try {
        body = await readRequestBody(req, 64 * 1024);
      } catch (e) {
        sendJson(res, e.code === 'BODY_TOO_LARGE' ? 413 : 400, { ok: false, error: 'could not read request body' });
        return;
      }
      let parsed;
      try {
        parsed = JSON.parse(body.toString('utf8'));
      } catch {
        sendJson(res, 400, { ok: false, error: 'invalid JSON body' });
        return;
      }
      const candidateName = String(parsed?.name ?? '').trim();
      const existing = candidateName ? getMode(candidateName) : null;
      let next;
      try {
        next = buildModeFromApi(parsed, existing);
      } catch (e) {
        if (e.httpStatus === 400) {
          sendJson(res, 400, { ok: false, error: e.message });
          return;
        }
        throw e;
      }
      if (parsed?.setActive === true && next.enabled === false) {
        sendJson(res, 400, { ok: false, error: `provider "${next.name}" is disabled; enable it before setting it active` });
        return;
      }
      const prevUpstreams = cfg.upstreams;
      const prevDefault = defaultModeName;
      const prevUpstream = cfg.upstream;
      const idx = prevUpstreams.findIndex((u) => u.name === next.name);
      cfg.upstreams = idx >= 0 ? prevUpstreams.map((u, i) => (i === idx ? next : u)) : [...prevUpstreams, next];
      if (next.name === defaultModeName && !isEnabled(next)) {
        // Disabling the active provider: hand new /v1 traffic to the next
        // enabled provider (same rule as delete). None left -> defaultMode()
        // returns null and /v1 answers 503 until a provider is re-enabled.
        const fallback = cfg.upstreams.find((u) => u.name !== next.name && isEnabled(u));
        defaultModeName = (fallback || next).name;
        cfg.upstream = (fallback || next).baseUrl;
      } else if (next.enabled !== false && (parsed?.setActive === true || !isEnabled(getMode(defaultModeName)))) {
        defaultModeName = next.name;
        cfg.upstream = next.baseUrl;
      } else if (next.name === defaultModeName) {
        cfg.upstream = next.baseUrl;
      }
      try {
        persistRuntimeConfig();
      } catch (e) {
        cfg.upstreams = prevUpstreams;
        defaultModeName = prevDefault;
        cfg.upstream = prevUpstream;
        logEvent({ event: 'provider_save_failed', name: next.name, error: String(e?.message || e).slice(0, 200) });
        sendJson(res, 500, { ok: false, error: 'could not persist provider config: ' + String(e?.message || e) });
        return;
      }
      if (prevDefault !== defaultModeName) {
        const by = next.name === prevDefault && next.enabled === false ? 'provider-disable' : 'provider-api';
        logEvent({ event: 'mode_switch', from: prevDefault, to: defaultModeName, by });
      }
      logEvent({ event: existing ? 'provider_updated' : 'provider_added', name: next.name, active: defaultModeName === next.name, enabled: next.enabled !== false });
      const info = publicModeInfo();
      sendJson(res, 200, { ok: true, created: !existing, provider: info.modes.find((m) => m.name === next.name) || null, ...info });
      return;
    }
    if (req.method === 'DELETE' && sub) {
      let providerName = '';
      try {
        providerName = decodeURIComponent(sub);
      } catch {
        providerName = '';
      }
      const existing = providerName ? getMode(providerName) : null;
      if (!existing) {
        sendJson(res, 404, { ok: false, error: 'unknown provider', modes: cfg.upstreams.map((u) => u.name) });
        return;
      }
      if (cfg.upstreams.length <= 1) {
        sendJson(res, 400, { ok: false, error: 'cannot delete the last remaining provider' });
        return;
      }
      const prevUpstreams = cfg.upstreams;
      const prevDefault = defaultModeName;
      const prevUpstream = cfg.upstream;
      cfg.upstreams = prevUpstreams.filter((u) => u.name !== providerName);
      if (defaultModeName === providerName) {
        const fallback = cfg.upstreams.find(isEnabled) || cfg.upstreams[0];
        defaultModeName = fallback.name;
        cfg.upstream = fallback.baseUrl;
      }
      try {
        persistRuntimeConfig();
      } catch (e) {
        cfg.upstreams = prevUpstreams;
        defaultModeName = prevDefault;
        cfg.upstream = prevUpstream;
        logEvent({ event: 'provider_delete_failed', name: providerName, error: String(e?.message || e).slice(0, 200) });
        sendJson(res, 500, { ok: false, error: 'could not persist provider config: ' + String(e?.message || e) });
        return;
      }
      if (prevDefault !== defaultModeName) {
        logEvent({ event: 'mode_switch', from: prevDefault, to: defaultModeName, by: 'provider-delete' });
      }
      logEvent({ event: 'provider_deleted', name: providerName });
      sendJson(res, 200, { ok: true, removed: providerName, ...publicModeInfo() });
      return;
    }
    res.writeHead(405, { Allow: 'GET, POST, DELETE', 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: false, error: 'method not allowed' }));
    return;
  }

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  // Resolve the proxy mode for this request:
  //   /m/<mode>/v1/... -> explicit mode (used by Codex provider profiles)
  //   anything else    -> default mode
  let requestMode = defaultMode();
  let routeUrl = req.url || '/';
  const modeMatch = /^\/m\/([^/]+)(\/v1(?:\/.*)?)(\?.*)?$/.exec(routeUrl);
  if (modeMatch) {
    let modeName;
    try {
      modeName = decodeURIComponent(modeMatch[1]);
    } catch {
      modeName = modeMatch[1];
    }
    const found = getMode(modeName);
    if (!found) {
      sendJson(res, 404, {
        error: {
          message: `unknown proxy mode "${modeName}"`,
          type: 'invalid_request_error',
          available: cfg.upstreams.map((u) => u.name),
        },
      });
      return;
    }
    if (!isEnabled(found)) {
      sendJson(res, 403, {
        error: {
          message: `proxy mode "${modeName}" is disabled`,
          type: 'provider_disabled',
          available: cfg.upstreams.filter(isEnabled).map((u) => u.name),
        },
      });
      return;
    }
    requestMode = found;
    routeUrl = modeMatch[2] + (modeMatch[3] || '');
    req.url = routeUrl;
  }

  // Every provider disabled (config-level state): refuse rather than silently
  // routing to a disabled provider. The dashboard stays usable to re-enable one.
  if (!requestMode) {
    sendJson(res, 503, {
      error: {
        message: 'all proxy providers are disabled',
        type: 'all_providers_disabled',
        providers: cfg.upstreams.map((u) => ({ name: u.name, enabled: isEnabled(u) })),
      },
    });
    return;
  }

  const stats = {
    id: crypto.randomBytes(4).toString('hex'),
    t0: nowMs(),
    method: req.method,
    path: urlPath,
    mode: requestMode.name,
    upstream: requestMode.name,
    stream: false,
    model: '',
    upstreamModel: '',
    keyStart: nextKeyStart(requestMode),
    keyIndex: -1,
    attempts: 0,
    retries: 0,
    statuses: [],
    tHeaders: null,
    headerMs: null,
    tFirstContent: null,
    bytesToClient: 0,
    outcome: null,
  };

  const clientAbort = new AbortController();
  const onResClose = () => {
    if (!res.writableEnded) clientAbort.abort();
  };
  res.on('close', onResClose);

  counters.requests++;

  try {
    let bodyBuf;
    try {
      bodyBuf = await readRequestBody(req, cfg.maxBodyBytes);
    } catch (e) {
      if (e.code === 'BODY_TOO_LARGE') {
        sendJson(res, 413, { error: { message: 'request body too large for chatflowai-proxy', type: 'invalid_request_error' } });
      } else {
        sendJson(res, 400, { error: { message: 'failed to read request body', type: 'invalid_request_error' } });
      }
      stats.outcome = 'bad_request';
      return;
    }

    const { isStreaming, model, isJson } = parseStreamFlag(req.method, routeUrl, bodyBuf);
    stats.stream = isStreaming;
    stats.model = model;
    stats.mode = requestMode.name;
    stats.upstream = requestMode.name;

    // Resolve the model that WILL actually be sent upstream (optional fixed
    // override or alias rewrite). Build the rewritten body first so policy
    // checks exactly what a real upstream request would contain.
    const aliasTarget = resolveAlias(requestMode.modelAliases, model);
    const targetModel = requestMode.model || aliasTarget || '';
    let outBody = bodyBuf;
    let upstreamModel = model;
    if (targetModel && bodyBuf.length) {
      const rewritten = rewriteBodyModel(bodyBuf, targetModel);
      if (rewritten) {
        outBody = rewritten.buf;
        upstreamModel = rewritten.model;
      }
    }

    // Strict model policy (no silent fallback): check both what Codex asked
    // for AND what is about to be sent upstream (fixed model / alias target).
    // This runs BEFORE any upstream fetch, so blocked models can never leak
    // out. Rejections discard the rewritten body and send nothing upstream.
    const decision = policyForModel(requestMode, model, upstreamModel, { hasJsonBody: isJson });
    if (!decision.allowed) {
      stats.outcome = decision.outcome;
      stats.httpStatusToClient = 400;
      stats.policyRule = decision.rule;
      stats.policyCode = decision.code;
      stats.blockedBy = decision.matched || undefined;
      stats.statuses.push('400');
      const message = modelBlockedMessage(requestMode, model, upstreamModel, decision);
      stats.blockReason = message;
      logEvent({
        id: stats.id,
        event: 'model_blocked',
        mode: requestMode.name,
        model: model || '',
        upstreamModel: upstreamModel || targetModel || '',
        rule: decision.rule,
        matched: decision.matched || undefined,
        code: decision.code,
        path: stats.path,
        message,
      });
      sendJson(res, 400, {
        error: {
          code: decision.code,
          type: 'invalid_request_error',
          message,
          rule: decision.rule,
          mode: requestMode.name,
          model: model || null,
        },
      });
      return;
    }
    stats.upstreamModel = upstreamModel;

    // Compact long self-contained histories before the first upstream attempt.
    // The operation mutates only the request copy and leaves the client's
    // response/session identifiers untouched. Requests with a stored response
    // reference are intentionally forwarded unchanged because their history is
    // owned by the upstream service.
    if (isJson) {
      const proactiveBody = await compactRequestBuffer(outBody, requestMode, 'proactive', clientAbort.signal, req, { attempt: 1, keyStart: stats.keyStart });
      if (proactiveBody) {
        outBody = proactiveBody;
        stats.compaction = 'proactive';
        logEvent({ id: stats.id, event: 'compaction', reason: 'proactive', mode: requestMode.name });
      }
    }

    if (isStreaming) {
      await relayStreaming({ stats, clientAbort, mode: requestMode }, req, res, outBody);
    } else {
      await relayBuffered({ stats, clientAbort, mode: requestMode }, req, res, outBody);
    }
  } catch (e) {
    if (sendCompactionFailure(res, stats, e)) return;
    stats.outcome = 'unhandled_error';
    stats.error = String(e?.stack || e).slice(0, 500);
    if (!res.headersSent) sendJson(res, 500, { error: { message: 'chatflowai-proxy internal error', type: 'proxy_error' } });
    else {
      try {
        res.end();
      } catch {}
    }
  } finally {
    res.off('close', onResClose);
    const summary = compactSummary(stats);
    lastSummary = summary;
    if (summary.outcome === 'ok' || summary.outcome === 'non_stream_passthrough') counters.ok++;
    else if (summary.outcome !== 'client_disconnected') counters.errors++;
    if (summary.retries > 0) counters.retriedRequests++;
    counters.retriesTotal += summary.retries || 0;
    logEvent({ event: 'request', ...summary });
  }
});

server.keepAliveTimeout = 75000;
server.headersTimeout = 80000;
server.requestTimeout = 0; // long-running streamed generations / retries

server.on('error', (e) => {
  logEvent({ event: 'server_error', code: e.code, message: e.message });
  console.error(`chatflowai-proxy: ${e.code || ''} ${e.message}`);
  process.exit(1);
});

server.listen(cfg.port, cfg.host, () => {
  const info = publicModeInfo();
  const modeList = info.modes.map((m) => `${m.name}${m.model ? ` (${m.model})` : ''}`).join(', ');
  const msg = `Abdo Proxy (@abdelrhman0536) listening on http://${cfg.host}:${cfg.port} -> mode ${info.mode} ${info.upstream}${info.model ? ` [model ${info.model}]` : ''} (modes: ${modeList})`;
  console.log(msg);
  logEvent({ event: 'start', msg, pid: process.pid, port: cfg.port, mode: info.mode, upstream: info.upstream, model: info.model, modes: info.modes });
});

function shutdown(sig) {
  logEvent({ event: 'stop', signal: sig });
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
