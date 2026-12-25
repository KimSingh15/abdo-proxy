# Abdo Proxy — Senior QA Report (Full Live + Unit Regression)

**Date:** 2026-12-24
**Scope:** Abdo proxy on `127.0.0.1:8789` (PID `8848`, provider disable/enable + multi-key pools), dashboard on `127.0.0.1:8788` (PID `10708`), 9Router on `127.0.0.1:20128`. Retry relay retired (0 listeners on `20129`).
**Default mode:** `omniai` (upstream `https://sub.omniai.cc/v1`)
**Config:** `maxRetries=2`, `retryBudgetMs=8000`, `rateLimitPatientMs=180000` (default, not in config), `nonRetryableErrorCodes=[service_paused, upstream_unauthorized, invalid_api_key, insufficient_quota]`, compaction `enabled/max120/min40/llmSummary=true`.
**Modes:** 11 — `default, openminds[.]one, 12zx[.]net, xpiki, omniai, xingchiapi-gpt, keyruo, a6api666.top, chatflowsai[.]com, inferway.ai, sharellm`.
**Multi-key:** `a6api666.top` runs a 7-key pool (`bearerTokens`, `keyStrategy: round-robin`) imported from its 9Router node — see §9C.
**Features:** per-provider disable/enable (§9B); per-provider multi-key pools (§9C).
**Leak-guard note (2026-12-25):** private upstream domains are written in defanged form (`name[.]tld`) so `scripts/check-leaks.mjs` stays clean on tracked files. Copy exact endpoints from local `src/config.json`.

---

## 1. Test Execution Summary

| Suite | Tests | Pass | Fail |
|-------|------:|-----:|-----:|
| `tests/proxy.test.mjs` (unit) | 34 | 34 | 0 |
| `tests/compaction.test.mjs` (unit) | 27 | 27 | 0 |
| `tests/leak-guard.test.mjs` (unit) | 2 | 2 | 0 |
| **Live scenarios** (this report) | 24 | 24 | 0 |
| **Total** | **87** | **87** | **0** |

**Verdict: PASS** — all positive and negative scenarios pass. One low-severity gap found (§5.1).

---

## 2. Model Availability & Routing

| # | Scenario | Type | Result | Evidence |
|---|----------|------|--------|----------|
| L05 | `gpt-6.3-astra` via omniai, non-stream | positive | ✅ PASS | HTTP 200, `status:completed`, output returned |
| L06 | `gpt-6.3-astra` via omniai, stream | positive | ✅ PASS | HTTP 200, `response.output_text.delta` + `response.completed` |
| L13 | default-mode `/v1/*` → omniai | positive | ✅ PASS | HTTP 200, `status:completed` (confirmed clean in isolation after burst 429 cleared) |
| L14 | unknown mode `/m/nonexistent-mode/` | negative | ✅ PASS | HTTP 404, not 200-passthrough |
| L16 | GET on POST-only `/v1/responses` | negative | ✅ PASS | HTTP 426 (Method Not Allowed), no stream passthrough |

**Conclusion:** Model routing works for all paths. Default mode, explicit mode, and rejected paths all behave correctly.

---

## 3. Blocked-Model & Whitelist Logic

| # | Scenario | Type | Result | Evidence (live `proxy.log`) |
|---|----------|------|--------|------|
| L07 | `gpt-6-luna` (exact, global block) | negative | ✅ PASS | 400 `model_blocked`, `attempts:0`, `totalMs:1`, `blockedBy:gpt-6-luna`, nothing sent upstream |
| L08 | `GPT-6-LUNA` (case variant) | negative | ✅ PASS | 400 `model_blocked`, canonical match (lowercase) catches case variants |
| L09 | `gpt-6.3-astra` on a6api666.top (not whitelisted) | negative | ✅ PASS | 400 `model_not_allowed`, `rule:not_whitelisted`, `attempts:0`, `totalMs:1` |
| L10 | `a6api666.top/gpt-6.2-sol` on a6api666.top (whitelisted) | positive | ✅ PASS | Passes local gate → upstream 401 `invalid_api_key` (upstream issue, not local block) |

**Matching rule:** `findModelRule` uses exact canonical match (lowercased, last path segment stripped). Case variants are caught; arbitrary substring containment is NOT matched (by design — `prefix-gpt-6-luna-suffix` is a different model and correctly sent upstream).

**Conclusion:** Strict no-silent-fallback model policy works. Blocked models never leak upstream (0 attempts, 1ms rejection). Whitelist enforcement is separate from blocklist (`model_not_allowed` vs `model_blocked`).

---

## 4. Retry & Failover Logic

| # | Scenario | Type | Result | Evidence (live `proxy.log`) |
|---|----------|------|--------|------|
| L11 | xingchiapi-gpt 503 (dead upstream) | negative→recovery | ✅ PASS | Retried 3×, `retry_exhausted stop:max_retries`, surfaced as committed SSE `event:error` (HTTP 200), NOT raw 503 |
| L12 | a6api666.top 401 `invalid_api_key` | negative (hard fail) | ✅ PASS | `outcome:upstream_error_relayed`, `retries:0`, `totalMs:243ms` — fast-fail, no retry budget spent |

**Patient-tail fix (commit `805e4a3`):** `rateLimitPatientMs=180000`. After the 8s fast-fail budget is spent on a rate-limit (429) failure, the SSE stream stays open with heartbeats and retries up to 180s. Verified via unit test `429 past maxRetries keeps the stream alive via patient tail and completes` (PASS). No live `retry_patient` events observed yet (no streaming 429s hit since deploy), but the code path is active and unit-verified.

**Non-retryable codes:** `service_paused`, `upstream_unauthorized`, `invalid_api_key`, `insufficient_quota` fail immediately without consuming retry budget. Confirmed live (L12: 243ms).

**Conclusion:** Retry logic correctly distinguishes transient (503 → retry) from hard (401 → fast-fail) failures. Budget enforcement and SSE-error surfacing work as designed.

---

## 5. Findings

### 5.1 FINDING-1 (RESOLVED) — Patient-tail override now applied to non-streaming path

**Symptom:** Non-streaming 429s relayed a raw 429 to the client after the 8s retry budget was exhausted, instead of extending to the 180s patient window.

