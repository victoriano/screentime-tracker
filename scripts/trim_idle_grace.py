"""One-off: apply the agent's idle-grace trim to spans recorded before it existed.

stt-agent only notices idle IDLE_AFTER (180 s) after the last input, so until the agent did it itself
(markIdleSince) those 180 s before every idle stretch were saved as active. For each idle span that directly
follows an active span without audio, mark the 180 s before it as idle (splitting the span that straddles it).
Spans with audio or a call are left alone. Runs once: a 'idle_grace_trimmed' system event marks it done.

    uv run scripts/trim_idle_grace.py [path/to/tracker.db] [--dry-run]
"""
import sqlite3
import sys
from pathlib import Path

GRACE = 180
args = [a for a in sys.argv[1:] if not a.startswith("--")]
dry = "--dry-run" in sys.argv
db = Path(args[0]) if args else Path.home() / "Library/Application Support/screentime-tracker/tracker.db"
con = sqlite3.connect(db, timeout=30)
con.row_factory = sqlite3.Row
if con.execute("SELECT 1 FROM system_events WHERE event = 'idle_grace_trimmed'").fetchone():
    sys.exit("already done")

# The agent trims by itself since it started with the in_call column: only older idle starts are fixed here.
since = con.execute("SELECT min(start_ts) FROM spans WHERE in_call IS NOT NULL").fetchone()[0] or 1e12
dev = "coalesce(device_id, device)"
starts = con.execute(f"""
    SELECT s.start_ts AS t, {dev.replace('device', 's.device')} AS dev FROM spans s
    WHERE s.is_idle = 1 AND s.start_ts < ? AND EXISTS (
      SELECT 1 FROM spans p WHERE coalesce(p.device_id, p.device) = coalesce(s.device_id, s.device)
        AND p.is_idle = 0 AND coalesce(p.audible, 0) = 0 AND abs(p.end_ts - s.start_ts) < 2)
    ORDER BY s.start_ts""", [since]).fetchall()

def active_secs():
    return con.execute("SELECT coalesce(sum(duration), 0) FROM spans WHERE is_idle = 0").fetchone()[0]

before = active_secs()
keep = f"{dev} = ? AND is_idle = 0 AND coalesce(audible, 0) = 0 AND coalesce(in_call, 0) = 0"
cols = ("start_ts,end_ts,duration,device,device_id,app_name,bundle_id,window_title,url,domain,tab_title,"
        "browser_profile,audible,in_call,is_idle,displays,source")
with con:
    for r in starts:
        lo, hi = r["t"] - GRACE, r["t"]
        for s in con.execute(f"SELECT id, end_ts FROM spans WHERE {keep} AND start_ts < ? AND end_ts > ?",
                             [r["dev"], lo, lo]).fetchall():
            cut_end = min(s["end_ts"], hi)
            con.execute(f"""INSERT INTO spans({cols}) SELECT ?, ?, ? - ?, device,device_id,app_name,bundle_id,window_title,url,
                            domain,tab_title,browser_profile,audible,in_call,1,displays,source FROM spans WHERE id = ?""",
                        [lo, cut_end, cut_end, lo, s["id"]])
            if s["end_ts"] > hi:   # span covers the whole grace: keep its tail active
                con.execute(f"""INSERT INTO spans({cols}) SELECT ?, end_ts, end_ts - ?, device,device_id,app_name,bundle_id,
                                window_title,url,domain,tab_title,browser_profile,audible,in_call,0,displays,source
                                FROM spans WHERE id = ?""", [hi, hi, s["id"]])
            con.execute("UPDATE spans SET end_ts = ?, duration = ? - start_ts WHERE id = ?", [lo, lo, s["id"]])
        # Spans fully inside the grace (end at most at the idle start).
        con.execute(f"UPDATE spans SET is_idle = 1 WHERE {keep} AND start_ts >= ? AND end_ts <= ?", [r["dev"], lo, hi + 1])
    after = active_secs()
    print(f"{len(starts)} idle starts; active {before / 3600:.2f} h -> {after / 3600:.2f} h (-{(before - after) / 3600:.2f} h)")
    if dry:
        raise SystemExit(con.rollback() or "dry run: rolled back")
    con.execute("INSERT INTO system_events(ts, event, detail) VALUES(strftime('%s','now'), 'idle_grace_trimmed', ?)",
                [f"{len(starts)} idle starts, -{round(before - after)} s"])
