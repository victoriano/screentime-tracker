# /// script
# requires-python = ">=3.11"
# dependencies = ["httpx"]
# ///
"""Download the full RescueTime history through the Analytic Data API.

One raw JSON file per (source, month): 5-minute intervals with activity,
document/window title, category and productivity. Resumable: existing files
are skipped unless --force or the month is the current/previous one.

Usage: uv run scripts/rescuetime_export.py [--start 2014-08] [--end 2026-12]
API key: env RESCUETIME_API_KEY, or a 1Password reference in RESCUETIME_OP_REF
(e.g. op://Private/RescueTime/credential), both also read from ./local.env.
"""
import argparse
import datetime as dt
import json
import os
import subprocess
import sys
import time
from pathlib import Path

import httpx

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "data" / "rescuetime" / "raw" / "api"
API = "https://www.rescuetime.com/anapi/data"
SOURCES = ["computers", "mobile", "offline"]


def load_local_env() -> None:
    """KEY=VALUE lines from ./local.env (git-ignored) fill missing env vars."""
    f = ROOT / "local.env"
    if f.exists():
        for line in f.read_text().splitlines():
            if "=" in line and not line.lstrip().startswith("#"):
                k, v = line.split("=", 1)
                os.environ.setdefault(k.strip(), v.strip().strip('"'))


def api_key() -> str:
    load_local_env()
    if k := os.environ.get("RESCUETIME_API_KEY"):
        return k
    if ref := os.environ.get("RESCUETIME_OP_REF"):
        return subprocess.check_output(["op", "read", ref], text=True).strip()
    sys.exit("Set RESCUETIME_API_KEY (or RESCUETIME_OP_REF) in the environment or in local.env")


def months(start: str, end: str):
    y, m = map(int, start.split("-"))
    ey, em = map(int, end.split("-"))
    while (y, m) <= (ey, em):
        yield y, m
        m += 1
        if m == 13:
            y, m = y + 1, 1


def month_bounds(y: int, m: int):
    first = dt.date(y, m, 1)
    nxt = dt.date(y + (m == 12), 1 if m == 12 else m + 1, 1)
    return first, nxt - dt.timedelta(days=1)


def fetch_range(client, key, source, first, last):
    """One API call. Returns dict, or None when the server timed out (range too heavy)."""
    params = dict(key=key, format="json", perspective="interval", resolution_time="minute",
                  restrict_kind="document", restrict_source_type=source,
                  restrict_begin=first.isoformat(), restrict_end=last.isoformat())
    wait = 30
    for attempt in range(10):
        try:
            r = client.get(API, params=params, timeout=90)
        except httpx.TimeoutException:
            return None
        except Exception as e:
            print(f"  error {e!r}, retry in {wait}s", flush=True)
            time.sleep(wait); wait = min(wait * 2, 600); continue
        if r.status_code in (502, 503, 504):
            return None
        try:
            data = r.json()
        except Exception:
            print(f"  non-json HTTP {r.status_code}, retry in {wait}s", flush=True)
            time.sleep(wait); wait = min(wait * 2, 600); continue
        if "rows" in data:
            return data
        msg = json.dumps(data)[:200]
        print(f"  api said {msg}; retry", flush=True)
        time.sleep(310 if "wait" in msg.lower() else wait)
        wait = min(wait * 2, 600)
    raise RuntimeError(f"giving up on {source} {first}..{last}")


def fetch(client, key, source, first, last):
    """Fetch [first,last]; on gateway timeouts split the range in halves (down to single days)."""
    data = fetch_range(client, key, source, first, last)
    if data is not None:
        return data
    if first == last:
        for attempt in range(5):  # single heavy day: keep retrying
            time.sleep(60)
            data = fetch_range(client, key, source, first, last)
            if data is not None:
                return data
        raise RuntimeError(f"day {first} keeps timing out")
    mid = first + (last - first) // 2
    print(f"  split {first}..{last}", flush=True)
    a = fetch(client, key, source, first, mid)
    time.sleep(2)
    b = fetch(client, key, source, mid + dt.timedelta(days=1), last)
    a["rows"] = a["rows"] + b["rows"]
    return a


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--start", default="2014-08")
    ap.add_argument("--end", default=dt.date.today().strftime("%Y-%m"))
    ap.add_argument("--force", action="store_true")
    ap.add_argument("--sleep", type=float, default=4.0)
    a = ap.parse_args()
    key = api_key()
    today = dt.date.today()
    recent = {today.strftime("%Y-%m"), (today.replace(day=1) - dt.timedelta(days=1)).strftime("%Y-%m")}
    OUT.mkdir(parents=True, exist_ok=True)
    with httpx.Client(headers={"User-Agent": "personal-export/1.0"}) as c:
        for y, m in months(a.start, a.end):
            ym = f"{y:04d}-{m:02d}"
            first, last = month_bounds(y, m)
            for src in SOURCES:
                f = OUT / src / f"{ym}.json"
                if f.exists() and not a.force and ym not in recent:
                    continue
                f.parent.mkdir(parents=True, exist_ok=True)
                data = fetch(c, key, src, first, last)
                data["_meta"] = {"source": src, "month": ym, "fetched_at": dt.datetime.now().isoformat()}
                tmp = f.with_suffix(".tmp"); tmp.write_text(json.dumps(data)); tmp.replace(f)
                secs = sum(r[1] for r in data["rows"])
                print(f"{ym} {src:9s} rows={len(data['rows']):6d} hours={secs/3600:7.1f}", flush=True)
                time.sleep(a.sleep)
    print("DONE", flush=True)


if __name__ == "__main__":
    sys.exit(main())
