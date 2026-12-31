# /// script
# requires-python = ">=3.11"
# dependencies = ["duckdb>=1.1"]
# ///
"""Build data/screentime.duckdb from:
  - RescueTime API raw files (5-minute buckets, 2014 -> today)   data/rescuetime/raw/api/<source>/YYYY-MM.json
  - RescueTime web archives (hourly, with top category)          data/rescuetime/raw/web/*.csv.gz
  - the local tracker (per-second spans)                         ~/Library/Application Support/screentime-tracker/tracker.db

Main table `activity`: one row per (5-min bucket, activity, document) with the RescueTime schema:
  ts, seconds, activity, document, subcategory, category, productivity, source, origin
Local data is categorised with the most recent RescueTime categorisation of the same activity,
plus manual overrides in config/categories.csv (activity,subcategory,category,productivity).

Usage: uv run scripts/build_db.py
"""
import glob
import os
import shutil
from pathlib import Path

import duckdb

import iphone_import
from devices import read_aliases

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "data"
DB = DATA / "screentime.duckdb"
TRACKER = Path.home() / "Library/Application Support/screentime-tracker/tracker.db"
OVERRIDES = ROOT / "config" / "categories.csv"
IPHONE_APPS = ROOT / "config" / "iphone_apps.csv"
IPHONE = DATA / "iphone"

# Archive new iPhone events first (Apple keeps only ~4 weeks); never fatal.
try:
    iphone_import.main()
except Exception as e:  # noqa: BLE001
    print(f"iphone: import failed ({e.__class__.__name__}: {e})")

tmp = DB.with_suffix(".tmp.duckdb")
if tmp.exists():
    tmp.unlink()
con = duckdb.connect(str(tmp))

# 1) RescueTime API (5-minute buckets). Dates are the user's local time when logged.
import json
api_files = sorted(glob.glob(str(DATA / "rescuetime/raw/api/*/*.json")))
con.execute("""CREATE TABLE rt_api(ts TIMESTAMP, seconds INTEGER, activity VARCHAR, document VARCHAR,
               subcategory VARCHAR, productivity INTEGER, source VARCHAR)""")
for f in api_files:
    d = json.loads(Path(f).read_text())
    rows = d.get("rows") or []
    if not rows:
        continue
    src = d["_meta"]["source"]
    cols = list(zip(*[(r[0], r[1], r[3], r[4], r[5], r[6]) for r in rows]))
    con.execute("""INSERT INTO rt_api SELECT CAST(unnest($1) AS TIMESTAMP), unnest($2), unnest($3), unnest($4),
                   unnest($5), unnest($6), $7""", [list(c) for c in cols] + [src])

# 2) Web archives (hourly, have top category + subcategory). Used for the subcategory->category map.
web = sorted(glob.glob(str(DATA / "rescuetime/raw/web/*.csv.gz")))
con.execute("""
CREATE TABLE rt_archive AS
SELECT DISTINCT ON (filename_ts, activity, document, category, subcategory) * EXCLUDE (filename_ts) FROM (
  SELECT strptime(column0, '%Y-%m-%d %H:%M:%S %z') AS ts_utc, column0 AS ts_raw,
         column1 AS activity, column2 AS document, column3 AS category, column4 AS subcategory,
         CAST(column5 AS INTEGER) AS seconds, column0 AS filename_ts
  FROM read_csv(?, header=false, all_varchar=true, filename=false))
""", [web]) if web else con.execute("CREATE TABLE rt_archive(ts_utc TIMESTAMPTZ, ts_raw VARCHAR, activity VARCHAR, document VARCHAR, category VARCHAR, subcategory VARCHAR, seconds INTEGER)")

con.execute("""
CREATE TABLE subcat_map AS
-- The API names the "General" subcategory "General <Category>"; the archive just says "General".
SELECT subcategory, arg_max(category, n) AS category FROM (
  SELECT CASE WHEN subcategory = 'General' THEN 'General ' || category ELSE subcategory END AS subcategory,
         category, count(*) n FROM rt_archive GROUP BY ALL) GROUP BY subcategory
""")

