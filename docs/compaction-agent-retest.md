# Codex task continuity: fresh QA plan

Write these acceptance criteria before running the retest. All task data is synthetic. Only read aggregate operational metadata on the active service. Do not collect prompts, responses, tool arguments or filenames from users' sessions. Use isolated ports and temporary fixtures for injected errors and comparison runs.

## Test cases and expected outcomes

| ID | Case | Pass criterion / evidence required |
|---|---|---|
| OBS-1 | Live Codex client and proxy on 8787 | Check effective compaction settings and listener identity. Attribute activity only if the client can be identified. Record whether running code can be tied to the tested source. |
| OBS-2 | Five minutes of natural work | Count completed requests, proactive and reactive cuts, retries, errors and interrupted streams. A request count or HTTP 200 cannot establish recall. An idle window is inconclusive. |
| REG-1 | Repeat the full [offline matrix](compaction-qa-matrix.md) | All RAW, TURN, TOOL, BUD, SUM, RETRY, CFG, REPEAT, SKIP and PKG cases pass in a clean snapshot; no stale bundles or failed/skipped checks. |
| REG-2 | Five original corruption regressions | Fail on the old source and pass on the current source using the same assertions. |
| TASK-1 | Control: realistic coding handoff with no cut | Retain original objective and completed work, use the latest correction rather than the superseded value, compute a derived argument from old and new evidence and choose exactly one pending action. |
| TASK-2 | Same handoff with compaction, then a second cut | Same tool name, target, derived argument and saved checkpoint as control. No repeated completed step or invented input. Check what actually survives on the wire. |
| TASK-3 | Tool response and continuation | For a valid model-generated tool request, return a synthetic result paired by its actual call ID. Require the correct computed answer using the result and prior evidence; no second unwanted call. Never execute a generated command. |
| TASK-4 | Real summary and fallback | Verify presence of a generated summary versus a labeled excerpt. Check each for task facts separately. A timeout with correct fallback is not a generated-summary pass. |
| TASK-5 | Older assistant/tool-only state in the middle of a long gap or long item | Inspect the outgoing request for irreplaceable facts, completed steps and pending work. Any silent loss is a task-continuity failure even if serialization passes. A model lacking evidence should request it rather than guess. |
| TASK-6 | Independent synthetic agent handoff | Compare the subagent's next step and retained facts after the threshold and a repeated cut. Report facts missing from the packet and whether the check is blind. |
| TOOL-6 | Parallel outputs, reversed IDs, labeled and unlabeled, both cut and uncut | Keep calls, IDs, outputs, and order intact. A correct answer must associate by ID and honor the newer correction. Score wire integrity separately from reasoning. |
| NEG-1 | Invalid/missing/duplicated/mixed tool references, unsupported blocks, protected-only history | Reject unsafe reductions, no new provider request for proactive rejection. Check single terminal failure for already-open SSE. |
| NEG-2 | Turn-limit recovery, failing summary, malformed completion, client cancellation and failed settings save | At most one smaller retry for a turn limit. No partial summary, settings drift or retry loop. |
| LIVE-1 | Previous provider failures | Recheck the selected Responses model in streaming and buffered mode with short synthetic controls. Distinguish transport errors, missing evidence, and incorrect decisions. No inference about untested models. |
| CLI-1 | Installed Codex CLI, isolated ephemeral session with a scripted local provider | Feed synthetic progress and an in-memory plan tool request. Check that the client submits the tool result using the right ID, the relay reduces an over-limit second turn, and the initial user instruction, earlier state and tool result survive. Use the mock only to verify client compatibility; its answer is not a model score. |
| CLI-2 | Advertised tool versus unsupported one | Use a scripted provider with the installed CLI's advertised `exec_command` tool and a fixed read-only `echo` of a synthetic receipt. Require the receipt in the second request under the original ID and the same payload after compaction. Verify the CLI-1 unsupported-tool error survives as an error, not as a successful plan update. |
| CLI-3 | Read-only built-in tool with a local fixture | Give the CLI a tiny generated test swatch through its advertised `view_image` tool. Require an image output, matching call ID, exact retained call and result, and a cut to 120 items. No external image or provider is involved. |

For live comparisons use the same request and model for matched pairs, `store:false`, a hard timeout, bounded output, and no real tools. A pass requires a completed response plus the expected behavior. A small sample cannot prove unchanged general intelligence. Preserve the original failing results when adding diagnostic controls.

## Results — 2026-12-23

**Hold rollout for long coding tasks.** The repaired candidate preserves request structure, but some histories lose the information necessary to continue. The most informative comparison was a live model choosing the correct next action with the full history, then reporting missing evidence with the same history compacted. This is a failure of task continuity. It does not establish a change in general model ability.

### Routing and observation

- OBS-1: The running proxy on 8787 reported compaction and LLM summaries enabled (40 minimum, 120 maximum, 1,500,000 bytes, 10-second summary timeout). Its process predates the edits to all three runtime modules. It could not be certified as the candidate. The selected Codex configuration and the observed Codex app-server connection pointed at local port 20128. A provider using 8787 was defined but not selected by default. A forwarding hop from 20128 to 8787 was not established.
- OBS-2: Over 300 seconds (15:14:49–15:19:49 UTC), 61 health samples succeeded, 31 connection samples found no direct Codex connection to 8787, and request, error and retry counters did not increase. No new compaction was observed. This window is inconclusive for actual user task quality.
- Earlier aggregate log records for the same proxy process covered 152 Responses requests. Of 108 proactive cuts, 107 recorded `response.completed` and one recorded an upstream HTTP 400. These are transport observations, with no basis to attribute individual requests to Codex or score correctness.

