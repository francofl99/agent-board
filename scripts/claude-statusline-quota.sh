#!/usr/bin/env bash
# Captures Claude Code statusLine stdin JSON (including rate_limits.five_hour / seven_day)
# and saves a lightweight snapshot to ~/.agent-board/claude-quota.json for Agent Board & personal-console.
#
# Usage in ~/.claude/settings.json:
# {
#   "statusLine": {
#     "type": "command",
#     "command": "/path/to/agent-board/scripts/claude-statusline-quota.sh"
#   }
# }

set -euo pipefail

INPUT="$(cat)"
OUT_DIR="${AGENT_BOARD_DIR:-$HOME/.agent-board}"
OUT_FILE="$OUT_DIR/claude-quota.json"
TMP_FILE="$OUT_FILE.tmp.$$"

mkdir -p "$OUT_DIR"

# Write snapshot asynchronously-safe via atomic rename using node or python3 or jq
if command -v node >/dev/null 2>&1; then
  printf '%s' "$INPUT" | node -e '
    const fs = require("fs");
    let raw = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", c => raw += c);
    process.stdin.on("end", () => {
      try {
        const d = JSON.parse(raw);
        if (d && d.rate_limits && (d.rate_limits.five_hour || d.rate_limits.seven_day)) {
          const snap = {
            rate_limits: d.rate_limits,
            model: d.model || null,
            cost: d.cost || null,
            updatedAt: new Date().toISOString(),
          };
          fs.writeFileSync(process.argv[1], JSON.stringify(snap, null, 2));
          fs.renameSync(process.argv[1], process.argv[2]);
        }
        const fh = d?.rate_limits?.five_hour?.used_percentage;
        const sd = d?.rate_limits?.seven_day?.used_percentage;
        const parts = [];
        if (typeof fh === "number") parts.push(`5h:${Math.round(fh)}%`);
        if (typeof sd === "number") parts.push(`7d:${Math.round(sd)}%`);
        if (parts.length) process.stdout.write(parts.join(" · "));
      } catch {}
    });
  ' "$TMP_FILE" "$OUT_FILE"
fi
