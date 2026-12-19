# Sourced by the two installers. Replace binaries atomically on upgrades.
BIN="$HOME/Library/Application Support/screentime-tracker/bin"
mkdir -p "$BIN"
build_launcher() {
  local name="$BIN/ScreenTimeTracker $1"
  shift
  "$@" -o "$name.new"
  mv -f "$name.new" "$name"
}
build_dashboard_launcher() {
  local job="$1"
  shift
  build_launcher "$job" clang -O2 "$@" "$ROOT/install/launcher.c"
}
