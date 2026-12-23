#!/usr/bin/env bash
# Abdo Proxy — macOS / Linux Installer & Custom Provider Setup
# Created by @abdelrhman0536 (Discord)
# Zero bundled API keys — all credentials stay strictly in ~/.codex/abdo-proxy/config.json (chmod 600).
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
INSTALL_DIR="${ABDO_PROXY_DIR:-$HOME/.codex/abdo-proxy}"
CODEX_DIR="$HOME/.codex"
PORT="${ABDO_PROXY_PORT:-8787}"
DASH_PORT="${ABDO_PROXY_DASHBOARD_PORT:-8788}"

echo ""
echo "  ======================================================"
echo "     ABDO PROXY  |  Codex Retry Proxy & Live Dashboard"
echo "     Created by Discord: @abdelrhman0536"
echo "  ======================================================"
echo "  No bundled API keys. All keys stay strictly on your PC."
echo ""

command -v node >/dev/null 2>&1 || { echo "ERROR: Node.js >= 20 is required."; exit 1; }
NODE_MAJOR="$(node -p "process.versions.node.split('.')[0]")"
if [ "$NODE_MAJOR" -lt 20 ]; then
  echo "ERROR: Node.js >= 20 is required (found $(node -v))."
  exit 1
fi
echo "  [OK] Node.js $(node -v)"

mkdir -p "$INSTALL_DIR" "$CODEX_DIR"
cp "$REPO_DIR/src/server.mjs" "$INSTALL_DIR/server.mjs"
cp "$REPO_DIR/src/compaction.mjs" "$REPO_DIR/src/summary.mjs" "$INSTALL_DIR/"
cp "$REPO_DIR/src/dashboard.mjs" "$INSTALL_DIR/dashboard.mjs"
cp "$REPO_DIR/public/dashboard.html" "$INSTALL_DIR/dashboard.html"
echo "  [OK] Copied runtime files -> $INSTALL_DIR"

read -r -p "  Provider name (e.g. myapi) [custom]: " P_NAME
P_NAME="${P_NAME:-custom}"
read -r -p "  API base URL (e.g. https://api.example.com/v1): " P_URL
P_URL="${P_URL%/}"
case "$P_URL" in
  http://*|https://*) ;;
  *) echo "ERROR: URL must start with http:// or https://"; exit 1 ;;
esac
read -r -s -p "  API key (hidden): " P_KEY
echo ""
[ -n "$P_KEY" ] || { echo "ERROR: API key cannot be empty."; exit 1; }
read -r -p "  Optional fixed model override (Enter to pass through): " P_MODEL

CFG_PATH="$INSTALL_DIR/config.json"
P_NAME="$P_NAME" P_URL="$P_URL" P_KEY="$P_KEY" P_MODEL="$P_MODEL" PORT="$PORT" CFG_PATH="$CFG_PATH" node --input-type=module -e '
import fs from "node:fs";
const cfgPath = process.env.CFG_PATH;
let cfg = {
  host: "127.0.0.1",
  port: Number(process.env.PORT || 8787),
  defaultMode: process.env.P_NAME,
  blockedModels: ["gpt-6-luna"],
  compaction: {
    enabled: true,
    maxInputItems: 120,
    minInputItems: 40,
    llmSummary: true,
    summaryMaxOutputTokens: 400,
    summaryTimeoutMs: 10000,
    maxBodyBytes: 1500000,
    preserveFirstUserTurn: true,
    preserveAllUserTurns: true,
  },
  modes: [],
  headerTimeoutMs: 180000,
  precommitStallTimeoutMs: 120000,
  heartbeatIntervalMs: 5000,
  earlyHeadersGraceMs: 3000,
  backoffInitialMs: 500,
  backoffMaxMs: 5000,
  backoffJitter: 0.25,
  retryAfterMaxMs: 60000,
  logFile: "proxy.log",
};
if (fs.existsSync(cfgPath)) {
  try { cfg = { ...cfg, ...JSON.parse(fs.readFileSync(cfgPath, "utf8")) }; } catch {}
}
const entry = {
  name: process.env.P_NAME,
  baseUrl: process.env.P_URL,
  bearerToken: process.env.P_KEY,
};
if (process.env.P_MODEL) entry.model = process.env.P_MODEL;
cfg.modes = (cfg.modes || []).filter((m) => m.name !== entry.name).concat([entry]);
cfg.defaultMode = entry.name;
fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), { mode: 0o600 });
fs.chmodSync(cfgPath, 0o600);
console.log("  [OK] Saved local config -> " + cfgPath + " (chmod 600)");
'

cat > "$CODEX_DIR/${P_NAME}.config.toml" <<EOF
# Codex profile for Abdo Proxy (@abdelrhman0536): codex -p ${P_NAME}
model_provider = "${P_NAME}"
model_reasoning_effort = "high"
EOF
echo "  [OK] Wrote Codex profile -> $CODEX_DIR/${P_NAME}.config.toml"

echo ""
echo "  Add this block to ~/.codex/config.toml:"
echo "    model_provider = \"${P_NAME}\""
echo ""
echo "    [model_providers.${P_NAME}]"
echo "    name = \"${P_NAME} (Abdo Proxy)\""
echo "    base_url = \"http://127.0.0.1:${PORT}/m/${P_NAME}/v1\""
echo "    wire_api = \"responses\""
echo "    experimental_bearer_token = \"local-${P_NAME}-proxy\""
echo "    requires_openai_auth = false"
echo "    supports_websockets = false"
echo "    request_max_retries = 5"
echo "    stream_max_retries = 5"
echo "    stream_idle_timeout_ms = 300000"
echo ""
echo "  Start proxy     : node \"$INSTALL_DIR/server.mjs\""
echo "  Start dashboard : CHATFLOWAI_DASHBOARD_PORT=$DASH_PORT CHATFLOWAI_PROXY_URL=http://127.0.0.1:$PORT node \"$INSTALL_DIR/dashboard.mjs\""
echo "  Dashboard URL   : http://127.0.0.1:$DASH_PORT/"
echo ""
