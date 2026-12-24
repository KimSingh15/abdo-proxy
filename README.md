<div align="center">

<img src="docs/hero-banner.svg" alt="Abdo Proxy — Codex Retry Proxy & Live Browser Dashboard" width="100%" />

<p>
  <a href="https://www.mediafire.com/folder/ihe0bizps8xvq/Abdo_Proxy_Source_Code"><img alt="Source Code on MediaFire" src="https://img.shields.io/badge/source%20code-MediaFire-1299F3?style=for-the-badge" /></a>
  <img alt="Node.js" src="https://img.shields.io/badge/Node.js-%E2%89%A520-4cc9f0?style=for-the-badge&logo=nodedotjs&logoColor=white" />
  <img alt="Dependencies" src="https://img.shields.io/badge/runtime%20deps-0-3ddc97?style=for-the-badge" />
  <img alt="License" src="https://img.shields.io/badge/license-MIT-a78bfa?style=for-the-badge" />
  <img alt="Discord" src="https://img.shields.io/badge/Discord-%40abdelrhman0536-5865F2?style=for-the-badge&logo=discord&logoColor=white" />
</p>

**Keep Codex streaming when upstream gateways melt down.**  
A zero-dependency local retry proxy + live browser monitor for the OpenAI Responses API — built to absorb `429`, `502`, `503`, `504`, and dropped streams **without ever interrupting your message**.