# 3) Latest categorisation per activity (case-insensitive), for local data.
con.execute("""
CREATE TABLE activity_map AS
-- One row per app/site as RescueTime categorised it (latest wins), with usage stats.
-- kind: 'website' when the name looks like a host (has a dot or a port, no spaces), else 'app' (heuristic).
WITH a AS (
  SELECT lower(activity) AS key,
         arg_max(activity, seconds) AS activity,
         arg_max(subcategory, ts) AS subcategory,
         arg_max(productivity, ts) AS productivity,
         round(sum(seconds) / 3600, 2) AS hours,
         count(DISTINCT CAST(ts AS DATE)) AS days,
         CAST(min(ts) AS DATE) AS first_seen, CAST(max(ts) AS DATE) AS last_seen
  FROM rt_api GROUP BY 1)
SELECT a.key, a.activity,
       CASE WHEN regexp_matches(a.key, '^[a-z0-9-]+(\\.[a-z0-9-]+)+(:[0-9]+)?$|^localhost(:[0-9]+)?$')
            THEN 'website' ELSE 'app' END AS kind,
       a.subcategory, coalesce(m.category, a.subcategory) AS category,
       a.productivity, a.hours, a.days, a.first_seen, a.last_seen
FROM a LEFT JOIN subcat_map m USING (subcategory)
""")
if OVERRIDES.exists():
    con.execute("""
    CREATE TABLE overrides AS SELECT lower(trim(activity)) pat, subcategory, category, CAST(productivity AS INTEGER) productivity
    FROM read_csv(?, header=true, all_varchar=true, comment='#') WHERE trim(activity) <> ''""", [str(OVERRIDES)])
else:
    con.execute("CREATE TABLE overrides(pat VARCHAR, subcategory VARCHAR, category VARCHAR, productivity INTEGER)")

# 4) Local tracker spans -> 5-minute buckets (split spans that cross bucket edges).
if TRACKER.exists():
    con.execute(f"ATTACH '{TRACKER}' AS trk (TYPE sqlite, READ_ONLY)")
    # One display name per device: aliases (devices.tsv, by device id or old name) merge a Mac's past names.
    con.execute("CREATE TABLE device_alias(k VARCHAR PRIMARY KEY, name VARCHAR)")
    con.executemany("INSERT INTO device_alias VALUES (?, ?)", list(read_aliases().items()))
    has_id = bool(con.execute("SELECT count(*) FROM duckdb_columns() WHERE database_name='trk' AND table_name='spans' AND column_name='device_id'").fetchone()[0])
    sid = "s.device_id" if has_id else "NULL::VARCHAR"
    con.execute(f"""
    CREATE TABLE local_spans AS
    SELECT s.* EXCLUDE (device{', device_id' if has_id else ''}),
           coalesce(ai.name, an.name, s.device) AS device, {sid} AS device_id, s.device AS device_raw
    FROM trk.spans s LEFT JOIN device_alias ai ON ai.k = {sid} LEFT JOIN device_alias an ON an.k = s.device
    """)
    con.execute("""
    CREATE TABLE local_browser_events AS SELECT * FROM trk.browser_events;
    CREATE TABLE local_system_events AS SELECT * FROM trk.system_events;
    DETACH trk;
    """)
    con.execute("""
    CREATE TABLE local_activity AS
    WITH s AS (
      SELECT *, to_timestamp(start_ts) AT TIME ZONE 'Europe/Madrid' AS st, to_timestamp(end_ts) AT TIME ZONE 'Europe/Madrid' AS en,
             coalesce(domain, lower(app_name)) AS activity,
             coalesce(tab_title, window_title, 'No Details') AS document
      FROM local_spans WHERE is_idle = 0),
    b AS (
      SELECT s.*, unnest(generate_series(time_bucket(INTERVAL 5 MINUTE, st), en, INTERVAL 5 MINUTE)) AS bucket FROM s)
    SELECT bucket AS ts,
           CAST(round(sum(epoch(least(en, bucket + INTERVAL 5 MINUTE)) - epoch(greatest(st, bucket)))) AS INTEGER) AS seconds,
           activity, document, 'computers' AS source, any_value(app_name) AS app_name, any_value(bundle_id) AS bundle_id,
           any_value(url) AS url, any_value(browser_profile) AS browser_profile, any_value(device) AS device
    FROM b WHERE bucket < en GROUP BY ALL HAVING seconds > 0
    """)
else:
    con.execute("CREATE TABLE local_activity(ts TIMESTAMP, seconds INTEGER, activity VARCHAR, document VARCHAR, source VARCHAR, app_name VARCHAR, bundle_id VARCHAR, url VARCHAR, browser_profile VARCHAR, device VARCHAR)")

