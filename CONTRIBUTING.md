# Contributing to Abdo Proxy

Thanks for helping make **Abdo Proxy** more reliable for everyone!

## Principles
1. **Zero external runtime dependencies** — keep `src/server.mjs` and `src/dashboard.mjs` pure Node.js (`>= 20`) built-in modules only.
2. **Zero secret leaks** — never commit API keys, personal paths, or private upstream domains. Run `npm run check:leaks` before pushing.
3. **Strict mode & model isolation** — retry only the selected mode; never silently fail over to a different upstream provider; keep the global/per-provider `blockedModels` + `allowedModels` and rewrite-target checks before any fetch so blocked models (like `gpt-6-luna`) can never leak upstream.
4. **Write-only API keys** — provider management responses, logs, and dashboard payloads must never include bearer tokens; editing with a blank key must preserve the stored key.
5. **Regenerate the Windows scripts** — if you change `src/server.mjs`, `src/dashboard.mjs`, `public/dashboard.html`, or `scripts/build-installer.mjs`, run `npm run build:ps1` and commit the updated `install-abdo-proxy.ps1` and `update-abdo-proxy.ps1`.
6. **Safe updates & Windows settings** — `update-abdo-proxy.ps1` must preserve existing providers, API keys, policy, ports, and Codex config while backing up the old install. Startup/shortcut changes go through the local-only `/__chatflowai/settings` API and must never run arbitrary commands from request data.

## Local verification
```bash
npm run check
```
This runs syntax validation, the secret leak guard, and the full mock-upstream test suite (`tests/proxy.test.mjs`).

## Questions or ideas
Reach out on Discord: **`@abdelrhman0536`**.
