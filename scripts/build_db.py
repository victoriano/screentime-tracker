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

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "data"
DB = DATA / "screentime.duckdb"
TRACKER = Path.home() / "Library/Application Support/screentime-tracker/tracker.db"
OVERRIDES = ROOT / "config" / "categories.csv"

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
SELECT lower(activity) AS key, arg_max(subcategory, ts) AS subcategory, arg_max(productivity, ts) AS productivity
FROM rt_api GROUP BY 1
""")
if OVERRIDES.exists():
    con.execute("""
    CREATE TABLE overrides AS SELECT lower(activity) key, subcategory, category, CAST(productivity AS INTEGER) productivity
    FROM read_csv(?, header=true, all_varchar=true)""", [str(OVERRIDES)])
else:
    con.execute("CREATE TABLE overrides(key VARCHAR, subcategory VARCHAR, category VARCHAR, productivity INTEGER)")

# 4) Local tracker spans -> 5-minute buckets (split spans that cross bucket edges).
if TRACKER.exists():
    con.execute(f"ATTACH '{TRACKER}' AS trk (TYPE sqlite, READ_ONLY)")
    con.execute("""
    CREATE TABLE local_spans AS SELECT * FROM trk.spans;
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

# 5) Unified table. RescueTime is the source of truth up to the first day of local data.
con.execute("""
CREATE TABLE activity AS
-- Switch to local data the day after RescueTime stops logging (both overlap while RescueTime still runs).
WITH cutoff AS (SELECT greatest(
         (SELECT coalesce(min(date_trunc('day', ts)), TIMESTAMP '2999-01-01') FROM local_activity),
         (SELECT date_trunc('day', max(ts)) + INTERVAL 1 DAY FROM rt_api)) AS d),
rt AS (
  SELECT a.ts, a.seconds, a.activity, a.document, a.subcategory,
         coalesce(m.category, a.subcategory) AS category, a.productivity, a.source, 'rescuetime' AS origin
  FROM rt_api a LEFT JOIN subcat_map m USING (subcategory), cutoff WHERE a.ts < cutoff.d),
loc AS (
  SELECT l.ts, l.seconds, l.activity, l.document,
         coalesce(o.subcategory, am.subcategory, 'Uncategorized') AS subcategory,
         coalesce(o.category, m.category, am.subcategory, 'Uncategorized') AS category,
         coalesce(o.productivity, am.productivity, 0) AS productivity, l.source, 'local' AS origin
  FROM local_activity l
  LEFT JOIN overrides o ON o.key = lower(l.activity)
  LEFT JOIN activity_map am ON am.key = lower(l.activity)
  LEFT JOIN subcat_map m ON m.subcategory = coalesce(o.subcategory, am.subcategory), cutoff WHERE l.ts >= cutoff.d)
SELECT * FROM rt UNION ALL SELECT * FROM loc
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
                  ("activity_categories", "SELECT * FROM activity_map ORDER BY 1")] + (
                 [(t, f"SELECT * FROM {t}") for t in ("local_spans", "local_browser_events", "local_system_events")]
                 if TRACKER.exists() else []):
    con.execute(f"COPY ({sql}) TO '{PQ_TMP / (name + '.parquet')}' ({opts})")
old = DATA / "parquet.old"
shutil.rmtree(old, ignore_errors=True)
if PQ.exists():
    os.replace(PQ, old)
os.replace(PQ_TMP, PQ)
shutil.rmtree(old, ignore_errors=True)
(DATA / "activity.parquet").unlink(missing_ok=True)

for t, q in [("rt_api rows", "SELECT count(*) FROM rt_api"), ("archive rows", "SELECT count(*) FROM rt_archive"),
             ("local spans", "SELECT count(*) FROM local_activity"), ("activity rows", "SELECT count(*) FROM activity"),
             ("range", "SELECT min(ts)::VARCHAR || ' -> ' || max(ts)::VARCHAR FROM activity")]:
    print(f"{t:14s} {con.execute(q).fetchone()[0]}")
con.close()
os.replace(tmp, DB)
print(f"wrote {DB}")