# 5) iPhone: Biome app focus events -> sessions -> 5-minute buckets (source 'mobile', origin 'iphone').
#    kind: app (counted), lock (lock screen; its end = an unlock), system/watch/mac (ignored).
if (IPHONE / "app_events.parquet").exists():
    apps = f"read_csv('{IPHONE_APPS}', header=true, all_varchar=true)" if IPHONE_APPS.exists() else \
        "(SELECT NULL::VARCHAR bundle_id, NULL::VARCHAR name, NULL::VARCHAR category, NULL::VARCHAR productivity, NULL::VARCHAR kind WHERE false)"
    visits = f"(SELECT ts AT TIME ZONE 'Europe/Madrid' AS t, nullif(regexp_extract(lower(url), '^https?://(?:www\\.|m\\.)?([^/:?#]+)', 1), '') AS domain FROM '{IPHONE / 'safari_visits.parquet'}')" \
        if (IPHONE / "safari_visits.parquet").exists() else "(SELECT NULL::TIMESTAMP t, NULL::VARCHAR domain WHERE false)"
    # iCloud also syncs the events of other Macs and the Watch. Only an iPhone has a SpringBoard, so keep just those devices.
    con.execute(f"""
    CREATE TEMP TABLE iphone_events AS
    SELECT ts AT TIME ZONE 'Europe/Madrid' AS t, bundle_id AS b, starting AS s, reason FROM '{IPHONE / 'app_events.parquet'}'
    WHERE device IN (SELECT device FROM '{IPHONE / 'app_events.parquet'}' WHERE bundle_id LIKE 'com.apple.springboard.%')
    """)
    con.execute(f"""
    CREATE TABLE iphone_sessions AS
    WITH ev AS (SELECT DISTINCT t, b, s FROM iphone_events),
    k AS (SELECT DISTINCT ev.b, CASE WHEN ev.b = 'com.apple.SleepLockScreen' THEN 'lock'
                      WHEN a.kind IS NOT NULL THEN a.kind
                      WHEN ev.b LIKE '%watchkitapp%' OR ev.b LIKE 'com.apple.carousel%' THEN 'watch'
                      WHEN ev.b LIKE '/%' THEN 'mac' ELSE 'app' END AS kind,
                 coalesce(a.name, regexp_extract(ev.b, '([^.]+)$', 1)) AS app,
                 coalesce(nullif(a.category, ''), 'Uncategorized') AS category, coalesce(TRY_CAST(a.productivity AS INTEGER), 0) AS productivity
          FROM ev LEFT JOIN {apps} a ON a.bundle_id = ev.b),
    st AS (SELECT t, b, lead(t) OVER (ORDER BY t) AS nx FROM (SELECT DISTINCT ev.t, ev.b FROM ev JOIN k USING (b) WHERE ev.s AND k.kind IN ('app', 'lock'))),
    en AS (SELECT DISTINCT t, b FROM ev WHERE NOT s),
    se AS (SELECT st.t AS st, st.b, least(coalesce(en.t, st.t + INTERVAL 3 HOUR), coalesce(st.nx, st.t + INTERVAL 3 HOUR), st.t + INTERVAL 3 HOUR) AS en
           FROM st ASOF LEFT JOIN en ON st.b = en.b AND en.t > st.t),
    j AS (SELECT se.*, k.kind, k.app, k.category, k.productivity FROM se JOIN k USING (b) WHERE se.en > se.st),
    -- A new "open" unless the same app was in front less than 15 s before (one sec's pause screen in between is skipped).
    o AS (SELECT *, lag(b) OVER w AS pb, lag(en) OVER w AS pe FROM j WHERE kind = 'app' AND b <> 'wtf.riedel.one-sec' WINDOW w AS (ORDER BY st))
    SELECT j.st, j.en, round(epoch(j.en) - epoch(j.st), 1) AS seconds, j.b AS bundle_id, j.app, j.category, j.productivity, j.kind,
           coalesce(o.pb IS DISTINCT FROM o.b OR epoch(o.st) - epoch(o.pe) > 15, j.kind = 'app') AS opened
    FROM j LEFT JOIN o USING (st, b) ORDER BY j.st
    """)
    # Unlocks (estimate; Apple does not sync the real count): an app comes to the front after the screen went off
    # (lock button, auto-lock or lock screen seen) or, as those events can be missing, after 2 minutes without any app.
    con.execute("""
    CREATE TABLE iphone_unlocks AS
    WITH s AS (SELECT st, lag(en) OVER (ORDER BY st) AS pe FROM iphone_sessions WHERE kind = 'app'),
    off AS (SELECT DISTINCT t FROM iphone_events WHERE b = 'com.apple.SleepLockScreen'
            OR (NOT s AND regexp_matches(reason, 'backlight\\.transitionReason\\.(lockButton|idleTimer)')))
    SELECT s.st FROM s ASOF LEFT JOIN off ON off.t <= s.st
    WHERE s.pe IS NULL OR off.t >= s.pe - INTERVAL 1 SECOND OR s.st - s.pe > INTERVAL 2 MINUTE
    """)
    con.execute(f"""
    CREATE TABLE iphone_activity AS
    WITH b AS (SELECT s.*, unnest(generate_series(time_bucket(INTERVAL 5 MINUTE, st), en, INTERVAL 5 MINUTE)) AS bucket
               FROM iphone_sessions s WHERE kind = 'app'),
    c AS (SELECT bucket, st, app, category, productivity, bundle_id,
                 epoch(least(en, bucket + INTERVAL 5 MINUTE)) - epoch(greatest(st, bucket)) AS sec,
                 least(en, bucket + INTERVAL 5 MINUTE) AS bend FROM b WHERE bucket < en),
    w AS (SELECT c.*, CASE WHEN c.bundle_id = 'com.apple.mobilesafari' AND v.t >= c.st THEN v.domain END AS domain
          FROM c ASOF LEFT JOIN {visits} v ON v.t <= c.bend)
    SELECT bucket AS ts, CAST(round(sum(sec)) AS INTEGER) AS seconds, coalesce(domain, app) AS activity, 'iPhone' AS document,
           any_value(category) AS app_category, any_value(productivity) AS app_productivity, domain IS NOT NULL AS is_web
    FROM w GROUP BY bucket, coalesce(domain, app), domain IS NOT NULL HAVING sum(sec) >= 1
    """)