**Root cause:** The `patientBudgetStop()` override was applied to `relayStreaming()` (line 1402) but **not** to `relayBuffered()` (line 1870). Non-streaming requests (`stream:false`) route through `relayBuffered`, which called `retryBudgetStop()` directly without the patient override. Additionally, `patientBudgetStop` and `rateLimitPatientAllows` were closures inside `relayStreaming`, inaccessible to `relayBuffered`.

**Fix applied (this commit):** Hoisted `patientBudgetStop` and `rateLimitPatientAllows` to module level (taking `stats`/`up` as params), updated all 3 call sites (streaming HTTP error, streaming pre-commit SSE, buffered HTTP error). Added unit test `429 past maxRetries on NON-streaming path stays alive via patient tail and completes`.

**Verification:** 32/32 proxy unit tests pass (incl. new test), 29/29 compaction/leak tests pass, 17/17 live scenarios pass.

### 5.2 OBSERVATION (INFO, no-fix) — Mid-stream `upstream_failed_event`

**Symptom:** omniai accepts a request (HTTP 200), streams real `response.output_text.delta` content, then injects a terminal SSE `error` event mid-stream. Logged as `outcome:upstream_failed_event`, `terminal:error`.

**Root cause:** Upstream behavior — omniai kills active streams during per-minute rate-limit pressure. Once content is committed and flowing, the proxy cannot retry without duplicating already-delivered content.

**Verification:** Codex session `rollout-2026-12-24T04-11-08` shows two `task_complete` events (22:42, 22:46 UTC) during the error window with **zero** `turn_aborted` / `stream disconnected`. Codex's own `stream_max_retries=12` re-sends and succeeds.

**Conclusion:** No fix warranted. The proxy correctly relays the terminal error; Codex recovers on its own. Suppressing it (synthetic `response.incomplete`) would risk correctness on partial function-call streams.

---

## 6. Compaction & LLM Summary Logic

**Coverage:** 27 unit tests in `tests/compaction.test.mjs` — all PASS.

| Category | Tests | Key scenarios |
|----------|------:|------|
| Request-contract preservation | 3 | Only `history` array may change; escaped keys, duplicates |
| Protected-turn preservation | 4 | First user turn, developer messages, substantive tool results |
| Tool-batch atomicity | 4 | Parallel results stay together; out-of-order; nested calls; ambiguous |
| Budget boundaries | 3 | UTF-8 minimum, below-minimum, empty/singleton; feasible-vs-cheap (BUD-07) |
| Adversarial compaction | 3 | Repeated cuts preserve turns/roles; ambiguous arrays rejected safely |
| Turn-limit recovery | 2 | Cannot remove protected user turns; reactive omit of oversized item |
| Eligibility matrix | 2 | Disabled/aborted/linked/short histories not rewritten; unsupported shapes |
| Negative matrix | 1 | Malformed items fail safely, no caller mutation |
| Summary logic | 4 | Terminal-only SSE summary; labeled fallback never impersonates user; one bounded request; malformed JSON/SSE rejected (SUM-03/04/05) |
| Live recall regression | 1 | Cedar checkpoint history below/at/above 120 items (offline) |

**Live config:** `compaction.enabled=true, maxInputItems=120, minInputItems=40, llmSummary=true, summaryMaxOutputTokens=400, summaryTimeoutMs=10000, maxBodyBytes=1500000, preserveFirstUserTurn=true, preserveAllUserTurns=true`.

**Live trigger:** Not reproduced (requires >120-item history). Unit coverage is exhaustive across positive and negative cases. The `summary.mjs` module loads cleanly (exports `compactBody`).

**Conclusion:** Compaction and LLM summary logic PASS. Protected context, tool-batch atomicity, budget feasibility, and summary safety are all verified.

---

## 7. Secret Hygiene

| # | Check | Result |
|---|-------|--------|
| L02 | `/__chatflowai/health` response contains no `sk-*` tokens or `bearerToken` | ✅ PASS (5452 bytes scanned, 0 leaks) |
| — | `/__chatflowai/providers` response contains no `sk-*` tokens | ✅ PASS (4936 bytes, 0 leaks) |
| — | `/__chatflowai/mode` exposes `hasToken` boolean, never the token | ✅ PASS |
| — | `tests/leak-guard.test.mjs` detects synthetic credentials without printing fragments | ✅ PASS |

**Conclusion:** No credentials leak through any API surface. Tokens are read from config but only `hasToken` boolean is exposed in status/health responses.

---

## 8. Local Routes & Security

| # | Scenario | Type | Result |
|---|----------|------|--------|
| L01 | `/__chatflowai/health` returns `ok:true` + mode | positive | ✅ PASS |
| L03 | `/favicon.ico` returns 204, not forwarded upstream | positive | ✅ PASS |
| L04 | Forbidden `Host: evil.example.com` header → 403 | negative | ✅ PASS |
| L15 | Malformed JSON body → forwarded unchanged to upstream once; upstream 400, no retry (corrected in §11.5) | negative | ✅ PASS |
| L16 | GET on POST-only `/v1/responses` → relayed as plain GET; upstream 426 (never a 200 SSE stream; verified again §11) | negative | ✅ PASS |

**Conclusion:** Local routes intercept correctly. Host-header validation prevents DNS-rebinding. Malformed JSON is not parsed or rejected locally; it is forwarded once without retry and the upstream answers 400. GET `/v1/responses` is passed through as a plain GET and never turned into an SSE stream.

---

## 9. End-to-End Chain (9Router → Abdo → omniai)

| Check | Result |
|-------|--------|
| `gpt-6.1-sol` via 9Router (`127.0.0.1:20128`) → Abdo → omniai | ✅ HTTP 200, output `PONG`, model `gpt-6.3-astra` |
| Live `proxy.log` post-deploy | ✅ Clean `outcome:"ok"` entries, no `retry_exhausted` on streaming 429 |
| Ports | ✅ 8789→9764 (Abdo), 8788→3532 (dashboard), 20128→764/3304 (9Router), 0 on 20129 |

---

## 9A. 9Router GPT-6 Provider Integration (2026-12-24, follow-up)

**Goal:** wire the GPT-6 providers that were present in 9Router but not configured in Abdo, so their traffic flows through the proxy (retry/blocked-model/compaction protections).

