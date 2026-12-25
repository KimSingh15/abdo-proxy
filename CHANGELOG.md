# Changelog

## Unreleased — Bounded Retry Budget & Fast Failover
- **Finite retry budget:** added `maxRetries` (default `5`) and `retryBudgetMs` (default `30000`; `0` disables), with env overrides `CHATFLOWAI_MAX_RETRIES` / `CHATFLOWAI_RETRY_BUDGET_MS`. Enforced in the streaming, buffered, pre-commit SSE, empty-stream and network-error paths. Exhaustion records `outcome: "retry_budget_exhausted"` and `retryStopReason` (`max_retries` / `retry_budget`) and surfaces the last failure so an outer router can fail over instead of hanging.
- **Hard failures never retried:** `nonRetryableErrorCodes` (default `service_paused`, `upstream_unauthorized`, `invalid_api_key`, `insufficient_quota`) override status-based retryability, relaying the failure on the first attempt.
- **Codex history compatibility:** compaction now accepts newer Codex Responses input item types `agent_message` and `additional_tools`. `additional_tools` is always preserved (protected like developer instructions); `agent_message` is treated as summarizable assistant-style history. Unknown or malformed tool structures still fail closed with the existing 413.
- **Streaming failure signalling:** when a streaming request exhausts its budget or hard-fails with a 5xx before any content, Abdo commits a `200` SSE `event: error` (instead of a raw 502/503) so 9Router-class routers peek the empty/error stream and fail over immediately rather than running their own multi-second status retries. Uncommitted 4xx responses and all buffered/non-streaming requests keep the real HTTP status.
- **Rate-limit patient tail:** `rateLimitPatientMs` (default `180000`; env `CHATFLOWAI_RATE_LIMIT_PATIENT_MS`; `0` disables). A streaming 429/`rate_limit_exceeded` is time-based, so after the fast-fail budget is spent the HTTP `200` SSE stream stays open (heartbeats + capped retries) instead of ending with an `event: error`. Ending it made Codex report a disconnected stream and forced the user to type `continue` after every rate limit. 5xx and hard failures still surface immediately so 9Router-type failover still works.
- Tests isolate every spawned proxy from the checkout's runtime `src/config.json` via `ABDO_PROXY_CONFIG`, and new integration tests cover hard failures, budget exhaustion in every path, the wall-clock budget, and the rate-limit patient tail (suite now 31 tests).

## v1.3.0 — Installer / Updater Split & Windows Startup Settings
- **Two standalone Windows PowerShell scripts** generated from the same zero-secret sources:
  - `install-abdo-proxy.ps1` for fresh installs and `-AddProvider`.
  - `update-abdo-proxy.ps1` for machines already running an older Abdo Proxy installation.
- **Safe in-place updates:** the updater validates the existing `config.json`, backs up the old runtime/config under `<InstallDir>\backups\update-<timestamp>` (with private ACL on the backup config), stops old processes, preserves all providers, API keys, active provider, model policy, custom tuning, ports, and existing startup preference, refreshes Codex provider blocks/profiles, restarts, and opens the dashboard.
- **Abdo Proxy shortcuts:** both scripts create/repair `Abdo Proxy.lnk` on the Desktop and in the Start Menu; the shortcut starts the hidden proxy + dashboard if needed and opens the dashboard.
- **Startup choice at install:** fresh interactive installs ask whether Abdo Proxy should start automatically when Windows starts; `-Startup` / `-NoStartup` skip the prompt. Updates keep the existing choice unless overridden with these switches.
- **Dashboard → Settings:** a new Settings modal shows Windows startup status with an immediate on/off toggle and shortcut status with **Create / Recreate shortcuts** actions. Non-Windows platforms show the controls as unavailable.
- **Settings APIs:** `GET/POST /__chatflowai/settings` (local-only, fixed Run values, JSON validation) and same-origin dashboard forwarding at `GET/POST /api/settings`. No API keys are exposed or logged.
- Expanded the deterministic suite to 19 tests (including isolated Windows startup registry/shortcut integration tests with temp paths).
- `update-abdo-proxy.ps1` and `install-abdo-proxy.ps1` both remain full source ZIP companions on MediaFire.