> **📦 Source code:** GitHub hosting is unavailable, so the full source code ZIP is distributed on MediaFire:\
> **[www.mediafire.com/folder/ihe0bizps8xvq/Abdo_Proxy_Source_Code](https://www.mediafire.com/folder/ihe0bizps8xvq/Abdo_Proxy_Source_Code)**

[Quickstart](#-quickstart) · [Features](#-why-abdo-proxy) · [Live Dashboard](#-live-browser-dashboard) · [Configuration](#-configuration) · [Benchmarks](#-real-world-reliability--latency) · [Troubleshooting](docs/TROUBLESHOOTING.md)

</div>

---

## ✨ Why Abdo Proxy?

Third-party and overloaded OpenAI-Responses gateways regularly reject turns with `429 gateway_queue_full`, `502 Bad Gateway`, nginx `503`, or pre-content SSE drops. Codex surfaces those as broken/interrupted turns.

**Abdo Proxy sits quietly on `127.0.0.1:8787` and fixes that:**

| Problem | Without Abdo Proxy | With Abdo Proxy |
| --- | --- | --- |
| `429` / `502` / `503` / `504` bursts | Turn fails or stalls | **Retries automatically** (`0.5–5 s` jittered backoff, honors `Retry-After`) |
| Client first-byte timeouts | Connection aborted | Opens early `200 SSE` headers + writes **`: chatflowai-proxy` heartbeats every 5 s** |
| Pre-content stream drop | Partial/broken response | **Prelude buffering** (`response.created`, `*.added`) discards failed attempts invisibly |
| Missing/unsupported model (e.g. `gpt-6-luna`) | Loops forever on `503` or leaks as a fallback rewrite | **Global `blockedModels` guard** rejects `gpt-6-luna` locally with `400` before any upstream call; whitelist only approved models such as `gpt-6.3-astra` |
| Keys scattered across configs | Exposed in `config.toml` | **Keys stay strictly inside local `config.json`** (user-private ACL / `chmod 600`) and are never shown in the dashboard or logs |
| Blind debugging | Guesswork | **Live browser dashboard** at `127.0.0.1:8788` with provider management, request trace, retry feed, and blocked-model log |

> **Speed vs. reliability:** Abdo Proxy is built for **reliability**, not speed. On healthy requests it adds only **`~1–11 ms`** of local overhead while lifting completion rate during overload bursts from **80% → 100%**.

---

## ❓ FAQ

### Is Abdo Proxy intended to make responses faster?
**No.** Abdo Proxy does **not** accelerate healthy upstream responses — on normal requests it adds roughly **`1–11 ms`** of local loopback overhead. It exists for **reliability**: keeping Codex connected during `429`, `502`, `503`, `504` spikes and pre-content stream drops so your message finishes instead of failing.

### Is the main purpose to stop gateways from using `gpt-6-luna`?
**No — the primary goal is retry reliability**, *and* as of **v1.2.0** `gpt-6-luna` is blocked **by default on every provider** with zero fallback. Top-level `blockedModels: ["gpt-6-luna"]` is combined with each provider's own blocked list; matching is case-insensitive and accepts provider-prefixed names like `openai/gpt-6-luna`. Both the requested model **and** any fixed-model/alias rewrite target are checked before any upstream fetch, so `gpt-6-luna` can never leak upstream as `gpt-6.3-astra`. Blocked or non-whitelisted requests fail immediately locally with `HTTP 400` and are recorded in the **Blocked models** panel. You can edit each provider's whitelist (for example allow only `gpt-6.3-astra`) and active provider right from the dashboard.

---

## 🏗️ Architecture

```mermaid
flowchart LR
    C["Codex CLI / Desktop<br/>(placeholder local token)"] -->|"/v1/* or /m/&lt;mode&gt;/v1/*"| P["Abdo Proxy Proxy<br/>127.0.0.1:8787"]
    P -->|"inject real key +<br/>model / modelAliases"| U1["Primary Upstream<br/>/v1/responses"]
    P -->|"strict per-mode route<br/>(no silent failover)"| U2["Backup / Custom Upstream<br/>/v1/responses"]
    P -.->|"429/502/503/drop<br/>backoff + SSE heartbeat"| P
    P -->|"append JSONL"| L[("proxy.log")]
    D["Live Browser Dashboard<br/>127.0.0.1:8788"] -->|"health + provider/active APIs"| P
    D -->|"incremental tail"| L
```

- **Strict mode isolation:** `/v1/*` uses `defaultMode`; `/m/<mode>/v1/*` always hits that exact mode. Non-retryable errors (`400`, `401`, `403`, `404`, `422`) are relayed directly — Abdo Proxy **never** silently answers with a different provider. Switching the active provider only affects new requests; in-flight requests keep the provider they started with.
- **Policy before fetch:** the global + per-provider blocked list and optional whitelist run locally before any rewrite is sent upstream. A blocked or non-whitelisted model returns `400` immediately and is logged as `model_blocked`.
- **Separate dashboard process:** stopping or restarting the dashboard never touches in-flight Codex requests. Provider edits from the dashboard are validated and persisted to `config.json`; API keys are write-only (accepted on save, never returned or logged).

---

## 🚀 Quickstart

### Windows — Fresh Install (`install-abdo-proxy.ps1`)

Both Windows PowerShell scripts are standalone, self-contained, and contain **zero bundled API keys**. The installer creates everything under `%USERPROFILE%\.codex\abdo-proxy` and creates an **Abdo Proxy** shortcut on your Desktop and Start Menu that starts the proxy + dashboard and opens `http://127.0.0.1:8788/`:

```powershell
# Interactive fresh install — add custom API providers (masked key input) and choose
# whether Abdo Proxy should start automatically when Windows starts
powershell -ExecutionPolicy Bypass -File .\install-abdo-proxy.ps1

# Fresh install without automatic startup (change later in Dashboard -> Settings)
powershell -ExecutionPolicy Bypass -File .\install-abdo-proxy.ps1 -NoStartup

# Add another custom API provider later without losing existing ones
powershell -ExecutionPolicy Bypass -File .\install-abdo-proxy.ps1 -AddProvider

# Non-interactive single-provider setup (startup is enabled unless -NoStartup is passed)
.\install-abdo-proxy.ps1 -ProviderName myapi -BaseUrl https://api.example.com/v1 -ApiKey "sk-your-key" -SetDefault
```

The installer automatically:
- verifies Node.js `>= 20`,
- creates hidden background launchers plus **Desktop and Start Menu “Abdo Proxy” shortcuts** (skip with `-NoDesktopShortcut` / `-NoStartMenuShortcut`),
- **asks whether to start automatically with Windows** during interactive setup; pass `-Startup` or `-NoStartup` to skip the question (change it anytime in **Dashboard → Settings**),
- locks down `config.json` permissions to your Windows user (`icacls`),
- backs up `~/.codex/config.toml`, registers `[model_providers.<name>]` + `~/.codex/<name>.config.toml` profiles,
- starts both services and opens the dashboard in your browser.

### Windows — Update an Older Installation (`update-abdo-proxy.ps1`)

Already have an older Abdo Proxy installed? Run the updater instead of the installer:

```powershell
# Upgrade %USERPROFILE%\.codex\abdo-proxy — keeps providers, API keys, policy, ports & startup choice
powershell -ExecutionPolicy Bypass -File .\update-abdo-proxy.ps1

# Custom install location + force automatic startup off
.\update-abdo-proxy.ps1 -InstallDir "D:\AbdoProxy" -NoStartup

# Only refresh runtime files/config; skip Codex config, service restart, browser opening
.\update-abdo-proxy.ps1 -SkipCodexConfig -NoStart -NoOpenBrowser
```

What the updater preserves and does:
- finds and validates the existing `config.json`, then **backs up** old runtime + config to `<InstallDir>\backups\update-<timestamp>` (backup `config.json` keeps owner-only ACL),
- stops old proxy/dashboard processes, replaces `server.mjs`, `dashboard.mjs`, `dashboard.html`, and hidden launchers,
- keeps **every provider, API key, active default provider, whitelist/denylist, alias, custom tuning, proxy port, dashboard port, and Codex configuration**,
- refreshes Codex provider blocks/profiles (skip with `-SkipCodexConfig`) and re-points startup/shortcut launchers to the install folder,
- preserves the existing Windows-startup preference unless `-Startup` or `-NoStartup` is supplied, repairs both shortcuts, restarts, and opens the dashboard.

> **macOS / Linux or manual setup?** Download the source ZIP from [MediaFire](https://www.mediafire.com/folder/ihe0bizps8xvq/Abdo_Proxy_Source_Code) and extract it first.

### macOS / Linux

```bash
chmod +x scripts/install.sh
./scripts/install.sh
```

### Manual (from source)

```bash
cp config.example.json config.json
# Edit config.json with your upstream baseUrl(s) and API key(s)

npm start        # Proxy on http://127.0.0.1:8787
npm run dashboard # Dashboard on http://127.0.0.1:8788 (separate terminal)
```

---

## 🖥️ Live Browser Dashboard

Open **`http://127.0.0.1:8788/`** to watch everything live:

- **Providers panel** — add, edit, or delete multiple API providers; click **Set active** to choose which provider serves new `/v1` requests; edit Base URL, API key, fixed model, aliases, whitelist (`allowedModels`), and extra blocked models. Saved keys are never shown back. Each provider card also shows live request, success, retry, and blocked counts, and clicking its name filters traffic.
- **Settings (Windows startup & shortcuts)** — click **Settings** in the header to see whether automatic startup at Windows sign-in is enabled, toggle it **on/off immediately** (`HKCU\...\Run` values `AbdoProxyServer` + `AbdoProxyDashboard`), check **Desktop / Start Menu** shortcut status, and click **Create / Recreate shortcuts** to rebuild the `Abdo Proxy` shortcut that launches the proxy + dashboard and opens the browser. On non-Windows systems these controls show as unavailable.
- **Status rail & KPI cards** — online/healthy/recovering/overloaded state, success rate, retries performed, active retry count, median first-content & total latency
- **Live requests table + Trace drawer** — full status trail (`429×17 → 200`), timing breakdown, retry timeline, policy/block details, and raw JSON log entry; tabs for Retried, Problems, Blocked, and Clean requests
- **Blocked models panel** — every blocked/not-whitelisted attempt rejected locally, with provider, rule, requested model, and attempted rewrite target (never sent upstream)
- **Retrying now & Retry feed** — watch in-flight backoff attempts as they happen
- **Traffic & Latency SVG charts** — 30-second buckets (last 15 min) + first-content vs. total trend (last 60 answered requests)
- **Built-in Discord badge** — click `@abdelrhman0536` in the header to copy

---

## ⚙️ Configuration

Copy [`config.example.json`](config.example.json) to `config.json`:

```json
{
  "host": "127.0.0.1",
  "port": 8787,
  "defaultMode": "primary",
  "blockedModels": [
    "gpt-6-luna"
  ],
  "modes": [
    {
      "name": "primary",
      "baseUrl": "https://api.example.com/v1",
      "bearerToken": "YOUR_API_KEY_HERE",
      "blockedModels": [
        "gpt-6-luna"
      ],
      "allowedModels": [
        "gpt-6.3-astra",
        "gpt-6.2-astra",
        "gpt-6.2-sol",
        "gpt-6.1-sol",
        "gpt-6-astra"
      ]
    },
    {
      "name": "backup",
      "baseUrl": "https://backup.example.com/v1",
      "model": "gpt-6.3-astra",
      "bearerToken": "YOUR_BACKUP_API_KEY_HERE"
    }
  ],
  "headerTimeoutMs": 180000,
  "precommitStallTimeoutMs": 120000,
  "heartbeatIntervalMs": 5000,
  "earlyHeadersGraceMs": 3000,
  "backoffInitialMs": 500,
  "backoffMaxMs": 5000,
  "backoffJitter": 0.25,
  "retryAfterMaxMs": 60000,
  "maxRetries": 5,
  "retryBudgetMs": 30000,
  "nonRetryableErrorCodes": [
    "service_paused",
    "upstream_unauthorized",
    "invalid_api_key",
    "insufficient_quota"
  ],
  "logFile": "proxy.log"
}
```

| Field | Purpose |
| --- | --- |
| `blockedModels` *(top-level)* | **Global deny-list applied to every provider.** Defaults to `["gpt-6-luna"]` when omitted; set to `[]` to disable globally |
| `name` | Provider/mode id used in `/m/<name>/v1/*`, profiles (`codex -p <name>`), and dashboard cards |
| `baseUrl` | Upstream root URL (ending in `/v1`; never doubled) |
| `bearerToken` | Injected server-side so Codex only holds a local placeholder token. Never returned by any endpoint or written to logs |
| `model` | *(Optional, **no fallback**)* Rewrite **every** request's `model` field to this value. Rejected locally if the target is blocked |
| `allowedModels` | *(Optional whitelist, **no fallback**)* Allow **only** these requested models (e.g. `"gpt-6.3-astra"`); reject all others locally with `HTTP 400 model_not_allowed` |
| `blockedModels` *(per-provider)* | *(Optional, **no fallback**)* Extra models rejected locally with `HTTP 400 model_blocked`, added on top of the global deny-list |
| `modelAliases` | *(Optional)* Map specific requested models to a target model. The alias target is also checked against blocked lists before any upstream call |
| `maxRetries` | *(Optional, default `5`, env `CHATFLOWAI_MAX_RETRIES`)* Maximum transient retries after the first attempt. When the budget is exhausted the last failure is surfaced (`outcome: "retry_budget_exhausted"`, `retryStopReason`) instead of retrying forever |
| `retryBudgetMs` | *(Optional, default `30000`, env `CHATFLOWAI_RETRY_BUDGET_MS`; `0` disables)* Wall-clock cap on transient retries; no new retry starts if the next backoff would cross it. For **rate limits (429 / `rate_limit_exceeded`)** this cap only ends the fast-fail window: the stream then enters a patient tail so a time-based rate limit does not terminate the caller's turn |
| `rateLimitPatientMs` | *(Optional, default `180000`, env `CHATFLOWAI_RATE_LIMIT_PATIENT_MS`; `0` disables)* How long a streaming 429/rate-limit keeps the HTTP `200` SSE stream open with heartbeats and keeps retrying after the fast-fail budget is spent, so the turn completes when the limit clears instead of ending with an SSE error event. 5xx and hard failures are unaffected |
| `nonRetryableErrorCodes` | *(Optional)* Persistent error codes that are never retried even on 5xx, so an outer router can fail over immediately. Defaults to `service_paused`, `upstream_unauthorized`, `invalid_api_key`, `insufficient_quota` |

**Matching rules:** model names are trimmed, compared case-insensitively, and provider prefixes such as `openai/gpt-6-luna` are stripped for matching (`canonicalModel`). Both the requested model **and** the rewritten/upstream target are checked. Blocked rules always take precedence over whitelist entries, so a model can't be both allowed and blocked on the same provider.

> **Dashboard edits:** Add/Edit/Delete provider, whitelist, blocked-list, and Set active actions from the dashboard are saved to `config.json` immediately and take effect for new requests without restarting the proxy. Manual JSON edits still require restarting the proxy process.

---

## 🔌 Endpoints

| Endpoint | Description |
| --- | --- |
| `POST /v1/*` | Forwarded to the current `defaultMode` |
| `POST /m/<mode>/v1/*` | Forwarded to the explicit named mode (`404` if unknown) |
| `GET /__chatflowai/health` | Mode info, policy (blocked/whitelist/aliases), uptime, counters, last request summary *(never exposes keys)* |
| `GET /__chatflowai/mode` | List providers/modes and active default *(never exposes keys; shows only `hasToken`)* |
| `POST /__chatflowai/mode` | Switch default provider at runtime **and persist** it for **new** `/v1/*` requests (`{"name":"backup"}`) |
| `GET /__chatflowai/providers` | List providers with public settings/policy *(no keys)* |
| `POST /__chatflowai/providers` | Add or update a provider (Base URL, API key, fixed model, aliases, `allowedModels`, `blockedModels`, optional `setActive`). Blank API key on edit keeps the saved key; changes persist to `config.json` |
| `DELETE /__chatflowai/providers/<name>` | Delete a provider. The last provider cannot be deleted; deleting the active one promotes the first remaining provider |
| `GET /__chatflowai/settings` | Windows startup entry status + launcher/shortcut status *(never exposes keys)* |
| `POST /__chatflowai/settings` | JSON `{"startup":true|false}` toggles fixed Windows Run entries; `{"createShortcuts":true}` creates/repairs fixed Desktop + Start Menu shortcuts (Windows only) |
| `GET http://127.0.0.1:8788/` | Live dashboard UI with provider management + Settings modal |
| `GET http://127.0.0.1:8788/api/data` | Dashboard JSON snapshot (requests, retries, `blockedLog`, policy details) |
| `GET/POST http://127.0.0.1:8788/api/settings` | Same-origin dashboard forwarding to `/__chatflowai/settings` |
| `GET/POST http://127.0.0.1:8788/api/providers` | Same-origin dashboard forwarding to the proxy provider API |
| `DELETE http://127.0.0.1:8788/api/providers/<name>` | Same-origin provider delete forwarding |
| `POST http://127.0.0.1:8788/api/activate` | Same-origin active-provider switch forwarding (`{"name":"backup"}`) |

---

## 📊 Real-World Reliability & Latency

Measured with [`scripts/probe.mjs`](scripts/probe.mjs) (`5` streaming requests, `1.5 s` gap, single-word `"pong"` prompt against a busy Responses API gateway):

| Metric | Direct (no proxy) | Through Abdo Proxy |
| --- | --- | --- |
| **Completion rate** | 4/5 (**80%**) — `#3` failed `429` | **5/5 (100%)** — `#1` recovered `429 → 200` invisibly |
| **Healthy header overhead** | — | **`+1 ms` to `+11 ms`** |
| **Median total latency** | `2943 ms` | `2721 ms` |

Run your own before/after comparison anytime:

```bash
CF_KEY=sk-your-key node scripts/probe.mjs --base https://api.example.com/v1 --count 5 --gap 1500 --label direct
CF_KEY=local-proxy node scripts/probe.mjs --base http://127.0.0.1:8787/v1 --count 5 --gap 1500 --label proxied
```

---

## 🧪 Verification & Security

```bash
npm run check         # syntax check + zero-leak scan + full 19-test suite
npm run build:ps1     # regenerate install-abdo-proxy.ps1 + update-abdo-proxy.ps1
```

- **19 deterministic mock-upstream tests** covering healthy passthrough, `429` queue-full recovery, `502 Bad Gateway × 3 → 200 SSE`, `503` recovery, pre-commit stream drops, non-retryable `400`/`404` regression checks, heartbeats, client disconnect cancellation, early SSE headers, strict multi-mode switching, `modelAliases`, global/per-provider `blockedModels` + `allowedModels` (no fallback), blocked-model log events, provider CRUD/whitelist edits, active switching, config persistence, API-key preservation/non-leakage, dashboard API forwarding, and isolated Windows startup-registry + real `.lnk` shortcut tests via `/api/settings`.
- **Automated leak guard** (`scripts/check-leaks.mjs`) can be run locally before sharing any build or source archive.

See [SECURITY.md](SECURITY.md) and [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md) for details.

---

## 🤝 Community & Author

Built with ❤️ by **Abdelrhman** — Discord: **`@abdelrhman0536`**

If Abdo Proxy saved your Codex turns from `429`/`502`/`503` drops, share it with others who use Codex!
Contributions are welcome; see [CONTRIBUTING.md](CONTRIBUTING.md).

## 📄 License

[MIT](LICENSE) © 2026 Abdelrhman (`@abdelrhman0536`)
