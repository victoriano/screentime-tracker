#!/bin/zsh
# Build stt-agent, wrap it in ~/Applications/ScreenTimeTracker.app and start it at login.
set -euo pipefail
ROOT=${0:A:h:h}
APP="$HOME/Applications/ScreenTimeTracker.app"
[[ -f "$ROOT/local.env" ]] && source "$ROOT/local.env"
LABEL="${STT_LABEL_PREFIX:-local.screentime}-tracker"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
LOGDIR="$HOME/Library/Logs/screentime-tracker"

source "$ROOT/install/launchers.sh"

cd "$ROOT/agent" && swift build -c release
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources" "$LOGDIR"
cp .build/release/stt-agent "$APP/Contents/MacOS/stt-agent"
cp "$ROOT/assets/AppIcon.icns" "$APP/Contents/Resources/AppIcon.icns"   # made by scripts/make_icons.py
cat > "$APP/Contents/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>$LABEL</string>
  <key>CFBundleName</key><string>ScreenTimeTracker</string>
  <key>CFBundleExecutable</key><string>stt-agent</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleVersion</key><string>1.0</string>
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <key>LSUIElement</key><true/>
</dict></plist>
EOF
# Ad-hoc signature with a designated requirement on the bundle id (not the cdhash), so the Accessibility
# permission survives rebuilds: macOS checks the requirement, and it stays the same from build to build.
codesign --force --sign - --identifier "$LABEL" -r="designated => identifier \"$LABEL\"" "$APP"

ln -sfn "$APP/Contents/MacOS/stt-agent" "$BIN/ScreenTimeTracker"
cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key><array><string>$BIN/ScreenTimeTracker</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ProcessType</key><string>Interactive</string>
  <key>StandardErrorPath</key><string>$LOGDIR/agent.log</string>
  <key>StandardOutPath</key><string>$LOGDIR/agent.log</string>
</dict></plist>
EOF
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null && sleep 2 || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"
echo "Installed. Grant Accessibility to ScreenTimeTracker in System Settings > Privacy & Security > Accessibility,"
echo "then: launchctl kickstart -k gui/$(id -u)/$LABEL"
echo "Chrome extension: chrome://extensions > Developer mode > Load unpacked > $ROOT/extension (in every profile)"