else:
    con.execute("CREATE TABLE iphone_sessions(st TIMESTAMP, en TIMESTAMP, seconds DOUBLE, bundle_id VARCHAR, app VARCHAR, category VARCHAR, productivity INTEGER, kind VARCHAR, opened BOOLEAN)")
    con.execute("CREATE TABLE iphone_unlocks(st TIMESTAMP)")
    con.execute("CREATE TABLE iphone_activity(ts TIMESTAMP, seconds INTEGER, activity VARCHAR, document VARCHAR, app_category VARCHAR, app_productivity INTEGER, is_web BOOLEAN)")

# 6) Unified table. RescueTime is the source of truth up to the first day of local data.
# Manual overrides (wildcards allowed) resolved per activity; the most specific (longest) pattern wins.
con.execute("""
CREATE TABLE ovr AS
WITH k AS (SELECT DISTINCT lower(activity) key FROM rt_api UNION SELECT lower(activity) FROM local_activity
           UNION SELECT lower(activity) FROM iphone_activity WHERE is_web)
SELECT k.key, arg_max(o.subcategory, length(o.pat)) subcategory, arg_max(o.category, length(o.pat)) category,
       arg_max(o.productivity, length(o.pat)) productivity
FROM k JOIN overrides o ON k.key GLOB o.pat GROUP BY k.key
""")
# The Day view categorises local spans with activity_map (activity_categories.parquet): give it the overrides too.
con.execute("""UPDATE activity_map SET subcategory = o.subcategory, category = o.category, productivity = o.productivity
               FROM ovr o WHERE activity_map.key = o.key""")
con.execute("""INSERT INTO activity_map (key, activity, kind, subcategory, category, productivity)
               SELECT o.key, o.key, CASE WHEN regexp_matches(o.key, '^[a-z0-9-]+(\\.[a-z0-9-]+)+(:[0-9]+)?$') THEN 'website' ELSE 'app' END,
                      o.subcategory, o.category, o.productivity
               FROM ovr o ANTI JOIN activity_map a ON a.key = o.key""")
