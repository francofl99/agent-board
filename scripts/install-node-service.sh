#!/usr/bin/env bash
set -euo pipefail

# Installs a systemd user service for Agent Board in remote-node mode on Linux
# and optionally exposes it over Tailscale Serve (HTTPS + Bearer token).
REPO_DIR="$(cd "$(dirname "$0")/.." && pwd)"
NODE_BIN="$(command -v node || true)"
NPM_BIN="$(command -v npm || true)"

if [[ -z "$NODE_BIN" || -z "$NPM_BIN" ]]; then
  echo "Error: node y npm deben estar en PATH antes de instalar el servicio." >&2
  exit 1
fi

NODE_DIR="$(dirname "$NODE_BIN")"
SERVICE_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
SERVICE_FILE="$SERVICE_DIR/agent-board-node.service"
PORT="${AGENT_BOARD_PORT:-4319}"
TS_PORT="${AGENT_BOARD_TAILSCALE_PORT:-8443}"

mkdir -p "$SERVICE_DIR"

cat > "$SERVICE_FILE" <<EOF
[Unit]
Description=Agent Board Remote Node
After=network-online.target

[Service]
Type=simple
WorkingDirectory=$REPO_DIR
Environment=AGENT_BOARD_NODE=1
Environment=AGENT_BOARD_PORT=$PORT
Environment=PATH=$NODE_DIR:$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin
ExecStart=$NPM_BIN --prefix server run serve
Restart=on-failure
RestartSec=3

[Install]
WantedBy=default.target
EOF

systemctl --user daemon-reload
systemctl --user enable --now agent-board-node.service

echo ""
echo "Servicio instalado y activo: agent-board-node.service"
echo "Logs: journalctl --user -u agent-board-node.service -f"
echo ""
if command -v tailscale >/dev/null 2>&1; then
  echo "Para exponerlo por Tailscale HTTPS (una sola vez):"
  echo "  tailscale serve --bg --https=$TS_PORT http://127.0.0.1:$PORT"
  echo ""
  echo "Nota: si querés que el servicio siga corriendo al cerrar tu sesión SSH:"
  echo "  sudo loginctl enable-linger $USER"
fi
