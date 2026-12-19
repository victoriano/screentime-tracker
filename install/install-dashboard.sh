#!/bin/zsh
# Optional: keep the dashboard always running on http://localhost:3917
# and rebuild data/parquet every 15 minutes and at login, precompute the default views (snapshots.py)
# and upload it all to Cloudflare R2.
# If an LLM is configured in local.env (LLM_API_KEY or LLM_OP_REF), also write AI time entries every hour.
set -euo pipefail
ROOT=${0:A:h:h}
[[ -f "$ROOT/local.env" ]] && source "$ROOT/local.env"
PREFIX="${STT_LABEL_PREFIX:-local.screentime}"
LOGDIR="$HOME/Library/Logs/screentime-tracker"
LA="$HOME/Library/LaunchAgents"
PATH_ENV="/opt/homebrew/bin:/opt/homebrew/opt/node@22/bin:/usr/local/bin:/usr/bin:/bin"
mkdir -p "$LOGDIR" "$LA"

cd "$ROOT/dashboard" && pnpm install --frozen-lockfile && pnpm build

source "$ROOT/install/launchers.sh"
build_launcher Menu swiftc -O "$ROOT/install/Menu.swift"
cp "$ROOT/assets/menubar.png" "$BIN/menubar.png"   # menu bar icon, read next to the Menu binary
build_dashboard_launcher Dashboard -DDASHBOARD
build_dashboard_launcher Rebuild

write_plist() { # label, program args (xml), extra keys (xml)
  cat > "$LA/$1.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$1</string>
  <key>ProgramArguments</key><array>$2</array>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>$PATH_ENV</string></dict>
  <key>StandardErrorPath</key><string>$LOGDIR/$1.log</string>
  <key>StandardOutPath</key><string>$LOGDIR/$1.log</string>
  $3
</dict></plist>
EOF
  launchctl bootout "gui/$(id -u)/$1" 2>/dev/null && sleep 2 || true
  launchctl bootstrap "gui/$(id -u)" "$LA/$1.plist"
}

write_plist "$PREFIX-dashboard" \
  "<string>$BIN/ScreenTimeTracker Dashboard</string><string>$BIN/ScreenTimeTracker Menu</string><string>-c</string><string>cd '$ROOT/dashboard' &amp;&amp; exec pnpm start -p 3917</string>" \
  "<key>RunAtLoad</key><true/><key>KeepAlive</key><true/>"

write_plist "$PREFIX-rebuild" \
  "<string>$BIN/ScreenTimeTracker Rebuild</string><string>-c</string><string>cd '$ROOT' &amp;&amp; uv run scripts/build_db.py &amp;&amp; uv run scripts/snapshots.py &amp;&amp; uv run scripts/sync_r2.py</string>" \
  "<key>RunAtLoad</key><true/><key>StartInterval</key><integer>900</integer>"

if [[ -n "${LLM_API_KEY:-}${LLM_OP_REF:-}" ]]; then
  build_dashboard_launcher Entries
  write_plist "$PREFIX-entries" \
    "<string>$BIN/ScreenTimeTracker Entries</string><string>-c</string><string>cd '$ROOT' &amp;&amp; uv run scripts/entries.py</string>" \
    "<key>StartInterval</key><integer>3600</integer>"
  echo "AI time entries: every hour (data/entries/)"
fi

echo "Dashboard: http://localhost:3917 (data rebuilt every 15 min)"