con.execute("""
CREATE TABLE activity AS
-- Per day, like the Day view's "auto" source: the local tracker wins on days where it has at least 30 min
-- (RescueTime may keep trickling a few minutes after the switch); otherwise RescueTime is used.
WITH local_days AS (SELECT CAST(ts AS DATE) AS d FROM local_activity GROUP BY 1 HAVING sum(seconds) >= 1800),
rt AS (
  SELECT a.ts, a.seconds, a.activity, a.document, coalesce(o.subcategory, a.subcategory) AS subcategory,
         coalesce(o.category, m.category, a.subcategory) AS category, coalesce(o.productivity, a.productivity) AS productivity,
         a.source, 'rescuetime' AS origin
  FROM rt_api a LEFT JOIN ovr o ON o.key = lower(a.activity)
  LEFT JOIN subcat_map m ON m.subcategory = a.subcategory
  WHERE CAST(a.ts AS DATE) NOT IN (SELECT d FROM local_days)),
loc AS (
  SELECT l.ts, l.seconds, l.activity, l.document,
         coalesce(o.subcategory, am.subcategory, 'Uncategorized') AS subcategory,
         coalesce(o.category, m.category, am.subcategory, 'Uncategorized') AS category,
         coalesce(o.productivity, am.productivity, 0) AS productivity, l.source, 'local' AS origin
  FROM local_activity l
  LEFT JOIN ovr o ON o.key = lower(l.activity)
  LEFT JOIN activity_map am ON am.key = lower(l.activity)
  LEFT JOIN subcat_map m ON m.subcategory = coalesce(o.subcategory, am.subcategory)
  WHERE CAST(l.ts AS DATE) IN (SELECT d FROM local_days)),
ph AS (
  -- Websites visited in Safari use the same categories as on the Mac; apps use config/iphone_apps.csv.
  SELECT p.ts, p.seconds, p.activity, p.document,
         CASE WHEN p.is_web THEN coalesce(o.subcategory, am.subcategory, p.app_category) ELSE p.app_category END AS subcategory,
         CASE WHEN p.is_web THEN coalesce(o.category, m.category, am.subcategory, p.app_category) ELSE p.app_category END AS category,
         CASE WHEN p.is_web THEN coalesce(o.productivity, am.productivity, p.app_productivity) ELSE p.app_productivity END AS productivity,
         'mobile' AS source, 'iphone' AS origin
  FROM iphone_activity p
  LEFT JOIN ovr o ON p.is_web AND o.key = lower(p.activity)
  LEFT JOIN activity_map am ON p.is_web AND am.key = lower(p.activity)
  LEFT JOIN subcat_map m ON m.subcategory = coalesce(o.subcategory, am.subcategory))
SELECT * FROM rt UNION ALL SELECT * FROM loc UNION ALL SELECT * FROM ph
""")
con.execute("CREATE INDEX activity_ts ON activity(ts)")
# Portable copy for the dashboard (and any other tool): Parquet, sorted by time.
# Everything as Parquet in data/parquet/ (read by the dashboard, synced to R2 by scripts/sync_r2.py):
#   activity/year=YYYY/*.parquet   unified table, one folder per year
#   rescuetime_api / rescuetime_archive / subcategories / activity_categories / local_* .parquet
PQ = DATA / "parquet"
PQ_TMP = DATA / "parquet.tmp"
shutil.rmtree(PQ_TMP, ignore_errors=True)
PQ_TMP.mkdir(parents=True)
opts = "FORMAT parquet, COMPRESSION zstd"
con.execute(f"COPY (SELECT *, year(ts) AS year FROM activity ORDER BY ts) TO '{PQ_TMP / 'activity'}' ({opts}, PARTITION_BY (year))")
for name, sql in [("rescuetime_api", "SELECT * FROM rt_api ORDER BY ts"),
                  ("rescuetime_archive", "SELECT * FROM rt_archive ORDER BY ts_utc"),
                  ("subcategories", "SELECT * FROM subcat_map ORDER BY 1"),
                  ("activity_categories", "SELECT * FROM activity_map ORDER BY hours DESC"),
                  ("iphone_sessions", "SELECT * FROM iphone_sessions ORDER BY st")] + (
                 [(t, f"SELECT * FROM {t}") for t in ("local_spans", "local_browser_events", "local_system_events")]
                 if TRACKER.exists() else []):
    con.execute(f"COPY ({sql}) TO '{PQ_TMP / (name + '.parquet')}' ({opts})")
