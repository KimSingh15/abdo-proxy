# Abdo Proxy — Senior QA Report (Full Regression)

Date: 2026-12-24
Scope: Abdo proxy on `127.0.0.1:8789` (PID `5908`), dashboard on `127.0.0.1:8788` (PID `5220`), 9Router on `127.0.0.1:20128` (PID `11244`). Retry relay retired (0 listeners on `20129`).
Method: Expected outcomes defined before execution. Offline suites run from the repo; live tests use tiny synthetic requests only. No live config was mutated for testing. Credentials are never printed. Live default mode during the run: `omniai` (healthy).

---

## 1. Executive summary

| Area | Result | Notes |
|---|---|---|
| Offline automated suites (`npm test`) | **PASS 59/59** | 29 compaction + leak-guard, 30 proxy integration |
| Provider reachability (7 modes) | **1/7 healthy** | Only `omniai` completes; 6 fail upstream-side (not Abdo defects) |
| Negative / hardening (14 checks) | **PASS 14/14** | Blocked/whitelist/invalid-JSON/Host/settings/size all enforced |
| Retry + fail-fast + hard-failure (live) | **PASS 5/5** | Bounded retries, 1-attempt hard failures, exhausted budget surfaced |
| Compaction (live, omniai) | **PASS 4/4** | Proactive compact on 121 items, streaming, 413 protected-only, no-op short |
| LLM summary logic (live harness) | **PASS 9/9** | Success path + 503/timeout/malformed fallback + shape + disabled |
| Turn-limit recovery (live harness) | **PASS 1/1** | Upstream turn-limit → forced compact → retry succeeds |
| Secret leak check (6 read surfaces) | **PASS 6/6** | 7 provider tokens loaded, 0 leaked |
| 9Router Codex path (`gpt-6.1-sol`) | **PASS** | HTTP 200, `PONG`, full SSE, ~2.9s |
| Agent continuity probe (known HOLD) | **3/8 pass** | 5 cases lose markers at compaction boundary — pre-existing HOLD |

**Bottom line:** All client-facing proxy logic (routing, model blocking/whitelisting, aliases, retries, fail-fast, hard-failure handling, proactive/turn-limit compaction, LLM summary + fallbacks, secret hygiene) behaves correctly on positive and negative scenarios. The only failing external path is upstream provider availability (6 of 7 modes fail upstream-side). One pre-existing known gap remains on HOLD: long-history task continuity (`tests/agent-continuity.mjs` 3/8) — unrelated to the retry/fail-fast work and tracked separately.

---

## 2. Environment

- Proxy: `http://127.0.0.1:8789` (health `ok=true`, mode `omniai`, compaction `true/120`).
- Config: `defaultMode=omniai`, `maxRetries=2`, `retryBudgetMs=8000`, `blockedModels=['gpt-6-luna']`, compaction enabled `120/40`, `llmSummary=true`, `summaryTimeoutMs=10000`, `summaryMaxOutputTokens=400`.
- Modes: `default`, `openminds.one`, `12zx.net`, `xpiki`, `omniai`, `xingchiapi-gpt`, `keyruo`, `a6api666.top`. `a6api666.top` whitelists only `gpt-6.2-sol` (provider-prefixed). `12zx.net` adds own block `gpt-6-luna`.

---

## 3. Offline automated suites

Command: `npm test`

| Suite | Result |
|---|---|
| `tests/compaction.test.mjs` + `tests/leak-guard.test.mjs` | **29/29 pass** |
| `tests/proxy.test.mjs` (integration) | **30/30 pass** |

Covered in the 30 proxy integration tests include: healthy SSE passthrough, 429/503 transient retries, pre-commit drop/error retries, non-retryable 400/404 pass-through, hard-failure streaming (503 `service_paused`, 502 `upstream_unauthorized`) → committed SSE error with no retry, parse/retry-budget exhaustion (streaming + buffered + pre-commit SSE + empty stream), wall-clock retry budget stopping before `maxRetries`, heartbeats, client disconnect, slow-first-attempt early headers, multi-mode routing/switch, model aliases, blocked/allowed model local rejection, dashboard provider/settings APIs, and proactive + turn-limit compaction.

