#!/bin/zsh
# Health check of a screentime-tracker install. Read-only: it changes nothing.
#   zsh install/doctor.sh        # exit 0 = all OK, 1 = something needs attention
# Checks: tools, stt-agent (launchd, port, Accessibility, recent spans, device id), Chrome extension per
# open profile, dashboard, data freshness (DuckDB, Parquet), background jobs and the last R2 upload.
setopt no_unset pipe_fail
ROOT=${0:A:h:h}
[[ -f "$ROOT/local.env" ]] && source "$ROOT/local.env" 2>/dev/null
PREFIX="${STT_LABEL_PREFIX:-local.screentime}"
SUPPORT="$HOME/Library/Application Support/screentime-tracker"
DB="$SUPPORT/tracker.db"
LOGDIR="$HOME/Library/Logs/screentime-tracker"
SILENT_MIN=${STT_EXTENSION_SILENT_MIN:-10}
NOW=$(date +%s)
fails=0 warns=0

if [[ -t 1 ]]; then G=$'\e[32m' Y=$'\e[33m' R=$'\e[31m' D=$'\e[2m' N=$'\e[0m'; else G= Y= R= D= N=; fi
ok()   { print -r -- "  ${G}✓${N} $1"; }
warn() { print -r -- "  ${Y}!${N} $1"; (( warns++ )); }
fail() { print -r -- "  ${R}✗${N} $1"; (( fails++ )); }
hint() { print -r -- "    ${D}→ $1${N}"; }
section() { print -r -- ""; print -r -- "$1"; }
ago() { local s=$1; (( s < 120 )) && print "${s} s" && return; (( s < 7200 )) && print "$(( s / 60 )) min" && return
        (( s < 172800 )) && print "$(( s / 3600 )) h" && return; print "$(( s / 86400 )) d"; }
q() { sqlite3 -readonly "$DB" "$1" 2>/dev/null; }
job_pid() { launchctl list 2>/dev/null | awk -v l="$1" '$3 == l { print $1 }'; }
job_status() { launchctl list 2>/dev/null | awk -v l="$1" '$3 == l { print $2 }'; }

print "screentime-tracker doctor · $(scutil --get ComputerName 2>/dev/null) · $(date '+%F %T')"

section "Tools"
for t in swift uv node pnpm sqlite3; do
  if command -v $t >/dev/null; then ok "$t"; else fail "$t not found"; fi
done

section "Mac agent (stt-agent)"
label="$PREFIX-tracker"
pid=$(job_pid "$label")
if [[ -z "$pid" && -z "$(launchctl list 2>/dev/null | awk -v l="$label" '$3 == l')" ]]; then
  fail "launchd job $label not loaded"; hint "install/install.sh"
elif [[ "$pid" == "-" || -z "$pid" ]]; then
  fail "launchd job $label loaded but not running (last exit $(job_status "$label"))"; hint "tail $LOGDIR/agent.log"
else
  ok "running (pid $pid, job $label)"
fi
if [[ "$(curl -s -o /dev/null -m 2 -w '%{http_code}' http://127.0.0.1:47621/ 2>/dev/null)" == 204 ]]; then
  ok "listening on 127.0.0.1:47621 for the extension"
else
  fail "nothing answers on 127.0.0.1:47621"
fi
if [[ -f "$DB" ]]; then
  ok "tracker.db $(du -h "$DB" | cut -f1 | tr -d ' ') ($(q 'SELECT count(*) FROM spans') spans)"
  ax=$(q "SELECT detail FROM system_events WHERE event = 'agent_start' ORDER BY ts DESC LIMIT 1")
  if [[ "$ax" == *accessibility=true* ]]; then ok "Accessibility granted (window titles)"
  else warn "Accessibility off at the last start: no window titles"; hint "System Settings › Privacy & Security › Accessibility › ScreenTimeTracker on, then: launchctl kickstart -k gui/$(id -u)/$label"; fi
  if [[ -f "$SUPPORT/paused-until" ]]; then
    pu=$(<"$SUPPORT/paused-until")
    if [[ "$pu" == 0 ]]; then warn "recording stopped from the menu bar (until resumed)"
    else warn "recording paused from the menu bar until $(date -r "$pu" '+%a %H:%M')"; fi
    hint "menu bar › Reanudar grabación, or: rm \"$SUPPORT/paused-until\""
  fi
  last=$(q "SELECT CAST(max(end_ts) AS INTEGER) FROM spans")
  if [[ -n "$last" ]] && (( NOW - last < 600 )); then ok "last span $(ago $(( NOW - last ))) ago"
  elif [[ -n "$last" ]]; then warn "last span $(ago $(( NOW - last ))) ago (fine if the Mac was locked or asleep)"
  else fail "no spans recorded yet"; fi
  if q "SELECT 1 FROM pragma_table_info('spans') WHERE name = 'device_id'" | grep -q 1; then
    devs=$(q "SELECT count(DISTINCT device_id) FROM spans WHERE device_id IS NOT NULL")
    cur=$(q "SELECT device || ' (' || device_id || ')' FROM spans WHERE device_id IS NOT NULL ORDER BY id DESC LIMIT 1")
    ok "device: ${cur:-pending first span}"
    names=$(q "SELECT count(DISTINCT device) FROM spans WHERE start_ts > unixepoch() - 7 * 86400")
    if (( names > 1 )) && [[ ! -f "$SUPPORT/devices.tsv" ]]; then
      warn "$names device names in the last 7 days and no devices.tsv"; hint "uv run scripts/devices.py (merge a Mac's old names into one)"
    fi
  else
    warn "spans have no device_id column yet (old stt-agent)"; hint "install/install.sh"
  fi
