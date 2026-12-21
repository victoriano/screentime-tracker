# /// script
# requires-python = ">=3.11"
# dependencies = ["duckdb>=1.1"]
# ///
"""Archive what the iPhone did, as synced to this Mac by iCloud (Screen Time "Share Across Devices").

Sources (no app on the phone needed):
  1. App focus events: ~/Library/Biome/streams/restricted/App.InFocus/remote/<device>/<segment files>
     SEGB v2 files (Apple's Biome store). Each record is a protobuf with:
       3 = 1 when the app comes to the foreground, 0 when it leaves
       4 = timestamp (seconds since 2001-01-01 UTC)   6 = bundle id   1/14 = transition reason
     Apple keeps about 4 weeks, so every run appends new events to data/iphone/app_events.parquet.
  2. Safari history synced from other devices: ~/Library/Safari/History.db, visits with origin = 1
     -> data/iphone/safari_visits.parquet (needs Full Disk Access for the process; skipped otherwise).

Only remote devices are read; this Mac's own data comes from the local tracker.
Needs Full Disk Access for "ScreenTimeTracker Rebuild" (System Settings > Privacy & Security). Without it macOS
asks "would like to access data from other apps" on every run; set STT_IPHONE=0 in local.env to turn it off.
Usage: uv run scripts/iphone_import.py      (build_db.py also calls it)
"""
import glob
import os
import shutil
import sqlite3
import struct
import tempfile
from datetime import datetime, timedelta, timezone
from pathlib import Path

import duckdb

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "data" / "iphone"
BIOME = Path.home() / "Library/Biome/streams/restricted/App.InFocus/remote"
SAFARI = Path.home() / "Library/Safari/History.db"
EPOCH = datetime(2001, 1, 1, tzinfo=timezone.utc)


def _varint(b: bytes, i: int):
    r = s = 0
    while True:
        c = b[i]
        i += 1
        r |= (c & 0x7F) << s
        s += 7
        if c < 0x80:
            return r, i


def _protobuf(b: bytes) -> dict:
    i, out = 0, {}
    while i < len(b):
        k, i = _varint(b, i)
        f, t = k >> 3, k & 7
        if t == 0:
            v, i = _varint(b, i)
        elif t == 1:
            v = struct.unpack("<d", b[i:i + 8])[0]
            i += 8
        elif t == 2:
            n, i = _varint(b, i)
            v = b[i:i + n]
            i += n
        elif t == 5:
            v = b[i:i + 4]
            i += 4
        else:
            raise ValueError(f"wire type {t}")
        out.setdefault(f, v)
    return out


def segb_records(path: str):
    """Yield (state, protobuf bytes) for each record of a SEGB v2 file.
    Layout: 32-byte header ('SEGB', u32 count, ...), records from 0x20 each with an 8-byte header and
    4-byte alignment, and a trailer at the end of the file with one 16-byte entry per record
    (u32 end offset relative to 0x20, u32 state, f64 time), last entry first. State 1 = live."""
    b = Path(path).read_bytes()
    if b[:4] != b"SEGB":
        return
    n = struct.unpack("<I", b[4:8])[0]
    start = 0x20
    for k in range(n):
        end, state, _ = struct.unpack("<IId", b[len(b) - 16 * (k + 1):len(b) - 16 * k])
        yield state, b[start + 8:0x20 + end]
        start = 0x20 + ((end + 3) & ~3)


def biome_events() -> list[tuple]:
    rows = []
    for dev in sorted(BIOME.glob("*")):
        for f in sorted(glob.glob(str(dev / "[0-9]*"))):
            try:
                recs = list(segb_records(f))
            except Exception:
                continue
            for state, rec in recs:
                if state != 1:
                    continue
                try:
                    m = _protobuf(rec)
                except Exception:
                    continue
                if 4 not in m or 6 not in m or not isinstance(m[6], bytes):
                    continue
                reason = m.get(14) or m.get(1) or b""
                rows.append((EPOCH + timedelta(seconds=m[4]), m[6].decode(errors="replace"), bool(m.get(3, 0)),
                             reason.decode(errors="replace")[:200], dev.name))
    return rows


def safari_visits() -> list[tuple]:
    if not SAFARI.exists():
        return []
    tmp = Path(tempfile.mkdtemp())
    try:
        for suffix in ("", "-wal", "-shm"):
            src = Path(str(SAFARI) + suffix)
            if src.exists():
                shutil.copy2(src, tmp / ("History.db" + suffix))
        con = sqlite3.connect(tmp / "History.db")
        q = """SELECT v.visit_time, i.url, i.domain_expansion, v.title FROM history_visits v
               JOIN history_items i ON i.id = v.history_item WHERE v.origin = 1"""
        return [(EPOCH + timedelta(seconds=t), url, dom, title) for t, url, dom, title in con.execute(q)]
    except (OSError, sqlite3.Error) as e:
        print(f"iphone: Safari history skipped ({e.__class__.__name__}: {e})")
        return []
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def merge(name: str, cols: str, rows: list[tuple], key: str) -> int:
    """Append rows to data/iphone/<name>.parquet, de-duplicated on `key`."""
    OUT.mkdir(parents=True, exist_ok=True)
    path = OUT / f"{name}.parquet"
    con = duckdb.connect()
    con.execute(f"CREATE TABLE new({cols})")
    if rows:
        con.executemany(f"INSERT INTO new VALUES ({', '.join('?' * len(rows[0]))})", rows)
    old = f"SELECT * FROM '{path}' UNION ALL " if path.exists() else ""
    tmp = path.with_suffix(".tmp.parquet")
    con.execute(f"""COPY (SELECT DISTINCT ON ({key}) * FROM ({old} SELECT * FROM new) ORDER BY ts)
                    TO '{tmp}' (FORMAT parquet, COMPRESSION zstd)""")
    n = con.execute(f"SELECT count(*) FROM '{tmp}'").fetchone()[0]
    os.replace(tmp, path)
    return n


def enabled() -> bool:
    """STT_IPHONE=0 (environment or local.env) skips the import, so macOS never asks for access."""
    v = os.environ.get("STT_IPHONE")
    env = ROOT / "local.env"
    if v is None and env.exists():
        for line in env.read_text().splitlines():
            if line.strip().startswith("STT_IPHONE="):
                v = line.split("=", 1)[1].split("#")[0].strip().strip("'\"")
    return v != "0"


def main():
    if not enabled():
        print("iphone: skipped (STT_IPHONE=0)")
        return
    ev = biome_events()
    n = merge("app_events", "ts TIMESTAMPTZ, bundle_id VARCHAR, starting BOOLEAN, reason VARCHAR, device VARCHAR",
              ev, "ts, bundle_id, starting")
    print(f"iphone: {len(ev)} app events read, {n} archived")
    sv = safari_visits()
    if sv:
        n = merge("safari_visits", "ts TIMESTAMPTZ, url VARCHAR, domain VARCHAR, title VARCHAR", sv, "ts, url")
        print(f"iphone: {len(sv)} Safari visits read, {n} archived")


if __name__ == "__main__":
    main()