### Regression and client checks

- REG-1, NEG-1 and NEG-2: `npm run check` from the isolated, verified 30-file archive passed 27 compaction, 20 integration, 2 credential guard and 2 installer checks. These 51 checks predate the separate acceptance probe below. Both PowerShell payloads parsed successfully. No production process was used to inject failures.
- REG-2: the same five original regression tests failed against `a90d4cb` and passed against the candidate. This retest introduced no changes to the runtime.
- CLI-1 and CLI-2: A local scripted provider drove Codex CLI 0.179.0 with an isolated ephemeral home. The CLI did not advertise `update_plan` and returned an unsupported-call result. The fixed shell receipt attempt required approval and did not yield a receipt. The client reported each error in a paired tool result, and the proxy kept the error pair. Neither was counted as successful tool execution.
- CLI-3: The advertised `view_image` tool returned a real image payload from a generated local swatch. Captured Codex request counts were 4 and 134 on ingress, 4 and 120 at the mock provider. The full image call/result pair, ID, earlier checkpoint, original user text and non-history fields survived. The scripted provider's answer is excluded from recall scoring.

### Matched live coding task

The isolated relay forwarded synthetic Responses requests to the configured provider. The `gpt-6.1-sol` task specified one completed module (`parser.mjs`), an unfinished one (`tools/birch.mjs`), a checkpoint (`IRIS-24`), and a numeric limit of 37 from an older tool. A user correction replaced +2 with −6. The expected action was exactly one `run_suite` call for the unfinished module with limit 31 and the original checkpoint. On a valid call, the harness submitted a synthetic result under the model's actual call ID: 52 total, 3 failed, 4 skipped. The expected reply was `IRIS-24|tools/birch.mjs|45` without another call.

| Case | Observed outcome |
|---|---|
| TASK-1, no compaction | 136 items unchanged. Correct call and arguments, no repeated completed work. Follow-up (139 items) returned the exact answer. |
| TASK-2/3, excerpt | 136 → 120, then 123 → 120 with the prior summary resubmitted. Both steps matched the control, including the computed result. |
| TASK-4, LLM enabled | First run used an excerpt after the summary connection failed to finish. The task succeeded. A subsequent run used a verified generated summary (3.39 s), preserved it through the next cut and succeeded on both steps. |
| TASK-5, facts in the middle | Full 185-item control called the correct tool. A 185 → 120 deterministic excerpt dropped all four facts. The model answered `MISSING` without a tool call. This avoided a guess but blocked continuation. |

### Independent handoff and reproducible evidence loss

TASK-6: An independent agent used randomized requirements with a known template but withheld values. All 20 synthetic packets reproduced. It recovered 11/11 facts at 119, 120 and 121 items, and after 155 → 120 and 183 → 120 cuts. Two resumed implementations passed 9/9 functional cases each with the completed decoder intact. One 174-item excerpt retained 6/11 facts; the synthetic summarizer recovered 11/11 in that case. With 414 items both paths kept only 6/11. The missing decision, rationale, completed work, pending implementation, and legacy rule were absent even from the summarizer input. The agent stopped rather than guessing. Moving the same evidence toward the front restored 11/11. A long individual tool result retained 10/11 on both paths.

The separate [acceptance probe](../tests/agent-continuity.mjs) passes visible evidence to a deterministic local extractor that copies marker-bearing records. It checks that the returned summary actually reached the serialized request and that the original completed/pending distinction is present. This is a packet-content check, not a model benchmark. Run from the checkout:

```sh
node tests/agent-continuity.mjs
```

| Synthetic history | Plain excerpt: facts retained | Local extractor: facts retained |
|---|---:|---:|
| Short gap, 121 → 120 | 4/4 | 4/4 |
| Middle, 185 → 120 | 0/4 | 4/4 |
| Large middle, 541 → 120 | 0/4 | 0/4 |
| Long individual tool result, 121 → 120 | 3/4 | 3/4 |

**3 passed, 5 failed**; the command exits 1 to preserve the failure. It is separate from `npm run check`. In the two 121-item cases only the older tool pair needed summarization; the decision survived directly. See `historyExcerpt()` in `src/compaction.mjs`: the middle of each serialized item over 3,000 characters is removed. The remaining group is further excerpted around its ends. `src/summary.mjs` supplies up to 60,000 characters to the summarizer or 6,000 for local fallback. When a required value is absent from both the retained originals and the summary input, even a perfect summarizer cannot copy it.

### Provider and parallel controls

- LIVE-1: The earlier Astra HTTP 404 did not recur on the 4- and 119-item streaming controls. Sol completed its 120-item stream. The provider returned HTTP 400 for the 120-item Astra and four-item Sol buffered controls before any compaction. The protected-only negative control returned local 413 without an upstream attempt.
- TOOL-6: Both calls and both results were captured unchanged. On reversed value-only results, Sol swapped the owner and status while applying the weekday correction in all three trials: 9 and 135 items uncut and 135 → 120 compacted. The correct answer was `CEDAR-47|Friday|Noor|Ready`; the observed answer was `CEDAR-47|Friday|Ready|Noor`. Ordered results and reversed results with explicit field labels produced the right answer both uncut and compacted (four controls). The swap is reproducible even without compaction.

**Next acceptance condition:** retain a recoverable task checkpoint including the latest decisions and the evidence needed for pending work. If critical inputs are unavailable, require an explicit recovery step before an agent acts. Recheck the failing histories, including summary input as well as final output, and verify an active Codex route through the intended proxy.
