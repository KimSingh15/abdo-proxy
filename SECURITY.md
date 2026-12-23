# Security Policy

## Local-First Secret Handling
- Abdo Proxy runs **strictly on `127.0.0.1`** by default.
- Upstream API keys live **only** inside your local `config.json` (never in `~/.codex/config.toml`, never in logs, never in `/__chatflowai/health`, `/__chatflowai/mode`, `/__chatflowai/providers`, `/api/data`, or dashboard API responses). Provider APIs expose only a boolean `hasToken`.
- Provider management endpoints (`POST /__chatflowai/providers`) accept a key only in the JSON request body to save or replace it; existing keys are preserved when the field is blank, and keys are never echoed back. The dashboard backend forwards writes same-origin so browser UI code never handles a saved key.
- Both servers reject non-loopback `Host` headers (DNS-rebinding guard) unless intentionally bound to all interfaces (`0.0.0.0` / `::`).
- The Windows installer (`install-abdo-proxy.ps1`) and updater (`update-abdo-proxy.ps1`) apply `icacls` permissions restricting `config.json` to the current Windows user; the updater also restricts its private backup copy. `scripts/install.sh` writes it with `chmod 600`. Runtime provider/active switches rewrite `config.json` with owner-only permissions (`0600`).
- The local-only `GET/POST /__chatflowai/settings` endpoint (forwarded same-origin as `/api/settings`) only toggles the fixed `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` values `AbdoProxyServer` / `AbdoProxyDashboard` and creates fixed `Abdo Proxy.lnk` shortcuts in the user's Desktop and Start Menu folders. It never accepts executable paths, shell commands, or registry keys from request data.
- Windows startup commands and shortcuts point only at the hidden launcher scripts inside the install directory; API keys are never written into the registry, shortcuts, or Codex `config.toml`.
- Run `npm run check:leaks` before sharing any build, archive, or commit to block accidental secret leaks.

## Reporting a Vulnerability
If you find a security issue, please **do not** open a public issue with exploit details. Contact **`@abdelrhman0536`** on Discord first so it can be patched privately.
