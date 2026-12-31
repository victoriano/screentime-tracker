# screentime-tracker

<img src="assets/icon.png" alt="ScreenTimeTracker icon" width="96" align="right">

A local, private replacement for RescueTime on macOS.

- **Export** your full RescueTime history (every 5-minute event since you joined) before you cancel.
- **Keep logging** the same data (and more) with a tiny Mac agent plus a Chrome extension.
- **Explore** it all in a local dashboard, with Parquet files you can query with DuckDB.
- **See any day** as a timeline (apps, categories and AI-written time entries, like Rize), for today live or any day of your history.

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
| Visible text of AI chat apps (ChatGPT, Claude…), local only | — | ✓ |
| AI time entries (what you were doing, with a label) | — | ✓ |

Local data uses your RescueTime categories and productivity scores, so old and new data share one timeline.

## Parts

| Folder | What |
|---|---|
| `scripts/rescuetime_export.py` | Downloads every RescueTime event via the Analytic Data API (5-min buckets: activity, window/page title, subcategory, productivity), one JSON per month in `data/rescuetime/raw/api/<source>/YYYY-MM.json`. Resumable. |
| `data/rescuetime/raw/web/` | Optional: drop here the files from rescuetime.com › Settings › Data & Privacy (hourly CSV archive with top category, devices, preferences…). |
| `agent/` | `stt-agent` (Swift): every second records frontmost app, bundle id, window title (Accessibility), idle (>3 min without input, unless audio plays in the active tab or a microphone/camera is in use, up to 2 h; on going idle the 3 min since the last input are marked idle too), sleep/lock/wake. Calls are detected from the devices' on/off state only: nothing is recorded. Writes to `~/Library/Application Support/screentime-tracker/tracker.db` (SQLite). Listens on `127.0.0.1:47621` for the extension. For AI chat apps, whose window titles say nothing, it also saves the visible text of the window every 2 minutes (table `context_snapshots`, max 6,000 characters, password fields skipped). Edit the app list in `~/Library/Application Support/screentime-tracker/context-apps.txt` (one bundle id per line, `-` to turn it off). |
| `extension/` | Chrome MV3 extension: active tab URL, domain, title, audible, Chrome profile. Load it unpacked in every Chrome profile. |
| `scripts/build_db.py` | Builds `data/screentime.duckdb` and Parquet files in `data/parquet/` (`activity/year=YYYY/`, raw RescueTime, local tables), plus daily totals per device type (`daily/daily.parquet` and `data/daily/daily.json`: date, mobile/computer/any, total, productive, neutral and distracting seconds; `any` is time in front of at least one screen, Mac and iPhone at once counted once; `switches` and `switch_base_s`: app or website changes and the active seconds they are counted over; `unlocks`: estimated iPhone unlocks. `daily.json` also has `intraday`, the last 400 days as seconds of use per 5-minute slot, without apps or titles). Only devices with a SpringBoard count as iPhone: iCloud also syncs other Macs and the Watch. One `activity` table (ts, seconds, activity, document, subcategory, category, productivity, source, origin) mixing RescueTime history and local data. Manual categories: `config/categories.csv` (`activity,subcategory,category,productivity`). |
| `scripts/sync_r2.py` | Optional: uploads `data/parquet/` and the raw RescueTime files to a private Cloudflare R2 bucket. |
| `scripts/entries.py` | Optional: AI time entries. Cuts a day into tasks and asks an LLM (any OpenAI-compatible API, e.g. OpenRouter) for a title, a short description and a label from `config/labels.json` (edit names, colors and descriptions there). Writes `data/entries/YYYY-MM-DD.json`. Incremental: the hourly job only sends new activity. |
| `dashboard/` | Next.js + DaisyUI + Recharts dashboard at http://localhost:3917: daily hours by productivity, categories, hour×weekday heatmap, top apps/sites, year over year, productivity pulse, search in titles. `/day`: one day as a timeline with three columns (apps and sites, categories, AI entries), zoom 5 to 60 minutes. Today comes live from `tracker.db`; older days from the RescueTime history. |
| `assets/` | The project icon (`icon.png`). `uv run scripts/make_icons.py` turns it into the Mac app icon, the menu bar image, the extension icons and the dashboard favicon and logo. |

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

# 4. Optional: dashboard always on + nightly rebuild (and R2 upload) at 04:00,
#    plus hourly AI time entries if LLM_* is set in local.env
install/install-dashboard.sh

