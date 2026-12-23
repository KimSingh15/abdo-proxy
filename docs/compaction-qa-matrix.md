# Compaction QA matrix

Run this matrix on an isolated test proxy and fixtures only. Never point it at the live proxy ports `8787`/`8788`. “Reject” means `relay_context_too_large` / HTTP 413 before response headers, or a terminal SSE error if streaming headers were already sent. Ineligible requests bypass compaction. The wire comparisons use a pass-through model; fixed model and alias rewriting are separate operations.

| ID | Class | Scenario | Expected result | Coverage |
|---|---|---|---|---|
| RAW-01 | Positive | `input` or `messages` before `instructions`, `stream`, `store:false`, tools, metadata or extension fields | Only array contents change; outside bytes are exact and Content-Length matches the new UTF-8 body | focused + proxy wire tests |
| RAW-02 | Positive | Escaped JSON key spelling for `input` | History is indexed and spliced; escaped key and rest of payload survive | focused test |
| RAW-03 | Negative | Duplicate history keys including escaped aliases | Reject when compaction is required | focused + proxy wire tests |
| RAW-04 | Negative | Both root `input` and `messages` arrays | Reject when either array exceeds the threshold, the byte budget is exceeded or recovery is requested. No proactive upstream hit, no reactive retry. Below threshold leave the request alone. | focused + proxy wire tests |
| RAW-05 | Negative | Primitive or array within the history; invalid UTF-8 in a request requiring a splice | Skip unsupported history shapes, reject lossy byte conversion | focused tests |
| TURN-01 | Positive | First, latest, developer and system messages amid removable history | Keep protected originals in source order | focused tests |
| TURN-02 | Positive | `preserveFirstUserTurn:false` and `preserveAllUserTurns:false` | The relevant protection is removed while latest user and system/developer protection remain | focused tests |
| TURN-03 | Positive | User message has tool result plus substantive text | Retain original user text and whole matching transaction, never merely quote it in a summary | focused test |
| TURN-04 | Positive | Optional user correction competes for space with later assistant notes | Prioritize the correction when configured; with both preferences off keep latest user and instructions | focused test |
| TOOL-01 | Positive | Single function call/result pair and out-of-order parallel result IDs | Keep or drop each complete transaction batch atomically | focused tests |
| TOOL-02 | Negative | Orphan, duplicate call/result, result-before-call, ID-family mismatch, missing/invalid ID, or unsupported tool type | Reject rather than forward dangling or ambiguous history | focused tests |
| TOOL-03 | Positive | Chat `tool_calls` and `role:tool` results | Preserve full valid batch unchanged | focused test + proxy capture |
| TOOL-04 | Positive | Parallel custom tool calls followed by results in reverse order and a later transaction with signed reasoning | Drop or retain each group whole, including reasoning; long IDs remain distinct | focused tests |
| TOOL-05 | Negative | Unsupported nested `server_tool_use`, search result, function call or unknown tool association | Reject before a cut can split the transaction; keep ordinary multimedia content eligible | focused + proxy capture |
| BUD-01 | Positive | Byte limit exactly at serialized minimum and one byte above | Compact and stay within limit using UTF-8 byte accounting | focused test |
| BUD-02 | Negative | Byte limit one byte below minimum or protected content cannot fit item budget | Explicit safe failure; never send a partial cut | focused + proxy HTTP/SSE tests |
| BUD-03 | Positive | Reactive retry includes a large optional recent assistant item | Omit optional history if protected history plus summaries fit | focused test |
| BUD-04 | Positive | Oversized raw JSON has removable internal whitespace but history items fit | Normalize the array and fit the byte cap without inventing a summary | focused test |
| BUD-05 | Negative | Two protected user turns require a reactive reduction | Reject instead of losing a turn or silently retrying | focused test |
| BUD-06 | Positive | Cedar handoff at 119, 120 and 121 items | Compact only at 121; keep the checkpoint in the outbound context | offline fixture |
| BUD-07 | Positive/negative | Two short gaps compete for the remaining slots; three short items save more bytes than two longer ones | Find the feasible seven-item cut at 460 bytes and at its exact minimum; reject one byte below | focused test |
| SUM-01 | Positive | Each omitted range borders retained user/developer/system corrections | Separate labeled summaries remain in the exact gap they represent | focused + captured outgoing request |
| SUM-02 | Positive | LLM summary returns terminal-only SSE completion | Use completed output text; excerpt fallback remains labeled assistant context | focused test |
| SUM-03 | Negative | Summary HTTP error, malformed output, missing completion, tool output, timeout, oversized result or cancellation | Use labeled excerpt; on client abort return no replacement | local mock summary tests |
| SUM-04 | Positive | Several gaps and a JSON or streamed summary result | One summary request for the largest gap only, with storage disabled and no client tools; smaller gaps remain labeled | local mock summary tests |
| SUM-05 | Negative | Completed JSON or SSE summary contains non-string output text, including after a valid delta | Use a labeled excerpt, without stringifying objects or keeping partial deltas | local mock summary tests |
| RETRY-01 | Positive | Turn limit in buffered HTTP, streaming HTTP or pre-content SSE | One retry with smaller history and correct headers | proxy capture |
| RETRY-02 | Negative | Second turn limit, unshrinkable history or already-open SSE | No retry loop; relay second rejection or emit one explicit local budget error | proxy capture |
| CFG-01 | Positive | Disable compaction and user-preservation settings explicitly | Persist false values and forward a large request unchanged | isolated proxy settings + capture |
| CFG-02 | Negative | Invalid settings or failed config write | Return 400 or 500 respectively; retain previous effective and saved compaction settings | isolated proxy settings |
| REPEAT-01 | Positive | Successful compaction, then a second successful cut with the prior summary in history | Preserve the first generated summary and checkpoint byte-for-byte | focused two-cut recall test |
| SKIP-01 | Positive | Disabled compaction; previous response/conversation/prompt/background/item references; short empty/singleton history | Return no-op and forward original request | focused + proxy tests |
| PKG-01 | Positive | Current installer and updater payloads | Both embedded runtime modules match source byte-for-byte after newline normalization | bundle parity test |
| PKG-02 | Negative | Release check runs in checkout with ignored private runtime files | No credential text is printed; clean release snapshot passes | leak-guard synthetic-credential tests and clean snapshot |