Note: `npm run check` also includes `check:leaks`, which intentionally fails in the live workspace because ignored runtime files (`src/config.json`, `src/proxy.log`) hold real values; release checks must run from a clean snapshot (previously verified green there, including installer parity 2/2).

---

## 4. Provider model availability (live)

Each mode: `GET /v1/models` and a tiny generation (`PONG`) through Abdo.

| Mode | `/v1/models` | Generation | Verdict |
|---|---|---|---|
| `omniai` | 200 `[gpt-6.3-astra]` | 200 JSON-ok (2024ms) | **HEALTHY** |
| `xingchiapi-gpt` | 200 | 503 `api_error` (3435ms) | Upstream unavailable |
| `keyruo` | 200 | 503 `api_error` (3268ms) | Upstream unavailable |
| `xpiki` | 200 `[gpt-6.1-sol]` | 502 `upstream_unauthorized` (2511ms) | Upstream auth/availability |
| `a6api666.top` | 401 | 401 `invalid_api_key` (964ms) | Upstream credential rejected |
| `openminds.one` | 503 | 503 `service_paused` (951ms) | Upstream paused |
| `12zx.net` | 401 | 401 `one_api_error` (1065ms) | Upstream credential/error |

Observations:
- The blocking/fail-fast behaviour is verified by these failures: see §6.
- `a6api666.top` only whitelists `gpt-6.2-sol`; that model passes local policy but the upstream rejects the provider credential with 401. The 401 is a non-retryable hard failure and is relayed without retry.

---

## 5. Negative / hardening scenarios (live)

| ID | Scenario | Expected | Actual | Verdict |
|---|---|---|---|---|
| C1 | Global blocked model `gpt-6-luna` | 400 `model_blocked`, no upstream | 400 `model_blocked` | PASS |
| C1b | Blocked case-insensitive + provider prefix `openai/gpt-6-LUNA` | 400 `model_blocked` | 400 `model_blocked` | PASS |
| C2 | Whitelist rejection (`a6api666.top` + `gpt-6.1-sol`) | 400 `model_not_allowed` | 400 `model_not_allowed` | PASS |
| C2b | Whitelisted `gpt-6.2-sol` passes local policy | not local 400 | 401 upstream `invalid_api_key` | PASS |
| C3 | Missing model on whitelisted provider | 400 `missing_model` | 400 `missing_model` | PASS |
| C4 | Invalid JSON body | 4xx | 400 | PASS |
| C5 | Forbidden `Host: evil.example.com` | 403 | 403 (raw `node:http`) | PASS |
| C6 | Unknown mode `/m/doesnotexist/...` | 404 `unknown proxy mode` | 404 | PASS |
| C7 | GET `/v1/responses` (POST-only) | non-2xx | 426 | PASS |
| C8 | Settings body > 4KB cap | 413 | 413 | PASS |
| C9 | Settings wrong content-type | 415 | 415 | PASS |
| C10 | Settings compaction `min > max` | 400 | 400 `minInputItems cannot exceed maxInputItems` | PASS |
| C11 | Health OK after negatives | 200 `ok:true` | 200 `ok:true` | PASS |
| C12 | `favicon.ico` local only | 204 | 204 | PASS |

C5 note: Fetch cannot override the `Host` header, so it was verified with a raw `node:http` request; it correctly returns 403.

---

## 6. Retry, fail-fast and hard-failure logic (live, streaming Codex path)

