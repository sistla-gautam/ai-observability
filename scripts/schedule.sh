#!/usr/bin/env bash
# Runs this tool in the background with systemd user units.
#   schedule.sh import   import usage once a day
#   schedule.sh serve    keep the dashboard running, which telemetry needs
#   schedule.sh off      remove both
# The units point at the current Node and Claude Code, so run this again after moving either.
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
units=${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user
node=$(node -p process.execPath)
claude=$(type -P claude || echo claude)

service() { # <type> <command>
  cat <<UNIT
[Unit]
Description=AI observability: $2

[Service]
Type=$1
WorkingDirectory=$root
Environment="CLAUDE_BIN=$claude"
ExecStart="$node" --disable-warning=ExperimentalWarning src/main.ts $2
UNIT
}

mkdir -p "$units"
case "${1:-}" in
  import)
    service oneshot ingest > "$units/ai-observability-import.service"
    # Persistent runs a missed import as soon as the timer is next active.
    cat > "$units/ai-observability-import.timer" <<UNIT
[Unit]
Description=AI observability: daily import

[Timer]
OnCalendar=daily
Persistent=true

[Install]
WantedBy=timers.target
UNIT
    systemctl --user daemon-reload
    systemctl --user enable --now ai-observability-import.timer
    systemctl --user start ai-observability-import.service
    echo "Importing usage once a day."
    ;;
  serve)
    { service simple serve; printf 'Restart=on-failure\n\n[Install]\nWantedBy=default.target\n'; } \
      > "$units/ai-observability.service"
    systemctl --user daemon-reload
    systemctl --user enable --now ai-observability.service
    echo "Dashboard running in the background at http://127.0.0.1:4317"
    ;;
  off)
    systemctl --user disable --now ai-observability-import.timer ai-observability.service 2>/dev/null || true
    rm -f "$units"/ai-observability{.service,-import.service,-import.timer}
    systemctl --user daemon-reload
    echo "Background runs removed. Imported usage is kept."
    ;;
  *)
    echo "Usage: $0 <import|serve|off>" >&2
    exit 1
    ;;
esac
