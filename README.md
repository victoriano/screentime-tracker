# screentime-tracker

A local, private replacement for RescueTime on macOS.

- **Export** your full RescueTime history (every 5-minute event since you joined) before you cancel.
- **Keep logging** the same data (and more) with a tiny Mac agent plus a Chrome extension.
- **Explore** it all in a local dashboard, with Parquet files you can query with DuckDB.

Nothing leaves your Mac unless you turn on the optional Cloudflare R2 backup.

> Not affiliated with RescueTime. You need your own RescueTime API key to export your history.

## What gets recorded

| Field | RescueTime | screentime-tracker |
|---|---|---|
| App or website (domain) | ✓ | ✓ |
| Window or page title | ✓ | ✓ |
| Full URL | — | ✓ |
| Chrome profile (signed-in email) | — | ✓ |
| Tab playing audio | — | ✓ |
| Bundle id, tab and window ids | — | ✓ |
| Second-level timing (not 5-min buckets) | — | ✓ |
| Idle, sleep, lock and wake events | — | ✓ |

Local data uses your RescueTime categories and productivity scores, so old and new data share one timeline.

## Parts

| Folder | What |
|---|---|
| `scripts/rescuetime_export.py` | Downloads every RescueTime event via the Analytic Data API (5-min buckets: activity, window/page title, subcategory, productivity), one JSON per month in `data/rescuetime/raw/api/<source>/YYYY-MM.json`. Resumable. |
| `data/rescuetime/raw/web/` | Optional: drop here the files from rescuetime.com › Settings › Data & Privacy (hourly CSV archive with top category, devices, preferences…). |
| `agent/` | `stt-agent` (Swift): every second records frontmost app, bundle id, window title (Accessibility), idle (>3 min without input, unless audio plays), sleep/lock/wake. Writes to `~/Library/Application Support/screentime-tracker/tracker.db` (SQLite). Listens on `127.0.0.1:47621` for the extension. |
| `extension/` | Chrome MV3 extension: active tab URL, domain, title, audible, Chrome profile. Load it unpacked in every Chrome profile. |
| `scripts/build_db.py` | Builds `data/screentime.duckdb` and Parquet files in `data/parquet/` (`activity/year=YYYY/`, raw RescueTime, local tables). One `activity` table (ts, seconds, activity, document, subcategory, category, productivity, source, origin) mixing RescueTime history and local data. Manual categories: `config/categories.csv` (`activity,subcategory,category,productivity`). |
| `scripts/sync_r2.py` | Optional: uploads `data/parquet/` and the raw RescueTime files to a private Cloudflare R2 bucket. |
| `dashboard/` | Next.js + DaisyUI + Recharts dashboard at http://localhost:3917: daily hours by productivity, categories, hour×weekday heatmap, top apps/sites, year over year, productivity pulse, search in titles. |

## Requirements

macOS 13+, Xcode command line tools (Swift), [uv](https://docs.astral.sh/uv/), Node 22 + pnpm (dashboard), Google Chrome.

## Setup

```bash
git clone https://github.com/victoriano/screentime-tracker && cd screentime-tracker
cp local.env.example local.env      # add your RescueTime API key (or a 1Password reference)

# 1. Export your RescueTime history
uv run scripts/rescuetime_export.py --start 2014-01   # use the month you joined
uv run scripts/build_db.py

# 2. Install the Mac agent (starts at login)
install/install.sh
# System Settings › Privacy & Security › Accessibility › enable ScreenTimeTracker, then:
launchctl kickstart -k gui/$(id -u)/local.screentime-tracker

# 3. Chrome, in each profile: chrome://extensions › Developer mode › Load unpacked › extension/

# 4. Optional: dashboard always on + nightly rebuild (and R2 upload) at 04:00
install/install-dashboard.sh
```

Without the Accessibility permission the agent still logs apps, but not window titles.

## Refresh

```bash
uv run scripts/rescuetime_export.py   # only missing months (+ current and previous)
uv run scripts/build_db.py
```

## Query with DuckDB

```sql
SELECT year(ts) AS year, round(sum(seconds)/3600) AS hours
FROM 'data/parquet/activity/*/*.parquet' GROUP BY 1 ORDER BY 1;
```

From R2, after `CREATE SECRET (TYPE r2, KEY_ID '…', SECRET '…', ACCOUNT_ID '…');`,
use `'r2://<bucket>/parquet/activity/*/*.parquet'`.

## Moving to a new Mac

Copy `data/`, `local.env` and `~/Library/Application Support/screentime-tracker/tracker.db`, then run the setup steps 2 to 4.

## Privacy

Everything you browse ends up in `tracker.db` and `data/`. Both are git-ignored and stay on your Mac. The extension only talks to `127.0.0.1`.

## License

MIT