| Mode | HTTP | Elapsed | Outcome / attempts | SSE result | Verdict |
|---|---|---|---|---|---|
| `omniai` | 200 | 1930ms | `ok`, attempts=1, retries=0 | `response.completed` | PASS |
| `xpiki` | 200 | 1764ms | `upstream_error_relayed`, attempts=1, hardFailure | committed SSE `upstream_unauthorized` 502 | PASS |
| `xingchiapi-gpt` | 200 | 3074ms | `retry_budget_exhausted`, attempts=3, retries=2, stop=`max_retries` | committed SSE `api_error` 503 | PASS |
| `keyruo` | 200 | 3200ms | `retry_budget_exhausted`, attempts=3, retries=2, stop=`max_retries` | committed SSE `api_error` 503 | PASS |
| `a6api666.top` | 401 | 867ms | `upstream_error_relayed`, attempts=1, hardFailure | upstream 401 relayed raw | PASS |

Verified properties:
- Hard-failure codes (`service_paused`, `upstream_unauthorized`, `invalid_api_key`, `insufficient_quota`) override status-based retry → **1 attempt**.
- Persistent retryable 503 is bounded by `maxRetries=2` → 3 total attempts, then surfaces the last failure (no infinite loop).
- Streaming 5xx is delivered as a committed `200` SSE `error` event so 9Router's combo peek fails over immediately; buffered and uncommitted 4xx keep the real HTTP status.
- All retry decisions were corroborated against `src/proxy.log` request/retry events.

---

## 7. Compaction logic (live, omniai)

| ID | Scenario | Expected | Actual | Verdict |
|---|---|---|---|---|
| E1 | 121-item history, buffered | Compacted successfully | HTTP 200, 8090ms, `outcome=ok`, `compaction=proactive`, attempts=1 | PASS |
| E2 | 121-item history, streaming | Compacted + stream completes | HTTP 200, 19964ms, `completed=true`, `compaction=proactive`, terminal `response.completed` | PASS |
| E3 | 130 protected-only developer items | Reject with 413, 0 upstream attempts | HTTP 413, 6ms, `relay_context_too_large`, `outcome=compaction_rejected`, attempts=0 | PASS |
| E4 | Short history (< minItems) | No compaction, normal 200 | HTTP 200, 5738ms, `outcome=ok`, `compaction=(none)`, attempts=1 | PASS |

Observation: violation of the byte budget is rejected locally before any upstream call (E3, 6ms, 0 attempts). Proactive compaction triggers only when history length or body size crosses configured thresholds.

---

## 8. LLM summary logic (live harness against real `src/server.mjs`)

Isolated Abdo instance pointed at a local mock upstream so the summary call is observable. 9/9 pass.

| ID | Scenario | Expected | Actual | Verdict |
|---|---|---|---|---|
| S1 | Summary success | 1 summary call, marker in compacted history | 200, summaryCalls=1, marker=true, excerpt=false (46ms) | PASS |
| S2 | Summary upstream 503 | Graceful fallback, request succeeds | 200, summaryCalls=1, marker=false, excerpt=true | PASS |
| S3 | Summary timeout | Graceful fallback, request succeeds | 200, summaryCalls=1, fallback excerpt, ~520ms (timeout 500ms) | PASS |
| S4 | Summary malformed/incomplete | Graceful fallback | 200, summaryCalls=1, fallback excerpt | PASS |
| S5 | Summary request shape | `stream:true`, `store:false`, `max_output_tokens:400`, instructions + input | All present | PASS |
| S6 | `modelAliases` rewrites targeted model | `gpt-6.1-sol` → `gpt-6.3-astra` | model=`gpt-6.3-astra` | PASS |
| S7 | Alias leaves unlisted model untouched | `gpt-6.9-other` unchanged | model=`gpt-6.9-other` | PASS |
| S8 | Blocked model wins over alias/upstream | 400 `model_blocked`, 0 upstream | 400, upstream=0 | PASS |
| S9 | `llmSummary=false` | 0 summary calls, labeled excerpt | 200, summaryCalls=0, excerpt=true | PASS |