## Authorized provider canary cases

Run separately from `npm run check` with synthetic data, the approved provider, `store:false`, an isolated instance and bounded requests. Compare the model's final text to the handoff fields, without placing the answers in the final question. Verify a completion event or completed JSON response; HTTP 200 alone does not count. Capture the final outbound history to distinguish generated summaries from fallback excerpts.

| ID | Scenario | Required evidence |
|---|---|---|
| LIVE-01 | Below threshold and at 120 | Unchanged history, correct four-field handoff, record streaming and buffered behavior |
| LIVE-02 | Above 120, deterministic excerpt | Actual cut, first checkpoint in labeled assistant excerpt, correct answer |
| LIVE-03 | Above 120, LLM summary | Completed summary request and actual generated summary in outbound history, correct answer |
| LIVE-04 | Resubmit the prior cut with more progress and a new question | Second cut keeps earlier summary unchanged and model recalls the checkpoint |
| LIVE-05 | Later correction and two parallel tool calls with reversed results | Complete batch reaches provider, later correction and both results used in answer |
| LIVE-06 | Inject a local turn-limit response before a real request | One smaller retry in buffered and SSE paths, verify final provider response; record injected failures separately |
| LIVE-07 | More protected instructions than fit | HTTP 413 and zero outbound requests |

## QA execution record

### Reproduction and fixes

- Copied the original `src/compaction.mjs` and `src/summary.mjs` from `a90d4cb` into an isolated directory and ran the same five regression cases as the candidate. All five failed on the baseline and passed on the candidate: raw request fields, first user, later instructions, parallel tool batch and the combined tight-budget request.
- The expanded tests caught three defects before the fixes: ambiguous histories were silently forwarded, a pair of whitespace-only IDs was accepted, and a failed settings write returned 500 while changing the active setting. The proxy now rejects ambiguous cuts and blank tool IDs, and applies new compaction settings only after a successful save.
- Independent review found three more cases. TOOL-05, BUD-07 and SUM-05 each failed before the fixes. The planner now rejects unrecognized nested tool associations and considers combinations of short gaps before reporting a byte failure. Malformed summary text triggers excerpt fallback even after valid stream deltas. The reviewer approved the revised offline implementation and ran 31 checks (27 compaction, 2 leak guard, 2 installer parity). The separate proxy suite passed all 20 integrations.
- An additional offline comparison enumerated all 16 keep/drop choices for four gaps in each of 12 layouts. Across the eligible item limits, the planner matched the reference on 321 byte budgets at the minimum and one byte either side. This counts comparisons, not additional registered tests.
- The ordering test expands each labeled excerpt **in place** and compares the reconstructed history against the original across 24 layouts. The Cedar fixtures check the serialized checkpoint at 119/120/121 items and after a second successful cut when the earlier summary is resubmitted.
- The dashboard provider test encountered one Windows `EPERM` during replacement of its temporary config. The provider and compaction fixtures now each use a fresh directory. The provider test passed on rerun; the cause of that specific rename error was not established. CFG-02 forces a write failure independently of Windows file locking.

