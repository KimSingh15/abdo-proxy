# Abdo Proxy — Senior QA Report (2026-12-24)

Scope: running proxy on `127.0.0.1:8789` (merged `main` @ `0d9e0ab`), dashboard on 8788.
Method: test cases and expected outcomes defined below **before** execution. Offline suites run
on an isolated copy (real config/logs excluded); live tests use tiny synthetic requests only.
No live configuration was mutated for testing. Credentials are never printed.

## Test matrix (expected outcomes defined in advance)

### A. Offline automated suites (isolated copy)

| ID | Scenario | Expected |
|---|---|---|
| A1 | `npm run check` (syntax, leak guard, installer parity, compaction + proxy integration) | All pass, 0 fail/skip |
| A2 | `tests/agent-continuity.mjs` (task-context retention probe) | Known-issue probe: document pass/fail per case (not part of `npm test`) |

### B. Live proxy surface (8789) — positive

| ID | Scenario | Expected |
|---|---|---|
| B1 | `GET /__chatflowai/health` | 200, `ok:true`, compaction settings present |
| B2 | `GET /__chatflowai/providers` + dashboard `/api/data` | 200; provider tokens **absent** (only `hasToken` booleans) |
| B3 | Root `GET /` | 200 mode info, no tokens |

### C. Live proxy surface — negative / hardening

| ID | Scenario | Expected |
|---|---|---|
| C1 | Blocked model `gpt-6-luna` (global blocklist) | 400 `model_blocked`, zero upstream calls |
| C2 | Missing `model` field | 400 `missing_model` |
| C3 | Invalid JSON body | 4xx (not 200), proxy stays healthy afterwards |
| C4 | Forbidden `Host` header | 403 |
| C5 | Unknown mode `/m/doesnotexist/v1/...` | Error (no silent fallback to default upstream) |
| C6 | Health still OK after all negative tests | 200 |

### D. Provider models (per mode, via Abdo)

| ID | Scenario | Expected |
|---|---|---|
| D1 | `GET /m/<mode>/v1/models` for xpiki, omniai, xingchiapi-gpt, keyruo, a6api666.top, jarvisai.to | 200 + gpt-6 models listed (upstream permitting) |
| D2 | Tiny generation per mode (responses or chat per provider type) | 200 with reply, **or** a classified upstream failure (policy 403 / hang / unavailable) — never a proxy routing failure while another mode works |

### E. Compaction (live, via working `omniai` mode)

| ID | Scenario | Expected |
|---|---|---|
| E1 | 121-item history, buffered | 200; log shows `compaction=proactive` |
| E2 | 121-item history, streaming SSE | 200 stream ending in `response.completed`; log `compaction=proactive` |
| E3 | 121 protected-only developer items | 413 `relay_context_too_large`, zero upstream attempts |
| E4 | Short history (< 40 items) | 200, no compaction event |
| E5 | `llmSummary` enabled path (E1/E2 run under live config) | Request completes (generated summary or labeled-excerpt fallback) |

Retry-on-turn-limit, retry storms, summary malformed/timeout handling, settings persistence
rollback, duplicate/ambiguous history rejection and disabled-compaction pass-through are
covered by the offline integration suite (A1) and are not safely forceable on the live proxy.

## Results

Executed 2026-12-24 against main @ `0d9e0ab`, live proxy on 8789.

### A. Offline suites — PASS

`npm run check` on an isolated copy (runtime config/logs excluded): syntax OK, leak check
PASSED, installer parity 2/2, compaction + leak-guard 29/29, proxy integration 20/20 —
**51/51, zero failures or skips**. The integration suite covers retry logic (429 queue-full,
502/503 storms, pre-commit stream drops, SSE error-event retry, client disconnect, heartbeats),
turn-limit recovery (buffered + SSE), blocked/allowed model policy, model alias/fixed-model
rewrites, settings validation and failed-save rollback, and provider CRUD persistence — all
against mock upstreams that capture exact outgoing requests.

A2 `tests/agent-continuity.mjs`: **3/8 pass, 5 fail (known limitation, unchanged)**. Long
histories with decisive facts in the middle of large gaps, and facts buried inside very long
tool outputs, can be dropped before the summarizer sees them (185→120 excerpt loses all
task markers; 541→120 loses them on both paths). Short gaps and the medium mock-summary case
pass. See `docs/compaction-agent-retest.md` for the full evidence. This is a context-loss
risk on very long coding sessions, not a crash/corruption defect.

### B/C. Live surface — PASS

| ID | Actual |
|---|---|
| B1 | Health 200, `ok:true`, compaction enabled, 120-item limit, 9 modes at test start, default `omniai` |
| B2 | Providers 200, dashboard `/api/data` 200 — **no provider token strings present in either response** |
| B3 | Root 200, no tokens |
| C1 | `gpt-6-luna` → **400 `model_blocked`** before any upstream call |
| C2 | Missing model → 400 |
| C3 | Invalid JSON → 400 |
| C4 | Forbidden `Host` header → 403 |
| C5 | Unknown mode → 404 (no silent fallback) |
| C6 | Health 200 after all negative tests |

### D. Provider models