# Daily totals per device type (read by the Quantified Self iPhone app through the Worker with an API token).
# Only totals: no apps, titles, URLs or device names. ts is already local time (Europe/Madrid).
con.execute("""
CREATE TABLE daily AS
SELECT CAST(ts AS DATE) AS date, CASE WHEN source = 'mobile' THEN 'mobile' ELSE 'computer' END AS device,
       CAST(sum(seconds) AS BIGINT) AS total_s,
       CAST(coalesce(sum(seconds) FILTER (WHERE productivity > 0), 0) AS BIGINT) AS productive_s,
       CAST(coalesce(sum(seconds) FILTER (WHERE coalesce(productivity, 0) = 0), 0) AS BIGINT) AS neutral_s,
       CAST(coalesce(sum(seconds) FILTER (WHERE productivity < 0), 0) AS BIGINT) AS distracting_s
FROM activity GROUP BY ALL HAVING sum(seconds) > 0 ORDER BY date, device
""")
# device 'any': time in front of at least one screen (Mac and iPhone at once count once). Exact on days with
# local tracker data (union of real intervals); on RescueTime days, per 5-minute bucket min(300 s, Mac + phone).
# Productive / neutral / distracting are the device sums scaled down by the same factor.
con.execute("""
CREATE TABLE screen_union_5m AS
WITH local_days AS (SELECT DISTINCT CAST(ts AS DATE) AS d FROM activity WHERE origin = 'local'),
iv AS (
  SELECT to_timestamp(start_ts) AT TIME ZONE 'Europe/Madrid' AS st, to_timestamp(end_ts) AT TIME ZONE 'Europe/Madrid' AS en
  FROM (SELECT * FROM local_spans WHERE is_idle = 0)
  UNION ALL SELECT st, en FROM iphone_sessions WHERE kind = 'app'),
cl AS (  -- clip intervals to 5-minute buckets
  SELECT bucket, greatest(st, bucket) AS st, least(en, bucket + INTERVAL 5 MINUTE) AS en
  FROM (SELECT *, unnest(generate_series(time_bucket(INTERVAL 5 MINUTE, st), en, INTERVAL 5 MINUTE)) AS bucket FROM iv)
  WHERE bucket < en),
isl AS (SELECT *, max(en) OVER (PARTITION BY bucket ORDER BY st, en ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS prev_en FROM cl),
grp AS (SELECT *, sum(CASE WHEN prev_en IS NULL OR st > prev_en THEN 1 ELSE 0 END) OVER (PARTITION BY bucket ORDER BY st, en) AS g FROM isl),
exact AS (SELECT bucket, sum(s) AS secs FROM (SELECT bucket, g, epoch(max(en)) - epoch(min(st)) AS s FROM grp GROUP BY bucket, g) GROUP BY bucket),
approx AS (SELECT ts AS bucket, least(300, sum(seconds)) AS secs FROM activity GROUP BY ts)
SELECT a.bucket, CASE WHEN CAST(a.bucket AS DATE) IN (SELECT d FROM local_days) THEN least(coalesce(e.secs, 0), a.secs) ELSE a.secs END AS secs
FROM approx a LEFT JOIN exact e USING (bucket);
CREATE TABLE screen_union AS
SELECT CAST(bucket AS DATE) AS date, CAST(round(sum(secs)) AS BIGINT) AS union_s FROM screen_union_5m GROUP BY 1
""")
con.execute("""
INSERT INTO daily
SELECT d.date, 'any', u.union_s,
       CAST(round(sum(productive_s) * u.union_s / sum(total_s)) AS BIGINT),
       CAST(round(sum(neutral_s) * u.union_s / sum(total_s)) AS BIGINT),
       CAST(round(sum(distracting_s) * u.union_s / sum(total_s)) AS BIGINT)
FROM daily d JOIN screen_union u USING (date) GROUP BY d.date, u.union_s HAVING u.union_s > 0;
-- switches: changes of app (or website, on the Mac) between consecutive uses of at least 5 s, as in the menu bar app.
-- switch_base_s: the active seconds they are counted over, so "a switch every" = switch_base_s / switches.
-- NULL when unknown (RescueTime days). unlocks: iPhone only, estimated (see iphone_unlocks).
CREATE TABLE daily_switches AS
WITH u AS (
  SELECT 'computer' AS device, to_timestamp(start_ts) AT TIME ZONE 'Europe/Madrid' AS st, duration AS secs, lower(coalesce(domain, app_name)) AS k
  FROM local_spans WHERE is_idle = 0 AND duration >= 5
  UNION ALL
  SELECT 'mobile', st, seconds, bundle_id FROM iphone_sessions WHERE kind = 'app' AND seconds >= 5 AND bundle_id <> 'wtf.riedel.one-sec'),
l AS (SELECT *, CAST(st AS DATE) AS date, lag(k) OVER (PARTITION BY device, CAST(st AS DATE) ORDER BY st) AS pk FROM u)
SELECT date, device, count(*) FILTER (WHERE k <> pk) AS switches, CAST(round(sum(secs)) AS BIGINT) AS switch_base_s FROM l
WHERE device = 'mobile' OR date IN (SELECT DISTINCT CAST(ts AS DATE) FROM activity WHERE origin = 'local')
GROUP BY ALL;
CREATE TABLE daily_sorted AS
SELECT d.*, w.switches, w.switch_base_s, u.unlocks FROM daily d LEFT JOIN daily_switches w USING (date, device)
LEFT JOIN (SELECT CAST(st AS DATE) AS date, 'mobile' AS device, count(*) AS unlocks FROM iphone_unlocks GROUP BY 1) u USING (date, device)
ORDER BY date, device;
DROP TABLE daily; ALTER TABLE daily_sorted RENAME TO daily;
""")
(PQ_TMP / "daily").mkdir()
con.execute(f"COPY daily TO '{PQ_TMP / 'daily' / 'daily.parquet'}' ({opts})")
from datetime import datetime, timezone
DAILY = DATA / "daily"
DAILY.mkdir(exist_ok=True)
cols = ["date", "device", "total_s", "productive_s", "neutral_s", "distracting_s", "switches", "switch_base_s", "unlocks"]
days = [{k: v for k, v in zip(cols, (r[0].isoformat(), *r[1:])) if v is not None} for r in con.execute(f"SELECT {', '.join(cols)} FROM daily").fetchall()]
# When the screens were used, last 400 days (for "screen time before falling asleep"; still no apps or titles).
# {date: {device: 288 characters}}, one per 5-minute slot of the local day; index in SLOTS x 5 = seconds used (0-300).
SLOTS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"
intraday: dict = {}
for d, dev, slot, secs in con.execute("""
    WITH b AS (SELECT ts, CASE WHEN source = 'mobile' THEN 'mobile' ELSE 'computer' END AS device, least(300, sum(seconds)) AS secs
               FROM activity GROUP BY ALL UNION ALL SELECT bucket, 'any', secs FROM screen_union_5m)
    SELECT CAST(ts AS DATE), device, (hour(ts) * 60 + minute(ts)) // 5, least(300, sum(secs)) FROM b
    WHERE CAST(ts AS DATE) >= (SELECT max(CAST(ts AS DATE)) FROM activity) - 400 GROUP BY ALL ORDER BY 1, 2""").fetchall():
    intraday.setdefault(d.isoformat(), {}).setdefault(dev, ["0"] * 288)[slot] = SLOTS[round(float(secs) / 5)]
