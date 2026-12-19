# /// script
# requires-python = ">=3.11"
# ///
"""Precompute the answers the hosted dashboard asks for by default, so it opens instantly.

Asks the local dashboard server (same SQL as the browser) for the default views and writes them to
data/snap/<key>.json plus data/snap/index.json; scripts/sync_r2.py uploads them to R2 (snap/).
The browser (dashboard/lib/cloud.ts) uses a snapshot when one matches its exact request and
falls back to DuckDB-WASM over Parquet otherwise. Keys: dashboard/lib/snap.ts (keep in sync).

Usage: uv run scripts/snapshots.py   (needs the local dashboard running, install/install-dashboard.sh)
"""
import json
import os
import re
import shutil
import sys
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "data" / "snap"
BASE = os.environ.get("STT_DASHBOARD_URL", "http://localhost:3917")
DEVS = ["all", "mac", "iphone"]


def canonical(kind: str, params: dict) -> str:
    return f"{kind}?" + "&".join(f"{k}={params[k]}" for k in sorted(params))


def snap_key(kind: str, params: dict) -> str:
    h = 0x811C9DC5
    for b in canonical(kind, params).encode():
        h = ((h ^ b) * 0x01000193) & 0xFFFFFFFF
    return f"{h:08x}"


def get(path: str, params: dict):
    with urllib.request.urlopen(f"{BASE}{path}?{urllib.parse.urlencode(params)}", timeout=120) as r:
        return json.load(r)


def watch_list() -> list[str]:
    """Apps the iPhone panel follows by default (WATCH in PhonePanels.tsx)."""
    src = (ROOT / "dashboard" / "components" / "PhonePanels.tsx").read_text()
    m = re.search(r"const WATCH = \[(.*?)\];", src)
    return re.findall(r'"([^"]+)"', m.group(1)) if m else []


def main():
    try:
        get("/api/q", {"name": "years", "dev": "all"})
    except Exception as e:  # noqa: BLE001
        print(f"snapshots: local dashboard not reachable at {BASE} ({e}); skipped")
        return
    today = date.today()
    y = today.year
    ago = lambda n: (datetime.now() - timedelta(days=n)).date().isoformat()  # noqa: E731
    years = sorted({int(r["year"]) for r in get("/api/q", {"name": "years", "dev": "all"})})
    # Summary presets, as Dashboard.tsx builds them.
    ranges = {str(yr): (f"{yr}-01-01", f"{yr + 1}-01-01") for yr in years}
    ranges |= {"30d": (ago(30), "2100-01-01"), "90d": (ago(90), "2100-01-01"), "all": ("2000-01-01", "2100-01-01")}

    jobs: list[tuple[str, str, dict]] = []  # (kind, api path, params)
    for dev in DEVS:
        for f, t in ranges.values():
            jobs.append(("stats", "/api/stats", {"from": f, "to": t, "q": "", "dev": dev}))
        jobs.append(("q", "/api/q", {"name": "years", "dev": dev}))
        jobs.append(("q", "/api/q", {"name": "categories", "dev": dev}))
        # Typical day by quarter hour (projections of the period in progress, lib/projection.ts).
        jobs.append(("q", "/api/q", {"name": "profile", "from": ago(90), "to": "2100-01-01", "dev": dev}))
        for f, t in [(f"{y}-01-01", f"{y + 1}-01-01"), ("2000-01-01", "2100-01-01")]:
            jobs.append(("q", "/api/q", {"name": "calendar", "from": f, "to": t, "cats": "", "dev": dev}))
        for g in ["month", "quarter", "year"]:
            jobs.append(("q", "/api/q", {"name": "trends", "g": g, "from": "2000-01-01", "to": "2100-01-01", "dev": dev}))
    for d in [today, today - timedelta(days=1)]:
        jobs.append(("day", "/api/day", {"date": d.isoformat(), "source": "auto"}))
        jobs.append(("q", "/api/q", {"name": "phone_day", "date": d.isoformat()}))

    watch = watch_list()
    phone = []
    for key in [str(y), "30d", "90d", "all"]:
        f, t = ranges[key]
        p = {"from": f, "to": t}
        apps = get("/api/q", {"name": "phone_apps", **p})
        names = {a["app"] for a in apps}
        shown = [w for w in watch if w in names][:6]
        phone.append(("q", {"name": "phone_apps", **p}, apps))
        jobs.append(("q", "/api/q", {"name": "phone_daily", **p}))
        jobs.append(("q", "/api/q", {"name": "phone_hours", **p, "apps": "|".join(shown)}))
        if shown:
            jobs.append(("q", "/api/q", {"name": "phone_opens", **p, "apps": "|".join(shown)}))

    def run(job):
        kind, path, params = job
        return kind, params, get(path, params)

    with ThreadPoolExecutor(4) as ex:
        results = list(ex.map(run, jobs)) + phone

    tmp = OUT.with_name("snap.tmp")
    shutil.rmtree(tmp, ignore_errors=True)
    tmp.mkdir(parents=True)
    keys, size = [], 0
    for kind, params, data in results:
        k = snap_key(kind, params)
        body = json.dumps({"q": canonical(kind, params), "data": data}, separators=(",", ":"))
        (tmp / f"{k}.json").write_text(body)
        keys.append(k)
        size += len(body)
    generated = datetime.now(timezone.utc).isoformat(timespec="seconds")
    (tmp / "index.json").write_text(json.dumps({"generated": generated, "keys": sorted(set(keys))}))
    shutil.rmtree(OUT, ignore_errors=True)
    tmp.rename(OUT)
    print(f"snapshots: {len(keys)} written ({size / 1e6:.1f} MB) -> {OUT.relative_to(ROOT)}")


if __name__ == "__main__":
    sys.exit(main())