### Live results: partial pass, rollout on hold

The isolated Responses API canary used a 120-item limit, a 1,500,000-byte limit, a 10-second summary timeout and `store:false`. An early assistant message contained `CEDAR-47|Tuesday|Li|QA pending`. The final question asked for the current checkpoint without giving the answers. A local relay checked the outbound request and recorded provider status before forwarding the response. The HTTP errors below are **provider** statuses; the initial test relay substituted a generic error for non-success responses. The retry check was repeated with the status preserved.

| Case | Observation | Verdict |
|---|---|---|
| LIVE-01, `gpt-6.3-astra` | HTTP 404 on 4- and 119-item streams and the 120-item buffered request. None required a cut. | Blocked before recall could be assessed |
| LIVE-01, `gpt-6.1-sol` | 4-, 119- and 120-item streams completed with all four fields and unchanged history. Both 4- and 120-item buffered requests returned HTTP 400. | Streaming passed; buffered failed |
| LIVE-02, Sol | 134 → 120 items; one labeled excerpt, all four fields correct. | Passed |
| LIVE-03, Sol | First summary attempt timed out and used an excerpt. On a separate run the summary completed in 7.16 s; the 135 → 120 item request contained the generated text with all four facts and the model answered correctly. | Passed on rerun; timeout observed |
| LIVE-04, Sol | Resubmitted the generated summary with more progress. The second cut (145 → 120) kept it intact and returned the correct four fields. | Passed with client resubmission |
| LIVE-05, Sol | The correction and both calls/results were preserved in the 135 → 120 item request. The model used Friday but swapped owner and status on reversed, value-only results. | Wire passed; recall failed |
| LIVE-06, Sol | Injected a local HTTP or pre-content SSE turn-limit error. Both paths attempted exactly one smaller request (18 → 9). The real streaming response completed with correct recall. The buffered retry returned HTTP 400. | Streaming passed; buffered failed |
| LIVE-07 | 121 protected instructions produced local HTTP 413 with `relay_context_too_large` and zero upstream requests. | Passed |

**Tool controls.** The expected corrected answer was `CEDAR-47|Friday|Noor|Ready`. A repeated compacted case and a nine-item control with compaction disabled both returned `CEDAR-47|Friday|Ready|Noor`. An uncut 135-item control answered correctly. Two compacted controls also answered correctly: results in call order, and reversed results that included explicit field names. These are individual observations, not proof of consistent model behavior. The proxy must preserve the supplied order, IDs and output values. Do not reorder or rewrite tool data to force a correct answer.

**Release decision.** The provider errors also occurred on untouched histories. Their root causes are unconfirmed. Recheck the failing model/transport combinations and reversed, unlabeled tool results before rollout. The locally injected turn limits verify the retry path; the provider did not generate those initial errors. These canaries used synthetic data on one provider and do not establish general recall or acceptance across providers.

### Repeat the offline checks

From an isolated source snapshot with no runtime config, logs or inherited proxy overrides, run `npm run check`. This runs syntax, leak and bundle checks, the focused suites, and `tests/proxy.test.mjs`. Run only one proxy suite at a time because its fixture ports are fixed. To reproduce just the initial five failures, use the candidate's focused test file with the two original modules and run:

```sh
node --test --test-name-pattern="only the history array|protected user is retained|retain all instructions|tight budgets|exact serialized fields" tests/compaction.test.mjs
```

The mock upstream captures outgoing requests and simulates summary and retry responses. These tests establish what a provider receives, not whether a particular provider accepts the schema or a model recalls the facts. The live canary and rollback procedure is in [the incident runbook](compaction-incident.md).