intraday = {d: {k: "".join(v) for k, v in m.items()} for d, m in intraday.items()}
(DAILY / "daily.json.tmp").write_text(json.dumps(
    {"generated": datetime.now(timezone.utc).isoformat(timespec="seconds"), "timezone": "Europe/Madrid", "days": days, "intraday": intraday},
    separators=(",", ":")))
os.replace(DAILY / "daily.json.tmp", DAILY / "daily.json")
old = DATA / "parquet.old"
shutil.rmtree(old, ignore_errors=True)
if PQ.exists():
    os.replace(PQ, old)
os.replace(PQ_TMP, PQ)
shutil.rmtree(old, ignore_errors=True)
(DATA / "activity.parquet").unlink(missing_ok=True)
# Human-friendly copy of the app/site -> category mapping (things used at least 6 minutes).
con.execute(f"COPY (SELECT * FROM activity_map WHERE hours >= 0.1 ORDER BY hours DESC) TO '{DATA / 'activity_categories.csv'}' (HEADER)")

for t, q in [("rt_api rows", "SELECT count(*) FROM rt_api"), ("archive rows", "SELECT count(*) FROM rt_archive"),
             ("local spans", "SELECT count(*) FROM local_activity"),
             ("iphone sess.", "SELECT count(*) FROM iphone_sessions"), ("activity rows", "SELECT count(*) FROM activity"),
             ("range", "SELECT min(ts)::VARCHAR || ' -> ' || max(ts)::VARCHAR FROM activity")]:
    print(f"{t:14s} {con.execute(q).fetchone()[0]}")
con.close()
os.replace(tmp, DB)
print(f"wrote {DB}")
