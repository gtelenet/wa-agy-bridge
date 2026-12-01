#!/usr/bin/env bash
set -e

export PATH="$HOME/.local/bin:$HOME/.gemini/bin:$PATH"
mkdir -p "$HOME/workspace"

# If GEMINI_API_KEY is set, configure Antigravity CLI for headless API-key auth automatically
if [ -n "$GEMINI_API_KEY" ]; then
  mkdir -p "$HOME/.gemini/antigravity-cli"
  if [ ! -f "$HOME/.gemini/antigravity-cli/settings.json" ]; then
    printf '{\n  "modelProvider": "gemini"\n}\n' > "$HOME/.gemini/antigravity-cli/settings.json"
    echo "[Entrypoint] Configured Antigravity CLI with GEMINI_API_KEY."
  fi
fi

exec node /app/bridge.js