Key properties verified: bounded single summary call per compaction; strict completion parsing (no coercion of malformed/incomplete output); failure always degrades to the explicitly labeled excerpt prefix (`[Extracted history; this is not a complete summary.]`), never impersonating a user or silently dropping history; timeout bounded by `summaryTimeoutMs`; alias rewrite does not bypass the blocked-model deny-list.

Turn-limit recovery (live harness): first upstream call returns `400 session_turn_limit_exceeded`; Abdo forces compaction and retries → **HTTP 200**, log shows `compaction=turn-limit` + `outcome=ok`, 3 upstream calls (1 summary + 2 main). **PASS**.

---

## 9. Secret hygiene

| Surface | HTTP | Bytes | Leaked provider secrets | `hasToken` bool |
|---|---|---|---|---|
| `127.0.0.1:8789/` | 200 | 5176 | 0 | yes |
| `/__chatflowai/health` | 200 | 5620 | 0 | yes |
| `/__chatflowai/status` | 200 | 5620 | 0 | yes |
| `/__chatflowai/providers` | 200 | 4936 | 0 | yes |
| `127.0.0.1:8788/api/data` | 200 | 117519 | 0 | yes |
| `127.0.0.1:8788/` | 200 | 129750 | 0 | n/a |

7 provider tokens loaded from config; 0 appeared in any response. **PASS 6/6.**

---

## 10. 9Router end-to-end (Codex path)

`POST http://127.0.0.1:20128/v1/responses`, model `gpt-6.1-sol`, `stream: true`, auth via 9Router key (not printed):

- **HTTP 200 in 2871ms**, 11 events, deltas `"PONG"`, `response.completed` text `"PONG"`.
- Event sequence complete: `response.created, response.in_progress, response.output_item.added, response.content_part.added, response.output_text.delta, response.output_text.done, response.content_part.done, response.output_item.done, response.completed`.
- **PASS** — real task outcome, not just HTTP 200.

---

## 11. Known gap / HOLD — agent task continuity

`node tests/agent-continuity.mjs` (not part of `npm test`): **3/8 pass**, 5 fail.

| Case | llmSummary | Result |
|---|---|---|
| short-gap | false | pass (no missing markers) |
| short-gap | true | pass (marker visible to summarizer, retained) |
| middle | false | fail — missing `IRIS-24`, `parser.mjs`, `tools/birch.mjs`, `LIMIT_37` |
| middle | true | pass (all 4 markers visible to summarizer and retained) |
| large-middle | false | fail — missing 4 markers |
| large-middle | true | fail — 0 markers visible to summarizer, all 4 missing |
| long-output | false | fail — missing `LIMIT_37` |
| long-output | true | fail — 0 markers visible to summarizer, `LIMIT_37` missing |

Interpretation: LLM summary rescues the `middle` case (markers delivered to the summarizer are retained). It does not rescue `large-middle` and `long-output` because the relevant markers are not included in the summarizer input at all (`visibleToSummarizer: []`), so compaction drops them. This is the pre-existing compaction-continuity HOLD, separate from retry/fail-fast work; not a regression from the current fix.

---

## 12. Other observations

- Live default mode is `omniai` (config changed from `xingchiapi-gpt` after the last restart). `omniai` is the only healthy upstream; behaviour is correct.
- 9Router `/v1/models` timeout (>30s) was previously observed and remains outside this proxy's scope; explicit-model requests work.
- Provider-side failures (`xingchiapi-gpt`, `keyruo`, `xpiki`, `a6api666.top`, `openminds.one`, `12zx.net`) are upstream/credential availability issues, not Abdo defects. Abdo correctly reports and fails fast on each.

---

## 13. Sign-off

- **PASS** — model blocking/whitelisting, aliasing, retries, fail-fast, hard-failure handling, compaction (proactive + turn-limit + budget rejection), LLM summary logic with all fallbacks, secret hygiene, and the 9Router Codex path.
- **OPEN (HOLD, pre-existing)** — long-history task continuity in `tests/agent-continuity.mjs` (3/8).
- **EXTERNAL** — upstream provider availability (only `omniai` healthy at test time).