else
  fail "no tracker.db at $DB"
fi

section "Chrome extension"
LS="$HOME/Library/Application Support/Google/Chrome/Local State"
if [[ ! -f "$LS" ]]; then
  warn "Google Chrome profile data not found"
else
  chrome_running=0; pgrep -x "Google Chrome" >/dev/null && chrome_running=1
  (( chrome_running )) || print -r -- "  ${D}Chrome is not running: only showing the last signal per profile${N}"
  # dir|name|email|open
  profiles=$(/usr/bin/python3 - "$LS" "$chrome_running" <<'EOF'
import json, sys
st = json.load(open(sys.argv[1])).get("profile", {})
open_ = set(st.get("last_active_profiles", [])) if sys.argv[2] == "1" else set()
for d, v in sorted(st.get("info_cache", {}).items()):
    print("|".join([d, (v.get("name") or d).replace("|", "/"), v.get("user_name") or "", "1" if d in open_ else "0"]))
EOF
)
  anon=$(print -r -- "$profiles" | awk -F'|' '$3 == ""' | grep -c .)
  while IFS='|' read -r dir name email isopen; do
    [[ -z "$dir" ]] && continue
    if [[ -n "$email" ]]; then
      t=$(q "SELECT CAST(max(ts) AS INTEGER) FROM browser_events WHERE profile_email = '${email//\'/''}'")
    elif (( anon == 1 )); then
      t=$(q "SELECT CAST(max(ts) AS INTEGER) FROM browser_events WHERE coalesce(profile_email, '') = ''")
    else t=""; fi
    seen="never"; [[ -n "$t" ]] && seen="$(ago $(( NOW - t ))) ago"
    who="$name${email:+ <$email>} [$dir]"
    if [[ "$isopen" == 1 ]]; then
      if [[ -n "$t" ]] && (( NOW - t < SILENT_MIN * 60 )); then ok "$who: open, last signal $seen"
      else fail "$who: open but silent for ${SILENT_MIN}+ min (last signal: $seen)"
           hint "in that profile: chrome://extensions › Developer mode › Load unpacked › $ROOT/extension"; fi
    else
      print -r -- "  ${D}·${N} $who: closed, last signal $seen"
    fi
  done <<< "$profiles"
fi

section "Dashboard and background jobs"
if [[ "$(curl -s -o /dev/null -m 5 -w '%{http_code}' http://localhost:3917/ 2>/dev/null)" == 200 ]]; then ok "dashboard on http://localhost:3917"
else warn "dashboard not answering on :3917"; hint "install/install-dashboard.sh"; fi
for job in dashboard rebuild entries; do
  l="$PREFIX-$job"
  line=$(launchctl list 2>/dev/null | awk -v l="$l" '$3 == l')
  if [[ -z "$line" ]]; then [[ $job == entries ]] && print -r -- "  ${D}· $l not installed (optional)${N}" || warn "$l not loaded"
  else st=$(job_status "$l"); [[ "$st" == 0 ]] && ok "$l (last exit 0)" || warn "$l last exit $st"; hint_log="$LOGDIR/$l.log"; [[ "$st" != 0 ]] && hint "tail $hint_log"; fi
done

section "Data"
duck="$ROOT/data/screentime.duckdb"
if [[ -f "$duck" ]]; then
  m=$(stat -f %m "$duck"); age=$(( NOW - m ))
  (( age < 3600 )) && ok "data/screentime.duckdb $(du -h "$duck" | cut -f1 | tr -d ' '), rebuilt $(ago $age) ago" \
                   || warn "data/screentime.duckdb last rebuilt $(ago $age) ago"
else fail "no data/screentime.duckdb"; hint "uv run scripts/build_db.py"; fi
pq=$(ls "$ROOT"/data/parquet/activity/*/*.parquet 2>/dev/null | wc -l | tr -d ' ')
(( pq > 0 )) && ok "Parquet: $pq activity files" || fail "no Parquet files in data/parquet/activity"
rlog="$LOGDIR/$PREFIX-rebuild.log"
if [[ -f "$rlog" ]] && grep -q "r2://" "$rlog"; then
  ok "R2: $(grep 'r2://' "$rlog" | tail -1 | sed 's/^ *//') ($(ago $(( NOW - $(stat -f %m "$rlog") ))) ago)"
else print -r -- "  ${D}· R2 upload not seen in the rebuild log (optional)${N}"; fi

print ""
if (( fails )); then print -r -- "${R}$fails problem(s)${N}, $warns warning(s)"; exit 1
elif (( warns )); then print -r -- "${Y}OK with $warns warning(s)${N}"; exit 0
else print -r -- "${G}All OK${N}"; exit 0; fi