| Mode | `/v1/models` | Tiny generation | Classification |
|---|---|---|---|
| omniai | 200, gpt-6 listed | ✅ 200 (4.7s) | Working |
| xingchiapi-gpt | 200, gpt-6 listed | ❌ 403 in 1.1s | Upstream policy `non_agent_workload_not_allowed` — rejects plain synthetic prompts; intended for real Codex tool sessions |
| keyruo | 200, gpt-6 listed | ❌ 403 in 0.9s | Same upstream policy |
| xpiki | 200, gpt-6 listed | ❌ Timeout >30s | Upstream generation hangs (models fine); Abdo log shows 46 attempts/304s ending in client disconnect in earlier runs |
| a6api666.top | 200, gpt-6 listed | ❌ 403 in 0.7s | `free_token_checkin_required` — its keys need the daily check-in |
| jarvisai.to | ❌ 404 | ❌ 404 `unknown proxy mode` | **Mode absent from Abdo** (present at B1 with 9 modes, gone by D — removed via dashboard during the test window). The 9Router `jarvisai.to` node still points to `/m/jarvisai.to/v1`, which now 404s instantly |

Routing/config is correct for every mode: each request reached its intended Abdo mode and
upstream (verified in Abdo's log). All D failures are upstream-side.

### E. Compaction (live via omniai) — PASS

| ID | Actual |
|---|---|
| E1 | 121 items buffered → 200 in 8.2s; log: `compaction=proactive`, 1 attempt, ok |
| E2 | 121 items streaming → 200, `response.completed` received; log: proactive, ok |
| E3 | 121 protected-only developer items → **413 `relay_context_too_large`**; log: `compaction_rejected`, **0 upstream attempts** |
| E4 | 4-item history → 200, **no compaction** in log |
| E5 | E1/E2 ran under the live `llmSummary:true` config and completed in a single attempt. Generated-summary vs excerpt-fallback is not externally distinguishable; offline SUM-02…05 mock tests verify both paths deterministically |

## Findings

1. **Medium — `jarvisai.to` dangling reference.** Abdo mode was removed (dashboard) but the
   9Router node still targets `/m/jarvisai.to/v1`. Effect: instant 404 when a combo reaches
   it; harmless to fallback order (it is last), but should be cleaned up — re-add the mode in
   Abdo or delete/repoint the 9Router node.
2. **Medium — retry churn delays failover.** In earlier 9Router-mediated tests Abdo logged
   25–46 attempts against hanging/403 upstreams (118–304s), so 9Router combo fallback engaged
   late. Direct-call tests fail fast; tuning retry-on-403/hang is recommended.
3. **Info — upstream-only failures.** xpiki generation hangs; a6api needs daily check-in;
   xingchiapi-gpt/keyruo reject non-agent synthetic prompts by design. None are Abdo defects.
4. **Known limitation (pre-existing).** Agent-continuity probe: 5/8 cases lose task facts in
   very long gaps/long tool outputs (see A2). Rollout caution for very long coding sessions.

## Verdict

| Area | Verdict |
|---|---|
| Offline regression suites (51 checks) | ✅ PASS |
| Live surface, hardening, token safety | ✅ PASS |
| Blocked-model logic | ✅ PASS (400 pre-upstream) |
| Retry logic | ✅ PASS (offline integration; live churn noted) |
| Compaction (proactive, streaming, rejection, pass-through) | ✅ PASS live + offline |
| LLM summary logic | ✅ PASS (offline deterministic; live completes) |
| Provider model availability | ⚠️ omniai working; others upstream-limited (policy/hang/check-in) |
| `jarvisai.to` route | ❌ Dangling — mode deleted, 9Router node stale |
| Very-long-history context retention | ⚠️ Known limitation (5/8 probe cases) |

**Overall: proxy logic passes senior QA. Remaining items are upstream availability, one stale
9Router endpoint, retry-churn tuning, and the documented long-history context limitation.**

---

## Addendum — Remediation (2026-12-24, after QA pass)

Findings 1 and 2 were fixed after the report above:

| Item | Action | Verification |
|---|---|---|
| Stale `jarvisai.to` refs | Removed from 9Router combos/provider nodes + Abdo config (backups taken) | DB scan: 0 `jarvisai.to` refs; 0 listeners on `20129` |
| Unbounded retry churn | Abdo finite budget: `maxRetries` (prod `2`), `retryBudgetMs` (prod `8000`); non-retryable hard codes (`service_paused`, `upstream_unauthorized`, `invalid_api_key`, `insufficient_quota`); 5xx streaming failures surfaced as committed `200` SSE `error` so 9Router fails over without its 3x status retries | Offline `npm run check` on clean snapshot: all pass — leak guard, installer parity 2/2, compaction + leak-guard 29/29, proxy integration **30/30** (10 new retry-budget/hard-failure cases). Live (Abdo log): xpiki → **1 attempt**, `200` SSE `upstream_unauthorized`; xingchiapi → 3 attempts (`max_retries`) then `200` SSE error; a6api 403 relayed raw; healthy `omniai` → real completion |
| `gpt-6.1-sol` had no healthy candidate | Added healthy `omniai/gpt-6.3-astra` at head of 9Router combo (DB backup taken) | `POST /v1/responses` `model: gpt-6.1-sol` → HTTP 200 with `PONG` in ~2.8s |
| Upstream availability | Still upstream-side: xingchiapi/keyruo 503 `api_error`, a6api daily check-in 403, openminds `service_paused`, xpiki 502 unauthorized; `omniai` healthy | Direct probes + Abdo log |
| Compaction continuity | Unchanged (separate HOLD) | `tests/agent-continuity.mjs` 3/8 |

Retry relay remains retired (nothing on `20129`; startup disabled).