# AI entries for past days (costs LLM tokens, one call per day)
uv run scripts/entries.py --from 2026-12-01 --to 2026-12-17
```

Without Accessibility the agent still logs apps, but cannot read window titles.
For updates, run `install/install.sh` with the same `STT_LABEL_PREFIX`. The installer stages
the app, checks its signing requirement against the installed copy, then checks the new
process's Accessibility status. If the previous start had access and the update loses it,
the installer restores the previous version. The local ad-hoc requirement uses only the
bundle identifier and does not authenticate a publisher. Only install trusted builds.
If macOS resets consent, remove the stale ScreenTimeTracker entry in Accessibility,
restart the agent and grant the newly registered entry access.

## Check the setup

```bash
install/doctor.sh   # read-only: agent, Accessibility, extension per Chrome profile, jobs, data
```

It exits 1 when something is broken and prints the fix under each problem. The dashboard (top bar)
and the menu bar icon also warn when an open Chrome profile has sent no signal for 10 minutes
(`STT_EXTENSION_SILENT_MIN`). Profiles signed in with the same Google account share one signal.

## Menu bar

The menu bar icon shows today's active time next to it (or «Pausa»). Its menu shows whether it is
recording, today's total and when the last span was saved, today's productivity (pulse, productive /
neutral / distracting time, a colour bar, and the top 3 productive and distracting activities, with the
dashboard's categories via `/api/day`), a focus line (how often you switch app or site per active hour, compared with your earlier
tracker days, and today's longest focus block), and a submenu per activity with today's sessions and
windows or pages. App names come from tracker.db. The links open today's day view, links to the local dashboard and to
screentime.victoriano.me, and lets you pause for 15 min, 1 hour, until tomorrow, or stop until you
resume. The pause lives in `~/Library/Application Support/screentime-tracker/paused-until` (an epoch
second, or `0` for "until resumed"); while it exists stt-agent records nothing, including the
Chrome extension's events, and logs `user_pause` / `user_resume` in `system_events`.

## Devices

Each span carries the Mac's display name and a stable `device_id` (a hash of the hardware UUID,
so it survives renames and migrations). Names can be merged without rewriting `tracker.db`:

```bash
uv run scripts/devices.py                         # names and ids seen, aliases
uv run scripts/devices.py merge "New name" "Old name (2)"   # this Mac + old names -> one name
```

Aliases live in `~/Library/Application Support/screentime-tracker/devices.tsv`; the agent reads them
at start and `build_db.py` applies them to older rows (`local_spans.device_raw` keeps the original).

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

## Hosted dashboard on Cloudflare (free plan)

`install/deploy-cloud.sh` publishes the same dashboard as a Cloudflare Worker:

- The Worker serves a static build of the Next.js app (`STT_CLOUD=1`) and the R2 bucket under `/data/`. Both sit behind a login by email link: only the addresses you list get one, sent with Cloudflare Email Routing. The session never expires while you keep using it; change `SESSION_KEY` to log out every device.
- The browser runs the same SQL with DuckDB-WASM, reading the Parquet files from R2 with range requests. There is no server and no database to pay for.
- Data is as fresh as the last R2 upload. The rebuild job uploads every 15 minutes, and AI entries and `config/labels.json` go up with it.
- Raw RescueTime exports in the bucket are not reachable from the web. AI-app text snapshots never leave the Mac.
- Apps can read the daily totals without a session: `GET /data/daily/daily.json` with `Authorization: Bearer <token>`. The token opens only that file. Keep it in 1Password and set `STT_CLOUD_API_TOKEN_OP_REF`; the deploy stores only its SHA-256 in the Worker (`API_TOKEN_SHA256`).

Set `STT_CLOUD_DOMAIN`, `STT_CLOUD_EMAILS`, `STT_CLOUD_MAIL_FROM` and `STT_CLOUD_SESSION_KEY_OP_REF` in `local.env` (see `local.env.example`), then run `zsh install/deploy-cloud.sh`. Run it again after code changes; data changes need no redeploy.

## Moving to a new Mac

Copy `data/`, `local.env` and `~/Library/Application Support/screentime-tracker/tracker.db`, then run the setup steps 2 to 4 and `install/doctor.sh`. If the Mac now reports another name, merge it with `scripts/devices.py merge`.

## Privacy

Everything you browse ends up in `tracker.db` and `data/`. Both are git-ignored and stay on your Mac (plus your own private R2 bucket if you set it up). The extension only talks to `127.0.0.1`.
The AI-app text snapshots are never exported to Parquet or R2. If you turn on AI entries, a summary of each day (apps, titles, URLs without query strings and short excerpts of those snapshots) is sent to the LLM provider you configure.

## License

MIT
