# Troubleshooting Guide

## `HTTP 401 Unauthorized`
Abdo Proxy does **not** retry `401` responses because retrying an invalid, expired, or empty key would loop forever.
- Check your API key in `~/.codex/abdo-proxy/config.json` (or re-run `.\install-abdo-proxy.ps1 -AddProvider`).
- Common messages from OpenAI-compatible gateways:
  - *token expired* → create a token with a future or unlimited expiry.
  - *quota exhausted* → top up or swap in a funded key.
- Restart the proxy after manually editing `config.json` (changes saved from the dashboard apply to new requests without a restart).

## `HTTP 403 endpoint_disabled` / `INSUFFICIENT_BALANCE`
- Some gateways only support `/v1/responses` (not `/v1/chat/completions`). Make sure Codex uses `wire_api = "responses"`.
- `INSUFFICIENT_BALANCE` means your upstream account needs credits.

## Old Codex sessions still hitting an old provider (`503`)
Codex stores `model_provider` inside each session's rollout metadata. If an old session still points at a dead provider:
1. Repoint that `[model_providers.<old-name>]` block in `~/.codex/config.toml` to `http://127.0.0.1:8787/m/<working-mode>/v1`, **or**
2. Point the old mode in `config.json` at your healthy upstream so already-running sessions recover without restarting Codex.

## `HTTP 400 model_blocked` / `model_not_allowed`
Abdo Proxy blocks `gpt-6-luna` **by default on every provider** with zero fallback. It never rewrites or forwards a blocked request upstream.
- Check the error body's `error.rule`:
  - `blocked` — the requested model matched the global deny-list or a provider's `blockedModels`.
  - `not_whitelisted` — the provider has `allowedModels` configured and the requested model is not in it.
  - `missing_model` — a whitelist is configured but the JSON request omitted `model`.
  - `rewrite_to_blocked` — the provider's fixed `model` or a `modelAliases` target resolves to a blocked model; the request is rejected locally.
- Open the dashboard **Blocked models** panel or trace drawer to see the requested model, provider, rule, and attempted rewrite target.
- To manage approved models (for example whitelist `gpt-6.3-astra` only), click **Edit** on the provider card and fill **Model whitelist** (one model per line or comma separated), then Save.
- The global list is top-level `blockedModels` in `config.json` (default `["gpt-6-luna"]`). A whitelist entry never overrides a blocked rule; remove the model from the global/per-provider deny-list if you genuinely intend to allow it.

## Provider edits from the dashboard did not apply
- Provider controls are enabled only while the proxy is online in the dashboard header.
- Writes require the current `config.json` to be writable by your user; the proxy rewrites it atomically with saved providers and `defaultMode`.
- A blank API key field while editing keeps the existing saved key. Enter a new key only when replacing it.
- The last remaining provider cannot be deleted. Each provider's **Edit** dialog has a **Delete provider** button; add new providers with **Add provider**.

## Windows startup / “Abdo Proxy” shortcut
- Open the dashboard and click **Settings** in the top-right. You can toggle **Run automatically at Windows startup** and check or recreate the Desktop and Start Menu shortcuts.
- Toggling startup off removes the `AbdoProxyServer` and `AbdoProxyDashboard` values from `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` immediately — restart Windows or sign out/in to verify it no longer auto-starts.
- If the Settings panel says **Launchers missing**, run `.\update-abdo-proxy.ps1` on an existing install or `.\install-abdo-proxy.ps1` for a fresh one; both restore `start-hidden.vbs`, `start-dashboard-hidden.vbs`, and `start-abdo-proxy.vbs`.
- On install, answer `n` to the automatic-startup question or pass `-NoStartup`. On update, the existing startup preference is preserved; pass `-Startup` or `-NoStartup` to force it.
- Startup and shortcut controls are Windows-only; other platforms show them as unavailable.

## Updating an older Abdo Proxy installation
1. Run the updater from the folder containing `update-abdo-proxy.ps1`:
   ```powershell
   powershell -ExecutionPolicy Bypass -File .\update-abdo-proxy.ps1
   ```
2. It looks for `config.json` in `%USERPROFILE%\.codex\abdo-proxy`. If you installed elsewhere, pass `-InstallDir "D:\Your\Path"`.
3. A backup of the old runtime and config is written to `<InstallDir>\backups\update-<timestamp>` before files are replaced. Existing providers, API keys, active provider, whitelist/blocklist policy, aliases, and custom tuning are kept.
4. If you do not want to modify Codex config or start services immediately, add `-SkipCodexConfig -NoStart`.
5. To add another provider after updating, run `.\install-abdo-proxy.ps1 -AddProvider`.

## Infinite `503` retries for a single background model
If an upstream doesn't host a specific model (for example a mini/background model Codex invokes automatically), add a `modelAliases` entry on that mode in `config.json`:
```json
"modelAliases": {
  "unsupported-model": "supported-model"
}
```
Supported models continue to pass through untouched.

## Port `8787` or `8788` already in use
Override ports with environment variables or installer/updater flags. Using `0` (the default for `-Port` / `-DashboardPort`) keeps the existing install's detected ports:
```powershell
.\install-abdo-proxy.ps1 -Port 9787 -DashboardPort 9788
.\update-abdo-proxy.ps1 -Port 9787 -DashboardPort 9788
```

## Dashboard shows `Proxy offline`
- Verify the proxy is running: `GET http://127.0.0.1:8787/__chatflowai/health`
- Windows: double-click the **Abdo Proxy** Desktop shortcut or run `start-abdo-proxy.vbs`.
- macOS / Linux: run `node src/server.mjs` and `node src/dashboard.mjs`.