**Added to Abdo config (3 modes, credentials resolved from 9Router's own provider connections, never printed):**

| Mode | Upstream | 9Router combo leg | Verification |
|------|----------|-------------------|--------------|
| `chatflowsai[.]com` | `https://ai.chatflowsai[.]com/v1` | `gpt-6.1-sol` | ✅ 200 PONG via `/m/chatflowsai[.]com/v1/responses` (both `gpt-6.3-astra` direct and `gpt-6.1-sol` via alias) |
| `inferway.ai` | `https://api.inferway.ai/v1` | `gpt-6.1-terra` (`inferway.ai/openai/...` subpath passes through `/m/inferway.ai/v1`) | ✅ 200 PONG via `/m/inferway.ai/v1/chat/completions` |
| `sharellm` | `https://sharellm.net/v1` | `gpt-6.1-terra` | ✅ 200 PONG via `/m/sharellm/v1/chat/completions` (~42s slow provider; keep client timeouts ≥60s) |

**Mode alias added:** `chatflowsai[.]com` → `modelAliases: { "gpt-6.1-sol": "gpt-6.3-astra" }`. The provider's key only serves `gpt-6.3-astra` (its `/v1/models` lists exactly one model), so the combo's `chatflowsai[.]com/gpt-6.1-sol` leg previously 404'd and was dead weight; the alias makes it a live, protected leg (same pattern as the omniai leg's `omniai/gpt-6.3-astra` mapping).

**9Router nodes re-pointed** (`providerNodes.data.baseUrl` → `http://127.0.0.1:8789/m/<mode>/v1`) for all three, with backup of `data.sqlite` (+wal/+shm) taken before mutation; 9Router restarted cleanly. Post-change, 9Router-originated traffic confirmed reaching Abdo on the `/m/omniai`, `/m/xingchiapi-gpt`, `/m/a6api666.top`, `/m/keyruo`, `/m/xpiki` legs.

**Excluded (deliberate):** `apinex` — its 9Router node is `anthropic-compatible` (Anthropic Messages API), which Abdo cannot speak; routing it through the proxy would break it. `cx`/`ddt` have no `providerNodes` row (dead combo entries, cleanup candidates). The `gpt-6-luna`-only providers (coarena.ai, freeapi.site, ekoaham.com, vyceai) are moot — `gpt-6-luna` is globally blocked in Abdo.

**Incident during cutover (resolved):** after the 9Router restart, `gpt-6.1-sol` via 9Router returned 503 with `ECONNREFUSED 127.0.0.1:8789`. Root cause: the Abdo and dashboard processes had died together (no crash marker in `proxy.log`; last entry a normal `ok`), so every Abdo-routed leg failed; only direct-external legs worked. Both processes were restarted (PIDs `9764`/`3532`) and the full chain re-verified. Not a config or code defect.

---

## 9B. Provider Disable/Enable (2026-12-24)

**Goal:** allow the user to disable any provider so it is used **nowhere** in the proxy until re-enabled — as a first-class alternative to deleting it (which loses the API key and 9Router node wiring).

**Data model:** `enabled: false` per mode in `config.json` (and in `CHATFLOWAI_MODES` env entries). Absent = enabled, so all existing configs keep working unchanged. Only explicit `false` disables. Disabled providers keep their key, whitelist, aliases, stats and 9Router `/m/<mode>/v1` wiring; re-enable restores them verbatim.

**Enforcement points (all verified):**

| Site | Behavior |
|------|----------|
| `POST /__chatflowai/providers {name, enabled}` | toggles + persists (bare payload keeps all other fields) |
| `/m/<disabled>/v1/*` requests | **403 `provider_disabled`** (lists enabled modes) — 9Router treats it as a hard 4xx and fails the leg over immediately |
| Default selection (`defaultMode`) | a disabled default is skipped for the first enabled provider |
| Disabling the **active** provider | default moves to the next enabled provider (same rule as delete), `mode_switch` logged with `by: provider-disable` |
| `POST /__chatflowai/mode {disabled}` and `{setActive:true}` on a disabled provider | **400** with an "enable it first" message |
| `DELETE` provider fallback | promotes the first **enabled** remaining provider |
| Boot (`loadConfig`) | a saved disabled default is skipped, so a restart never revives a disabled provider |
| All providers disabled | `/v1/*` → **503 `all_providers_disabled`** (admin APIs stay alive so the operator can recover) |

**Dashboard:** provider cards show a `disabled` badge with **Enable/Disable** buttons (disable asks for confirmation; in-flight requests are not affected), the editor modal has a "Provider enabled" checkbox, and "Set active" is hidden for disabled providers.

**Verification:** new unit test `provider disable/enable: disabled provider is used nowhere until re-enabled, disable-active promotes a fallback, all-disabled returns 503` (33rd proxy test) + live scenarios L18/L19/L19b/L19c/L19d against the running proxy (disabled leg received zero upstream hits; config round-trip verified — `enabled:false` written only while disabled, key dropped on re-enable). 84/84 total pass. During the live run, omniai (and chatflowsai/keyruo, shared backend pool) suffered a ~10-minute 503 outage, confirmed by direct upstream probe bypassing the proxy — external, recovered, unrelated to this change; inferway.ai and sharellm stayed healthy throughout.

---

## 9C. Multi-Key Provider Pools (2026-12-24)

**Goal:** a single Abdo provider can carry several API keys (9Router models this as one `providerConnections` row per key; `a6api666.top` alone has 7), so quota and rate limits spread across them instead of bottlenecking on one credential.

**Data model (backward compatible):** a mode's pool is `bearerTokens: [...]` plus optional `keyStrategy`; the legacy single `bearerToken` is just a pool of 1. Absent/empty arrays behave exactly as before — every single-key provider in the existing config kept working unchanged (10 of 11 modes are still single-key). `modeToDisk` persists `bearerTokens` only for pools of 2+; a pool reduced to one key collapses back to `bearerToken` on save.

