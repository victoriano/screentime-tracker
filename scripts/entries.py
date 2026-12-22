# /// script
# requires-python = ">=3.11"
# dependencies = ["duckdb>=1.1"]
# ///
"""Turn a day of activity into Rize-like time entries with an LLM.

For each day it builds a 5-minute timeline (top apps / sites, window and tab titles, URLs and, if the
agent captured them, short excerpts of the visible text of AI chat apps), sends it to any
OpenAI-compatible chat API and writes data/entries/YYYY-MM-DD.json:

  {"date", "source", "model", "updated", "complete", "entries": [{start, end, title, description, label}]}

Labels and their descriptions live in config/labels.json (edit them to change how time is classified).

Runs incrementally: entries that ended before the start of the previous-to-last one are frozen and only
newer slots are sent again, so the hourly job stays cheap. With no arguments it finishes yesterday (if
not complete) and updates today.

  uv run scripts/entries.py                      # hourly job
  uv run scripts/entries.py --date 2026-12-17    # one day (re-done from scratch with --force)
  uv run scripts/entries.py --from 2026-12-01 --to 2026-12-17
  uv run scripts/entries.py --date 2026-12-17 --dry-run   # print the prompt, call nothing

Config (env or local.env): LLM_BASE_URL (default OpenRouter), LLM_API_KEY or LLM_OP_REF (1Password
reference), LLM_MODEL, ENTRY_LANGUAGE, ENTRY_MIN_MINUTES.
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import re
import sqlite3
import subprocess
import sys
import time
import urllib.request
from collections import defaultdict
from pathlib import Path
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parent.parent
PARQUET = ROOT / "data" / "parquet"
OUT = ROOT / "data" / "entries"
TRACKER_DB = Path(os.environ.get("SCREENTIME_TRACKER_DB",
                                 Path.home() / "Library/Application Support/screentime-tracker/tracker.db"))
SLOT = 5  # minutes


def load_local_env():
    f = ROOT / "local.env"
    if f.exists():
        for line in f.read_text().splitlines():
            line = line.strip()
            if line and not line.startswith("#") and "=" in line:
                k, v = line.split("=", 1)
                os.environ.setdefault(k.strip(), v.strip().strip('"').strip("'"))


KEYCHAIN_SERVICE = "screentime-tracker-llm"


def llm_key() -> str:
    """LLM_API_KEY, else the copy cached in the login Keychain, else 1Password (LLM_OP_REF).

    The key read from 1Password is cached in the Keychain because calling `op` from the hourly launchd
    job makes macOS ask "would like to access data from other apps" (1Password's group container), and
    for a plain launcher it does not remember the answer. To pick up a rotated key:
    security delete-generic-password -s screentime-tracker-llm
    """
    if os.environ.get("LLM_API_KEY"):
        return os.environ["LLM_API_KEY"]
    ref = os.environ.get("LLM_OP_REF")
    if not ref:
        sys.exit("Set LLM_API_KEY or LLM_OP_REF (see local.env.example)")
    r = subprocess.run(["security", "find-generic-password", "-s", KEYCHAIN_SERVICE, "-w"],
                       capture_output=True, text=True)
    if r.returncode == 0 and r.stdout.strip():
        return r.stdout.strip()
    key = subprocess.run(["op", "read", ref], check=True, capture_output=True, text=True).stdout.strip()
    subprocess.run(["security", "add-generic-password", "-U", "-a", os.environ.get("USER", "stt"),
                    "-s", KEYCHAIN_SERVICE, "-w", key], capture_output=True)
    return key


# ---------------------------------------------------------------- timeline

def local_rows(day: dt.date):
    """(start_minute, seconds, activity, document, url) from tracker.db, idle time excluded."""
    if not TRACKER_DB.exists():
        return []
    start = dt.datetime.combine(day, dt.time()).timestamp()
    end = dt.datetime.combine(day + dt.timedelta(days=1), dt.time()).timestamp()
    con = sqlite3.connect(f"file:{TRACKER_DB}?mode=ro", uri=True)
    rows = con.execute(
        """SELECT start_ts, end_ts, lower(coalesce(nullif(domain,''), app_name, 'unknown')),
                  coalesce(nullif(tab_title,''), nullif(window_title,''), ''), coalesce(url,'')
           FROM spans WHERE is_idle = 0 AND end_ts > ? AND start_ts < ? ORDER BY start_ts""",
        (start, end)).fetchall()
    con.close()
    out = []
    for s, e, act, doc, url in rows:
        s, e = max(s, start), min(e, end)
        if e > s:
            out.append(((s - start) / 60, e - s, re.sub(r"^www\.", "", act), doc, url))
    return out


def snapshots(day: dt.date):
    """(minute, app, excerpt) of captured AI-app text; only ever read locally."""
    if not TRACKER_DB.exists():
        return []
    start = dt.datetime.combine(day, dt.time()).timestamp()
    con = sqlite3.connect(f"file:{TRACKER_DB}?mode=ro", uri=True)
    try:
        rows = con.execute("SELECT ts, app_name, text FROM context_snapshots WHERE ts >= ? AND ts < ? ORDER BY ts",
                           (start, start + 86400)).fetchall()
    except sqlite3.OperationalError:
        rows = []
    con.close()
    return [((ts - start) / 60, app, text) for ts, app, text in rows]


def rescuetime_rows(day: dt.date):
    import duckdb
    d = PARQUET / "activity" / f"year={day.year}"
    if not d.exists():
        return []
    rows = duckdb.sql(
        f"""SELECT hour(ts) * 60 + minute(ts), seconds, lower(activity), coalesce(document, ''), ''
            FROM read_parquet('{d}/*.parquet', hive_partitioning = false)
            WHERE origin = 'rescuetime' AND source = 'computers'
              AND ts >= DATE '{day}' AND ts < DATE '{day}' + INTERVAL 1 DAY ORDER BY ts""").fetchall()
    return [(m, s, a, "" if doc == "No Details" else doc, u) for m, s, a, doc, u in rows]


def categories(keys):
    import duckdb
    f = PARQUET / "activity_categories.parquet"
    if not keys or not f.exists():
        return {}
    con = duckdb.connect()
    con.execute("CREATE TEMP TABLE k(key VARCHAR)")
    con.executemany("INSERT INTO k VALUES (?)", [[k] for k in keys])
    return dict(con.execute(f"SELECT key, category FROM read_parquet('{f}') JOIN k USING (key)").fetchall())


def timeline(day: dt.date):
    local = local_rows(day)
    if sum(r[1] for r in local) >= 1800:
        rows, source = local, "local"
    else:
        rows, source = rescuetime_rows(day), "rescuetime"
    cats = categories({r[2] for r in rows})
    slots: dict[int, dict] = defaultdict(lambda: defaultdict(lambda: {"secs": 0.0, "docs": defaultdict(float)}))
    for m, secs, act, doc, url in rows:
        t, left = m, secs
        while left > 0.5:
            i = int(t // SLOT)
            take = min(left, ((i + 1) * SLOT - t) * 60)
            v = slots[i][act]
            v["secs"] += take
            label = doc
            if url:
                u = urlsplit(url)
                label = f"{doc} <{u.netloc}{u.path[:80]}>" if doc else f"<{u.netloc}{u.path[:80]}>"
            if label:
                v["docs"][label[:160]] += take
            t += take / 60
            left -= take
    snaps = defaultdict(list)
    last_text = {}
    for m, app, text in snapshots(day):
        prev = last_text.get(app, "")
        new = text[len(prev):] if text.startswith(prev[:200]) and len(text) > len(prev) else text
        last_text[app] = text
        snaps[int(m // SLOT)].append(f"{app} screen text: …{new[-500:]}".replace("\n", " / "))
    return source, slots, cats, snaps


def hhmm(i: int) -> str:
    m = i * SLOT
    return f"{m // 60:02d}:{m % 60:02d}"


def render(slots, cats, snaps, from_slot: int = 0) -> tuple[str, int]:
    lines, last = [], -1
    for i in sorted(slots):
        if i < from_slot:
            continue
        acts = sorted(slots[i].items(), key=lambda kv: -kv[1]["secs"])
        if sum(v["secs"] for _, v in acts) < 30:
            continue
        parts = []
        for act, v in acts[:3]:
            docs = sorted(v["docs"].items(), key=lambda kv: -kv[1])[:2]
            d = "; ".join(x for x, _ in docs)
            parts.append(f"{act} [{cats.get(act) or '?'}] {round(v['secs'] / 60, 1)}m" + (f" — {d}" if d else ""))
        lines.append(f"{hhmm(i)} | " + " | ".join(parts))
        for s in snaps.get(i, [])[:2]:
            lines.append(f"      {s}")
        last = i
    return "\n".join(lines), last


# ---------------------------------------------------------------- LLM

def prompt(day, text, labels, language, min_minutes, frozen):
    labs = "\n".join(f"- {l['name']}: {l['description']}" for l in labels)
    ctx = ""
    if frozen:
        ctx = "\nEntries already written earlier today (keep consistent, do not repeat them):\n" + "\n".join(
            f"{e['start']}-{e['end']} [{e['label']}] {e['title']}" for e in frozen[-4:]) + "\n"
    return f"""You turn a computer activity log into a time sheet, like Rize.io "time entries".

Date: {day} ({day.strftime('%A')}). Each line is a 5-minute slot: HH:MM | activity [category] minutes — window/tab titles <url>.
Some slots include text captured from the screen of AI chat apps; use it to understand the task, never quote private details.
{ctx}
Labels (pick exactly one per entry, by name):
{labs}

Rules:
- Group consecutive slots into entries that each describe ONE task or goal (what the person was doing, not which app).
- Entries are usually {min_minutes}-90 minutes. Merge short interruptions (a quick chat, a glance at a feed) into the surrounding task.
- Use start/end times on the 5-minute grid, start = first slot, end = last slot + 5 minutes. Entries must not overlap.
- Leave gaps of 15+ minutes without activity uncovered. Cover all the rest of the log.
- title: max 8 words, specific (project, document, person or topic when visible). description: 1-2 short sentences.
- Write title and description in {language}.

Activity log:
{text}

Answer with JSON only: {{"entries": [{{"start": "HH:MM", "end": "HH:MM", "title": "...", "description": "...", "label": "..."}}]}}"""


def call_llm(p: str) -> list[dict]:
    base = os.environ.get("LLM_BASE_URL", "https://openrouter.ai/api/v1").rstrip("/")
    body = {"model": os.environ.get("LLM_MODEL", "anthropic/claude-haiku-5.5"), "temperature": 0.2,
            "messages": [{"role": "user", "content": p}]}
    req = urllib.request.Request(f"{base}/chat/completions", data=json.dumps(body).encode(), headers={
        "Authorization": f"Bearer {llm_key()}", "Content-Type": "application/json",
        "X-Title": "screentime-tracker"})
    for attempt in range(3):
        try:
            with urllib.request.urlopen(req, timeout=180) as r:
                content = json.load(r)["choices"][0]["message"]["content"]
            m = re.search(r"\{.*\}", content, re.S)
            return json.loads(m.group(0))["entries"]
        except Exception as e:  # noqa: BLE001
            if attempt == 2:
                raise
            print(f"  retry after error: {e}", file=sys.stderr)
            time.sleep(5 * (attempt + 1))
    return []


def clean(entries, labels, from_min=0):
    names = {l["name"] for l in labels}
    ok = re.compile(r"^\d{2}:\d{2}$")
    out = []
    for e in entries:
        if not (ok.match(str(e.get("start", ""))) and ok.match(str(e.get("end", "")))):
            continue
        s = int(e["start"][:2]) * 60 + int(e["start"][3:])
        if s < from_min or e["end"] <= e["start"]:
            continue
        out.append({"start": e["start"], "end": e["end"], "title": str(e.get("title", "")).strip(),
                    "description": str(e.get("description", "")).strip(),
                    "label": e.get("label") if e.get("label") in names else None})
    out.sort(key=lambda e: e["start"])
    for a, b in zip(out, out[1:]):  # trim overlaps
        if b["start"] < a["end"]:
            a["end"] = b["start"]
    return [e for e in out if e["end"] > e["start"]]


# ---------------------------------------------------------------- main

def run_day(day: dt.date, force=False, dry=False):
    labels = json.loads((ROOT / "config" / "labels.json").read_text())
    language = os.environ.get("ENTRY_LANGUAGE", "English")
    min_minutes = int(os.environ.get("ENTRY_MIN_MINUTES", "15"))
    out = OUT / f"{day}.json"
    old = json.loads(out.read_text()) if out.exists() and not force else None
    if old and old.get("complete"):
        print(f"{day}: complete, skipped (use --force to redo)")
        return
    source, slots, cats, snaps = timeline(day)
    full, last_slot = render(slots, cats, snaps)
    if last_slot < 0 or len(full.splitlines()) < 2:
        print(f"{day}: no activity")
        return
    frozen, from_slot = [], 0
    if old and old.get("entries") and old.get("source") == source:
        if old.get("last_slot") == last_slot:
            print(f"{day}: no new activity since last run")
            return
        es = old["entries"]
        if len(es) >= 2:
            frozen = es[:-2]
            # keep everything that ended before the second-to-last entry starts
            cut = es[-2]["start"]
            from_slot = (int(cut[:2]) * 60 + int(cut[3:])) // SLOT
    text, _ = render(slots, cats, snaps, from_slot)
    p = prompt(day, text, labels, language, min_minutes, frozen)
    if dry:
        print(p)
        return
    new = clean(call_llm(p), labels, from_slot * SLOT)
    today = dt.date.today()
    data = {"date": str(day), "source": source, "model": os.environ.get("LLM_MODEL", "anthropic/claude-haiku-5.5"),
            "updated": dt.datetime.now().isoformat(timespec="seconds"), "last_slot": last_slot,
            "complete": day < today,
            "entries": frozen + new}
    OUT.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(data, ensure_ascii=False, indent=1))
    print(f"{day}: {len(frozen)} kept + {len(new)} new entries ({source}, {len(text.splitlines())} slots sent)")


def main():
    load_local_env()
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--date")
    ap.add_argument("--from", dest="start")
    ap.add_argument("--to", dest="end")
    ap.add_argument("--force", action="store_true", help="redo the day(s) from scratch")
    ap.add_argument("--dry-run", action="store_true", help="print the prompt, do not call the LLM")
    a = ap.parse_args()
    if a.date:
        days = [dt.date.fromisoformat(a.date)]
    elif a.start:
        s, e = dt.date.fromisoformat(a.start), dt.date.fromisoformat(a.end or str(dt.date.today()))
        days = [s + dt.timedelta(days=i) for i in range((e - s).days + 1)]
    else:
        today = dt.date.today()
        days = [today - dt.timedelta(days=1), today]
    for d in days:
        try:
            run_day(d, a.force, a.dry_run)
        except Exception as e:  # noqa: BLE001
            print(f"{d}: failed: {e}", file=sys.stderr)


if __name__ == "__main__":
    main()