## v1.2.0 — Provider Management & Blocked-Model Log
- Moved full source code downloads off GitHub to MediaFire: https://www.mediafire.com/folder/ihe0bizps8xvq/Abdo_Proxy_Source_Code
- Removed broken GitHub badge/issue references from the docs.
- Installer summary now prints the MediaFire link for the source code.
- **Global default `gpt-6-luna` guard:** top-level `blockedModels` defaults to `["gpt-6-luna"]` and applies to every provider; per-provider `blockedModels` adds to it. Matching is case-insensitive, trims whitespace, and accepts provider prefixes such as `openai/gpt-6-luna`.
- **No fallback leakage:** the policy checks both the requested model and the actual model that would be sent upstream (fixed `model` override or `modelAliases` target) before any fetch. Blocked requests return HTTP `400` (`model_blocked`) and never leak out as `gpt-6.3-astra`; unsafe rewrite targets are rejected with rule `rewrite_to_blocked`.
- **Blocked-model audit log:** explicit `model_blocked` JSONL events plus `policyRule`, `policyCode`, `blockedBy`, and `blockReason` on request summaries. The dashboard now shows a Blocked count, Blocked filter tab, live **Blocked models** panel, and policy details in the trace drawer.
- **Dashboard provider management:** add, edit, and delete multiple providers; choose which one is active for new `/v1` requests (`Set active`); and manage each provider's Base URL, API key, fixed model, model aliases, whitelist (`allowedModels`, e.g. `gpt-6.3-astra`), and extra blocked models. Changes persist to `config.json`.
- **Key safety:** saved API keys are never returned by any API or written to logs; editing a provider with a blank API key preserves its existing token. Deleting the last remaining provider is refused, and deleting the active provider promotes the first remaining provider. Both local servers reject non-loopback `Host` headers to block DNS rebinding.
- **Runtime APIs:** `GET/POST /__chatflowai/providers`, `DELETE /__chatflowai/providers/<name>`, persisted `POST /__chatflowai/mode`, and same-origin dashboard forwarding at `/api/providers`, `/api/providers/<name>`, and `/api/activate`.
- Updated Windows PowerShell and macOS/Linux installers plus `config.example.json` to seed the global `blockedModels: ["gpt-6-luna"]` guard.
- Expanded the deterministic suite to 18 tests covering global luna blocking (case/provider-prefix, missing model, unsafe fixed rewrite), blocked logging/outcomes, provider CRUD and active switching, whitelist edits, token preservation/non-leakage, `config.json` persistence, and dashboard API forwarding.

## v1.1.0 — Strict Model Lock (No Fallback)
- **Added `blockedModels` and `allowedModels`** per-mode policy in `src/server.mjs`.
  - Requests for a blocked model (e.g. `gpt-6-luna`) fail fast locally with `HTTP 400` (`code: "model_blocked"`), never hit upstream, and **never fall back or alias** to another model.
  - Requests outside `allowedModels` fail fast locally with `HTTP 400` (`code: "model_not_allowed"`).
  - Policy is evaluated **before** any rewrite or upstream call and exposed safely in `/__chatflowai/health` and `/__chatflowai/mode`.
- Updated `config.example.json` to demonstrate strict `blockedModels` / `allowedModels` with no silent fallback.
- Added deterministic test covering `blockedModels`, `allowedModels`, zero upstream hits, and exact passthrough (16/16 tests passing).
- Regenerated standalone Windows installer (`install-abdo-proxy.ps1`).

## v1.0.0 — Initial Public Release
- **Core retry proxy (`src/server.mjs`)**: zero-dependency Node.js (`>= 20`) OpenAI Responses API proxy with jittered exponential backoff (`0.5 s → 5 s`), `Retry-After` honoring, SSE prelude buffering, early `200 SSE` headers, and `5 s` comment heartbeats.
- **Retry coverage**: `408`, `425`, `429`, `500`, `502`, `503`, `504`, `520–529`, transient error codes (`gateway_queue_full`, `overloaded`, `rate_limit_exceeded`, etc.), network errors, header timeouts, and pre-content stream drops.
- **Strict multi-mode routing**: `/v1/*` routes to default mode; `/m/<mode>/v1/*` routes explicitly per Codex profile with isolated keys and zero silent cross-provider failover.
- **Per-mode `modelAliases`**: remap specific unavailable background models without overwriting supported models.
- **Live browser dashboard (`src/dashboard.mjs`, `public/dashboard.html`)**: real-time read-only monitor with mode cards & click-to-filter, active retry queue, live retry feed, traffic & latency SVG charts, trace drawer, and Discord badge/watermark (`@abdelrhman0536`).
- **One-click installers**: zero-secret Windows PowerShell installer (`install-abdo-proxy.ps1`) and macOS/Linux installer (`scripts/install.sh`).
- **Diagnostics & CI**: streaming latency probe (`scripts/probe.mjs`), 15-test mock-upstream suite (`tests/proxy.test.mjs`), automated leak guard (`scripts/check-leaks.mjs`), and GitHub Actions CI.