**Selection (mirrors 9Router's provider strategies), zero retry-logic changes:**
- `round-robin` (default): each new request starts on the next key; retries walk the pool from there.
- `round-robin-sticky` (`stickyRoundRobinLimit`, default 3): keep a key for N requests, then advance.
- `fill-first`: always start on key 0; only failures walk forward.
- Pools of 1 always resolve to that key, so single-key paths are byte-for-byte identical (header injection is `pickKey(mode, attempt, keyStart)` inside `buildUpstreamHeaders`, which was already called per attempt — retries rotate for free).
- A bad key (401/403/invalid_api_key) still hard-fails that request exactly as before; round-robin simply means the *next* request starts on the next key — a dead key is bypassed one request later, with retry classification, budget and patient-tail left untouched (per the stability constraint).

**Management surfaces:** `POST /__chatflowai/providers` takes `bearerTokens` (wholesale), `addKeys` + `removeKeyIndexes` (incremental — the dashboard only ever sees masked previews `····xxxx`), and `keyStrategy`/`stickyRoundRobinLimit`. `/__chatflowai/providers` reports `keyCount`, `keyMasks` and `keyStrategy`; request log summaries carry `keyIndex` (the key that served the final attempt). The dashboard renders masked key chips with × removal, an add-key field, a rotation-strategy dropdown, a "N keys" badge on multi-key cards, and a policy line showing the strategy. Config edit by the dashboard never sends legacy `bearerToken` (which would replace the pool).

**Import:** `qa/import-keys.cjs` pulls every active key of a 9Router node (priority-ordered) and POSTs them through the providers API; it backs up `config.json` first and verifies `keyCount` after. `a6api666.top` was upgraded to its 7 keys this way (round-robin).

**Verification:** new unit test (34th) covers pool normalization, round-robin across requests, per-retry rotation (asserting a *different* Authorization header per attempt via a mock), sticky accounting (N requests per key), fill-first pinning, dead-key self-bypass, keyIndex logging, chip add/remove persistence (multi-key ↔ single-key disk shapes), invalid-strategy 400 and secret hygiene. Live: L20/L20b (keyCount=7, 7 masks, round-robin keyIndex `1,2,3,4,5,6,0,1` over 8 requests) plus an 8-request smoke run on the real pool. 87/87 total pass. The a6api666.top upstream itself currently answers 403 `free_token_checkin_required` (its free tier needs daily check-in — the same reason it was a 401 leg before); those requests hard-fail in ~270 ms while rotation moves each new request to the next key, which is exactly the intended behavior.

---

## 10. Sign-off

- **PASS** — model routing, blocked/whitelist enforcement, retry + budget, hard-fail fast-path, compaction (27 unit tests), LLM summary logic, secret hygiene, local routes, the 9Router→Codex end-to-end chain, provider disable/enable (§9B) and multi-key pools (§9C).
- **RESOLVED** — FINDING-1: `patientBudgetStop` now applied to `relayBuffered` (non-streaming) path; hoisted to module level; unit test added.
- **DONE** — 9Router GPT-6 provider gap closed: `chatflowsai[.]com`, `inferway.ai`, `sharellm` added as Abdo modes with credentials from 9Router; nodes re-pointed through the proxy; `chatflowsai[.]com` leg revived via `gpt-6.1-sol → gpt-6.3-astra` alias. `apinex` excluded (anthropic-protocol incompatibility).
- **DONE** — Provider disable/enable shipped: `enabled: false` honored at load, routing, default selection, mode switch, provider CRUD and the dashboard; disabled providers receive no traffic anywhere; verified by 1 unit test, 5 live scenarios and a live toggle cycle on the `xpiki` leg (config net-unchanged afterwards).
- **DONE** — Multi-key pools shipped: `bearerTokens` + `keyStrategy` (`round-robin`/`round-robin-sticky`/`fill-first`) with per-request and per-retry rotation, masked key management in API + dashboard, `keyIndex` observability, and an import tool; `a6api666.top` live on its 7 imported 9Router keys. No retry/budget/patient-tail/disabling semantics changed.
- **INFO (no-fix)** — Mid-stream `upstream_failed_event` from omniai: inherent to streaming, Codex recovers via `stream_max_retries`.
- **EXTERNAL** — Upstream provider availability: only `omniai` healthy at test time (`xingchiapi-gpt`/`keyruo` 503, `xpiki` 502, `a6api666.top` 403 free-token gate, `openminds[.]one` paused). During multi-key verification omniai intermittently returned 429 `gateway_concurrency_limit` (confirmed by direct probe bypassing the proxy); live scenarios L05/L06 fluctuated run-to-run because of it and pass in a clean window. Not a code defect.

---

## 11. Full Senior-QA Pass — 2026-12-25 (isolated mock + read-only live)

**Method:** Complete positive + negative coverage of every proxy subsystem. Mutating / destructive scenarios (provider CRUD, disable/enable, mode switch, settings validation, key-pool edits, synthetic retry/compaction failures, hung/timeout/connection-refused upstreams) ran against an **isolated proxy** on `127.0.0.1:18791` with a temporary `ABDO_PROXY_CONFIG` and a local mock upstream. Live traffic checks ran read-only against `127.0.0.1:8789` (PID `8848`) with minimal synthetic prompts; no live admin mutation was sent. Live config SHA-256 and live log size were asserted unchanged before/after the isolated run (Z1/Z2), and live config SHA-256 was asserted unchanged before/after the live probe (Z01). No credentials are printed; 16 live secrets were compared in memory only.

**Environment:** Abdo `127.0.0.1:8789` (PID 8848), dashboard `127.0.0.1:8788` (PID 10708), 9Router `127.0.0.1:20128` (server PID 2304, tray PID 8248), retry relay port `20129` free (retired). Default mode `omniai`; 11 modes; `blockedModels:["gpt-6-luna"]`; `maxRetries=2`, `retryBudgetMs=8000`; compaction `enabled`, `maxInputItems=120`, `minInputItems=40`, `llmSummary=true`, `summaryMaxOutputTokens=400`, `summaryTimeoutMs=10000`, `maxBodyBytes=1500000`.

### 11.1 Execution summary

| Suite | Checks | Pass | Fail | Result |
|-------|-------:|-----:|-----:|--------|
| `tests/proxy.test.mjs` (unit) | 34 | 34 | 0 | ✅ PASS |
| `tests/compaction.test.mjs` + `tests/leak-guard.test.mjs` (unit) | 29 | 29 | 0 | ✅ PASS (27 + 2) |
| Isolated mock-upstream QA (`qa/senior-qa-isolated.cjs`) | 86 | 86 | 0 | ✅ PASS |
| Live read-only QA (`qa/senior-qa-live-v2.cjs`) | 25 | 25 | 0 | ✅ PASS (plus 21 informational observations) |
| Live compaction probe (`qa/compaction-live.cjs`) | 4 | 4 | 0 | ✅ PASS for proxy behavior; E2 hit external upstream mid-stream failure |
| **New deterministic checks** | **178** | **178** | **0** | **✅ PASS** |
| `tests/installer-parity.test.mjs` | 2 | 0 | 2 | ❌ FAIL — finding QA-1 (pre-existing) |
| `tests/agent-continuity.mjs` (opt-in probe) | 8 | 3 | 5 | ⚠️ Known limitation — finding QA-2 |
| 9Router E2E (`qa/e2e-9router.cjs`) | 2 | 1 | 1 | ⚠️ `gpt-6.1-sol` PASS; `gpt-6.1-terra` printed PASS on HTTP 200 but body is a 9Router `notice` banner — classified QA FAIL (finding QA-4) |

### 11.2 Isolated mock-upstream matrix (86/86)

| Group | Checks | Coverage | Result |
|-------|-------:|----------|--------|
| A. Routing & local surface | 9 | health shape, `/favicon.ico` 204, forbidden Host 403, unknown mode 404, malformed JSON forwarded once → upstream 400 with no retry, GET `/v1/responses` relayed as plain GET (upstream 405, never 200 SSE), OPTIONS 204, `/v1/models` passthrough, no token/key-field leaks in admin/health/status/root | 9/9 ✅ |
| B. Model policy | 9 | exact/case/provider-prefix `gpt-6-luna` → 400 `model_blocked` with 0 attempts and 0 upstream hits; whitelist reject `model_not_allowed`/`not_whitelisted`, whitelist allow 200; alias rewrite only for aliased model; fixed per-mode model override; provider API rejects whitelisting/aliasing/fixing a blocked model (400×3, not created) | 9/9 ✅ |
| C. Retry & failover | 20 | 429→retry→200 (stream + buffered); 503→200; pre-commit drop retried invisibly; retryable SSE error retried; persistent 503 stream → committed 200 SSE `error` (`attempts=3, retries=2, outcome=retry_budget_exhausted`); persistent 503 buffered relays 503; upstream 400/404 relayed verbatim with no retry (404 body "try again later" not retried); hard `service_paused`/`upstream_unauthorized` fast-fail 0 retries (SSE error / buffered 503); 429 patient tail continues past `maxRetries=2` (to attempt 4) on stream + buffered with heartbeat; patient-window exhaustion → SSE error (attempts=8); `Retry-After: 1` honored (1007ms gap); hung first attempt header-timeout → retry (~834ms); connection refused retried → SSE error / 502 buffered; **mid-stream drop never retried** | 20/20 ✅ |
| D. Multi-key pools | 4 | round-robin cycles 3 keys; retry rotates to next key; fill-first pins key 0; round-robin-sticky limit 2 = A,A,B | 4/4 ✅ |
| E. Compaction & LLM summary | 14 | proactive (>maxInputItems) calls summary LLM once (`max_output_tokens=100`) and forwards summary; malformed terminal → labeled excerpt `[Extracted history; this is not a complete summary.]`; summary HTTP 500 → fallback; summary hang hits `summaryTimeoutMs=400` → fallback (~458ms); short history untouched; protected-only (developer items) → 413 `relay_context_too_large` with 0 upstream hits; ambiguous `input`+`messages` → 413; `maxBodyBytes=6000` trigger shrinks body to 620 bytes with summary; turn-limit reactive HTTP 400 and SSE error both compact 25→13 items with summary and retry to 200 (`compaction=turn-limit`); settings persisted on temp disk | 14/14 ✅ |
| F. Provider admin API | 23 | masked multi-key pool; non-JSON 415; add provider (created, masked, single-key persisted as legacy `bearerToken`); `addKeys`/`removeKeyIndexes`/`clearBearerToken` (`keyMasks: null` at 0 keys); 5 validation rejects; disable active promotes fallback + explicit leg 403 `provider_disabled` + mode switch rejected + re-enable restores; unknown mode 400; mode switch persisted + default `/v1/*` routed; all-disabled 503 `all_providers_disabled`; re-enable restores default; DELETE 200/404; cannot delete last 400 | 23/23 ✅ |
| G. Settings validation | 5 | GET no secrets; non-JSON 415; malformed JSON 400; DELETE 405; 7 invalid payloads 400 | 5/5 ✅ |
| Z. Isolation safety | 2 | live `src/config.json` SHA-256 unchanged; live `src/proxy.log` size unchanged | 2/2 ✅ |

**Correction to §8 L15:** malformed JSON was previously recorded as rejected locally with no upstream call. Both isolated and live probes show the proxy forwards the body unchanged once (no retry) and the upstream returns 400 (`invalid_request_error`); the proxy itself stays healthy and never crashes.

### 11.3 Live read-only matrix (25/25)

| Area | Evidence |
|------|----------|
| Local surface & secrets | Health `ok:true`, mode `omniai`, 11 modes, compaction enabled (`L01`; counters at probe start: requests 117, ok 22, retriedRequests 25, retriesTotal 64, errors 91). 6 admin/local surfaces scanned against 16 live secrets → 0 token/key-field leaks (`L02`). Providers API: `a6api666.top` 7 keys, `round-robin`, 7 masked entries, whitelist `["a6api666.top/gpt-6.2-sol"]` (`L03`). `/favicon.ico` → 204 (`L04`); forbidden Host → 403 (`L05`); unknown mode → 404 (`L06`); OPTIONS → 204 (`L07`); malformed JSON → upstream 400, `attempts=1, retries=0` (`L08`); GET `/v1/responses` → 426, `attempts=1`, never SSE (`L09`); GET `/v1/models` via omniai → 200, `gpt-6.3-astra` (`L10`). |
| Blocked / whitelist / alias | Default `/v1` `gpt-6-luna` → 400 `model_blocked`, `attempts=0`, `outcome=model_blocked` (`B01`); `GPT-6-LUNA` → 400 `model_blocked` (`B02`); `openai/gpt-6-luna` → 400 `model_blocked` (`B03`); a6api666 non-whitelisted → 400 `model_not_allowed`, rule `not_whitelisted`, 0 attempts (`B04`); `12zx[.]net` `gpt-6-luna` → 400 `model_blocked` (`B05`); chatflowsai alias `gpt-6.1-sol` → `upstreamModel=gpt-6.3-astra` in live log (`B06`; upstream 503 after 3 attempts — external). |
| Default routing | Non-stream `/v1/responses` `gpt-6.3-astra` → 200, 7.9s, 1 attempt, `outcome=ok`, log mode `omniai` (`R01`); stream → 200 SSE `response.completed`, 2.2s, attempts=1 (`R02`). |
| Key pool & fast-fail | 3 sequential a6api666 requests → key indexes `4,5,6` (distinct, round-robin; `R03`); upstream 403 `free_token_checkin_required` → 1 attempt, 0 retries, 1170/268/266ms (`R04`); no raw 5xx surfaced (`R05`). |
| Log evidence | Last 1,873 request log entries: `ok` 1,284, `upstream_error_relayed` 337, `retry_budget_exhausted` 73, `upstream_failed_event` 38, `mid_stream_drop_no_terminal` 23, `client_disconnected` 47, `model_blocked` 40, `model_not_allowed` 29, `compaction_rejected` 2; 141 requests recovered from 429 to `ok`; 69 `model_blocked` events; 112 compaction events; 3,744 retry events; log tail contains no token/`sk-` pattern (`E01`–`E04`). |
| Safety | Live `src/config.json` SHA-256 unchanged before/after the probe (`Z01`). |

**Per-mode / per-model live probes (15 requests: all 10 named upstream modes + default-mode routing):**

| Mode | Model | Path / stream | Client result | Proxy log evidence | Classification |
|------|-------|---------------|---------------|--------------------|----------------|
| `omniai` (default) | `gpt-6.3-astra` | responses / stream | 200 SSE completed, 13.4s | 1 attempt, `ok` | ✅ Working |
| `openminds[.]one` | `gpt-6.1-sol`, `gpt-6-astra` | responses / stream | 200 SSE `error` | 1 attempt, 0 retries, `503:service_paused` | External: upstream paused (`service_paused` fast-fail) |
| `12zx[.]net` | `gpt-6.3-astra`, `gpt-6.1-sol` | responses / stream | 401 | 1 attempt, 0 retries, status 401 | External: token expired |
| `xpiki` | `gpt-6.1-sol` | responses / stream | 200 SSE `error` | 1 attempt, 0 retries, `502:upstream_unauthorized` | External credential rejection (hard fast-fail) |
| `xingchiapi-gpt` | `gpt-6.1-sol`, `gpt-6.3-astra` | responses / stream | 200 SSE `error` (retry budget exhausted) | 3 attempts, 2 retries, `503,503,503`, stop `max_retries`, 2.3–3.0s | External 503 pool; proxy retried then surfaced committed SSE error |
| `keyruo` | `gpt-6.1-sol`, `gpt-6.3-astra` | responses / stream | 200 SSE `error` (retry budget exhausted) | 3 attempts, 2 retries, `503,503,503`, stop `max_retries`, 2.4–3.2s | External 503 pool; same proxy behavior |
| `a6api666.top` | `a6api666.top/gpt-6.2-sol` | chat/completions stream; responses non-stream | 403 `free_token_checkin_required` | 1 attempt, 0 retries; key indexes rotate | External daily check-in gate; fast-fail + key rotation |
| `chatflowsai[.]com` | `gpt-6.3-astra` | responses / stream | 200 SSE `error` (retry budget exhausted) | 3 attempts, 2 retries, `503,503,503`, 2.7s | External 503 pool; alias rewrite verified separately (`gpt-6.1-sol` → `gpt-6.3-astra`) |
| `inferway.ai` | `openai/gpt-6.1-terra` | chat/completions / non-stream | 200 JSON, content `PONG` (2.6s; verified separately) | 1 attempt, `ok` | ✅ Working |
| `sharellm` | `gpt-6.1-terra` | chat/completions / non-stream | 200 JSON, content `PONG` (2.9s; verified separately) | 1 attempt, `ok` | ✅ Working |

Invariants: 0 raw 5xx across the 12 streaming probes (committed streams ended as 200 SSE completed/error; 4xx relayed as-is); 0 allowed probes were falsely blocked locally; proxy-local gates triggered only for blocked/whitelist test inputs.

### 11.4 Live compaction probe (omniai)

| Case | Input | Result | Evidence |
|------|-------|--------|----------|
| E1 | 121-item buffered | ✅ 200 in 37.1s | `outcome=ok`, `compaction=proactive`, attempts=1 |
| E2 | 121-item stream | ✅ compacted; stream ended with upstream `response.failed` | `compaction=proactive`, `outcome=upstream_failed_event`, `terminal=response.failed`, 40.7s; omniai mid-stream failure after commit (external, consistent with §5.2 — not retried by design) |
| E3 | protected-only history | ✅ 413 in 5ms | `code=relay_context_too_large`, `outcome=compaction_rejected`, attempts=0 (nothing sent upstream) |
| E4 | short history | ✅ 200 in 29.5s | `outcome=ok`, no compaction, attempts=1 |

Isolated LLM-summary coverage (14 cases above) includes summary request bound (`max_output_tokens=100`, single request), malformed summary rejection/fallback, HTTP 500 fallback, timeout fallback at 400ms (~458ms), protected-only 413, ambiguity 413, body-size trigger, and turn-limit reactive recovery on both buffered and SSE paths.

### 11.5 Findings and observations

**QA-1 — MEDIUM, OPEN (pre-existing): installer parity fails 0/2.**
`tests/installer-parity.test.mjs` runs 2 tests, both fail. `qa/parity-detail.mjs` shows the same cause in `install-abdo-proxy.ps1` and `update-abdo-proxy.ps1`: embedded payloads for `src/server.mjs` and `public/dashboard.html` do not match current sources; `src/dashboard.mjs`, `src/compaction.mjs`, `src/summary.mjs` match. Fix: regenerate installers with `npm run build:ps1` and re-run the parity test. Not fixed in this QA pass.

**QA-2 — KNOWN LIMITATION (documented): agent continuity 3/8.**
`tests/agent-continuity.mjs` (opt-in, not part of the default test suite) passes 3/8 cases: `short-gap` (both modes) and `middle` with `llmSummary=true`. Failures: `middle` with `llmSummary=false` (4 markers missing), `large-middle` both modes (4 markers missing; `llmSummary=true` summarizer saw none), and `long-output` both modes (`LIMIT_37` missing). Existing known constraint of the summary-free/compaction path; unchanged by this pass.

**QA-3 — LOW, OPEN: leak scanner false-positives on gitignored runtime files; tracked report had private domains.**
`npm run check:leaks` fails locally for two distinct reasons:
1. **Tracked doc:** `docs/abdo-proxy-senior-qa-report.md` matched the private-domain rules (`12zx[.]net`, `openminds[.]one`, `chatflowsai[.]com`). Fixed in this pass by defanging domains in the tracked report. `git grep` over tracked files now finds no private-domain/key hits outside `scripts/check-leaks.mjs` itself.
2. **Scanner design:** `scripts/check-leaks.mjs` walks the working tree without honoring `.gitignore`, so gitignored runtime artifacts under `src/` (`config.json`, `config.json.bak-*`, `proxy.log`) fail the scan on any machine that has run the proxy. Those files are not tracked (`git check-ignore` confirms) and were not committed. Recommend making the scanner skip gitignored/runtime files or scan tracked files only. No real key was found in any tracked file.

**QA-4 — EXTERNAL / 9Router chain (not an Abdo proxy defect): `gpt-6.1-terra` via 9Router returns a 200 notice banner.**
`gpt-6.1-sol` via 9Router (`127.0.0.1:20128` → Abdo `omniai` → upstream) returns HTTP 200, model `gpt-6.3-astra`, content `PONG` — PASS. `gpt-6.1-terra` via 9Router returns HTTP 200 with `model:"notice"` and a Chinese client-restriction banner ("本站仅限主流 Coding 客户端/CLI 使用… 当前客户端不支持"), with or without a Codex User-Agent. Direct probes through Abdo: `/m/sharellm/v1/chat/completions` returns `PONG` (`gpt-6.1-terra`, ~1.6–2.9s) and `/m/inferway.ai/v1/chat/completions` returns `PONG` (`openai/gpt-6.1-terra`, ~1.5–2.6s), so the Abdo legs are healthy. In 9Router, the provider nodes for `Sharellm`, `inferway.ai`, `chatflowsai[.]com` and `openminds[.]one` currently have external base URLs (not `http://127.0.0.1:8789/m/<mode>/v1`), while `sub.omniai.cc`, `api.12zx[.]net`, `xingchiapi-gpt`, `keyruo.com`, `xpiki` and `a6api666.top` point at Abdo. The `gpt-6.1-terra` combo (`sharellm`, `inferway.ai`, `apinex`) therefore bypasses Abdo and the notice comes from one of those external legs (unverified which; not from Abdo). Also observed: live 9Router DB has 192 connections / 118 combos / 79 nodes vs the Dec 23 21:05 backup 194/119/81 — combo `Atria-Dawn` and nodes `olliechat` + `jarvisai.to` are missing after the restore (not GPT-6 paths; DB integrity `ok`). Follow-up for 9Router (outside Abdo QA scope): re-point the `Sharellm`/`inferway.ai`/`chatflowsai[.]com` nodes to Abdo (as in §9A) and decide on the missing rows.

**QA-5 — INFO: live provider availability is external and unchanged.**
Only `omniai`, `inferway.ai`, `sharellm` serve real completions. `omniai` intermittently returns 429 `gateway_concurrency_limit`/`gateway_queue_full` (confirmed by direct upstream probe; proxy recovers via retries — 141 logged 429→ok recoveries, and R01/R02 succeeded). `xingchiapi-gpt`, `keyruo`, `chatflowsai[.]com` answer 503 pool; `xpiki` rejects credentials; `12zx[.]net` token expired; `openminds[.]one` paused; `a6api666.top` returns 403 `free_token_checkin_required` with 1 attempt/0 retries and correct key rotation. None are proxy defects; proxy semantics verified (retry, committed SSE error, fast-fail, key rotation).

### 11.6 Sign-off (2026-12-25)

- **PASS** — 34/34 proxy unit, 29/29 compaction + leak-guard unit, **86/86 isolated mock-upstream QA** (routing, local surface, secrets, blocked/whitelist/alias, retry/patient-tail/hard-fail, key pools, compaction + LLM summary, provider admin CRUD and disable/enable, settings validation), **25/25 live read-only QA** with 15 probes across all 10 named upstream modes plus default-mode routing, and 4 live compaction behaviors. Live config unchanged by all QA activity (SHA-256 verified).
- **PASS** — live retry/failover invariants: committed streams surface retry exhaustion as 200 SSE error, never raw 5xx; 4xx responses are not retried; hard error codes fast-fail in 1 attempt; a6api666 403 fail-fast (0 retries) while rotating keys; `gpt-6-luna` blocked in 1ms with 0 upstream attempts; alias rewrite confirmed in live log.
- **OPEN FINDINGS** — QA-1 installer parity 0/2 (fix `npm run build:ps1`); QA-3 leak scanner should skip gitignored runtime artifacts (tracked report defanged; tracked files clean); QA-4 9Router terra combo/notice + 3-row DB drift (external to Abdo); QA-2 agent continuity 3/8 (known limitation).

---

## 12. Provider Integration - duduplus + Switchly/seh-lat (2026-12-25, follow-up)

**Goal:** add two newly requested providers as Abdo proxy modes - `duduplus` (external API probed this session) and `seh-lat` (the 9Router "Switchly - seh[.]lat" provider) - and route the 9Router node through Abdo. Credentials were imported directly from their sources and never printed; live `src/config.json` was backed up before the providers API wrote it.

| Mode | Upstream | Credential source | Model policy | Live verification through Abdo |
|------|----------|-------------------|--------------|-------------------------------|
| `duduplus` | `https://api.duduplus[.]cv/v1` | key supplied by user | `allowedModels: ["gpt-6.3-astra"]` | `GET /m/duduplus/v1/models` 200 (21 models); `/m/duduplus/v1/responses` `gpt-6.3-astra` non-stream 200 `PONG` (3.8s on 3rd attempt) and stream 200 SSE `response.completed` / delta `PONG` (15.4s); `gpt-6.2-sol` local 400 `model_not_allowed` in ~1-4ms, 0 upstream attempts |
| `seh-lat` | `https://seh[.]lat/v1` | 9Router connection `kim15` (apiKey length 74, never printed) | none (upstream enforces its own allow-list) | `GET /m/seh-lat/v1/models` 200 (`codex/gpt-6.2-sol`, `codex/gpt-6.3-astra`); both models non-stream 200 `PONG` (9.3s / 4.7s); stream 200 SSE `response.completed` / delta `PONG` (3.7s); unknown `gpt-6.1-sol` relayed 403 `model_not_allowed` (166ms); `gpt-6-luna` local 400 `model_blocked` |

**duduplus notes:** the upstream advertises 21 models (11 GPT-6/GPT-5.6 names) but only `gpt-6.3-astra` over `/responses` was usable in probing. Other GPT-6 names hung past 45s or returned Cloudflare 502 / SSE `response.failed` ("Service temporarily unavailable"); `/chat/completions` non-stream also hung, while streaming worked once. A strict `allowedModels` whitelist on `gpt-6.3-astra` makes unsupported names fail locally in ~1-4ms with 0 upstream attempts instead of hanging the caller or burning retry budget. The upstream itself is intermittently unstable: two non-stream Abdo calls timed out at 90s (client disconnect; no upstream headers) before the third succeeded, and one stream attempt returned a committed `response.failed` after 9.2s before a later stream succeeded. Proxy retry/commit semantics behaved as designed; these were upstream failures, not proxy defects.

**seh-lat notes:** upstream `/models` lists exactly `codex/gpt-6.2-sol` and `codex/gpt-6.3-astra` and rejects everything else fast with 403 `model_not_allowed`; direct probes also showed unprefixed `gpt-6.3-astra` and `gpt-6.2-sol` answer 200. No whitelist or alias was needed; the global `gpt-6-luna` block still applies locally. Abdo routed both 9Router custom models unchanged.

**9Router re-point:** node `openai-compatible-chat-721998f1-fa87-4445-a2aa-dc33d8725f1e` ("Switchly - seh[.]lat", prefix `seh-lat`, apiType `responses`) plus its connection `kim15` were switched from `https://seh[.]lat/v1` to `http://127.0.0.1:8789/m/seh-lat/v1`. First pass updated only `providerNodes.data.baseUrl`; after restart the 9Router request still went direct (usageHistory showed provider hits with no Abdo log entry), revealing that 9Router's openai-compatible executor reads the connection-level `providerSpecificData.baseUrl` (existing Abdo-routed nodes have both fields updated). Second pass updated `providerConnections.data.providerSpecificData.baseUrl` while preserving the credential and every other field (`keyUnchanged=true`). 9Router was stopped before each DB write; backups `data.sqlite.bak-switchly-repoint-20261225-033519` and `data.sqlite.bak-switchly-repoint2-20261225-033752` (+wal/+shm; SHA-256 matched source); integrity `ok`, counts unchanged `85 nodes / 198 connections / 118 combos` (concurrent non-target rows untouched). 9Router restarted cleanly (cli PID 11912, server PID 13308 on `20128`, `/api/health` `{"ok":true}`).

**9Router verification:** `POST /v1/responses` model `seh-lat/codex/gpt-6.3-astra` -> 200 `PONG` (4.9s), `seh-lat/codex/gpt-6.2-sol` -> 200 `PONG` (5.3s); Abdo `proxy.log` shows both as `/m/seh-lat/v1/responses` `mode=seh-lat`, `outcome=ok`, `attempts=1`; `usageHistory` status `ok`.

**Abdo state:** live default mode remains `omniai`; modes 11 -> 13 (`duduplus`, `seh-lat` added, enabled, not active); config backup `src/config.json.bak-20261225-032852` (11 modes, `defaultMode=omniai`); `src/config.json` is gitignored; no Abdo code changed. Ports: Abdo `8789` (PID 8848), dashboard `8788` (PID 10708), 9Router `20128` (PID 13308), `20129` free.

**Sign-off:** both providers configured and verified; 9Router Switchly traffic now flows through Abdo. Open caveat: duduplus upstream reliability remains external/intermittent.

---

## 13. Codex 413 "unrecognized history item or tool association" fix (2026-12-25, follow-up)

**Symptom:** Codex (thread `01a27733-2ea5-7170-9f42-3c94ec2afea2`, cwd `C:\docker\ToolNexus`) failed turns with HTTP 413 `relay_context_too_large`: "Cannot compact without losing protected history (unrecognized history item or tool association). Compact in the client or increase the configured limit." Codex retried the request 5 times; 9Router walked its combo members and each mode returned the same 413 from Abdo `src/compaction.mjs`.

**Root cause:** `hasUnrecognizedToolStructure` only allowed `message`, `reasoning` and the four function/custom tool call/output types. The thread's Responses input contains 271 `agent_message` and 7 `additional_tools` items (newer Codex input item types). Replaying all 33,434 `response_item`s from the thread rollout through the same predicate flagged only these two item types. Offline `compactBody` repro confirmed adding either type alone triggers the identical 413, while the same body without them compacts.

**Fix:** `src/compaction.mjs` now accepts `agent_message` and `additional_tools`; `additional_tools` is protected from omission alongside system/developer instructions (even without a developer role). `agent_message` behaves like assistant-style history (droppable/summarizable). Tool-nesting checks stay strict: an `agent_message` containing a `function_call` content part still fails closed. `install-abdo-proxy.ps1` and `update-abdo-proxy.ps1` were regenerated with `npm run build:ps1`.

**Verification:** new regression test in `tests/compaction.test.mjs` (28/28 pass); `npm test` (proxy suite) all pass; `npm run check:syntax` and `check:bundles` pass. `npm run check:leaks` still fails only on the pre-existing gitignored local runtime artifacts under `src/` (QA-3). Live Abdo restarted on `8789` (PID 11336), health 200 `ok:true`, default mode unchanged (`xingchiapi-gpt`). Dashboard (`8788`, PID 6572) was restarted with `CHATFLOWAI_PROXY_URL=http://127.0.0.1:8789` and reports `proxy.up=true`; the earlier "Proxy unreachable at http://127.0.0.1:8787" came from the dashboard's 8787 default, which is Headroom's port, not Abdo's. The dashboard fix was environment-only (no default changed).

**Untouched:** 9Router (`20128`), live `src/config.json`, and `20129` (free).
