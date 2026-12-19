# /// script
# requires-python = ">=3.11"
# ///
"""Devices of the local tracker: stable ids and display names (aliases).

stt-agent tags every span with a stable device id (a short hash of the Mac's hardware UUID) and a
display name. A Mac's display name can change (renamed, migrated, "MacBook Air (2)"…), so
~/Library/Application Support/screentime-tracker/devices.tsv maps ids or old names to one name:

    <device id or old device name><TAB><display name>

stt-agent reads it at start and scripts/build_db.py applies it to older rows, so tracker.db itself
is never rewritten.

Usage:
  uv run scripts/devices.py                    # devices seen in tracker.db, this Mac's id, aliases
  uv run scripts/devices.py id                 # this Mac's device id
  uv run scripts/devices.py alias KEY NAME     # KEY = device id or old name; NAME = display name
  uv run scripts/devices.py merge NAME OLD...  # this Mac's id and the old names all become NAME
"""
import hashlib
import re
import sqlite3
import subprocess
import sys
from pathlib import Path

SUPPORT = Path.home() / "Library/Application Support/screentime-tracker"
TRACKER = SUPPORT / "tracker.db"
ALIASES = SUPPORT / "devices.tsv"
HEADER = "# <device id or old device name><TAB><display name>. Read by stt-agent and scripts/build_db.py.\n"


def this_device_id() -> str:
    """Same as stt-agent: first 12 hex chars of sha256('screentime-tracker:' + IOPlatformUUID)."""
    out = subprocess.run(["ioreg", "-rd1", "-c", "IOPlatformExpertDevice"], capture_output=True, text=True).stdout
    m = re.search(r'"IOPlatformUUID" = "([^"]+)"', out)
    if not m:
        return "unknown"
    return hashlib.sha256(f"screentime-tracker:{m.group(1)}".encode()).hexdigest()[:12]


def read_aliases(path: Path = ALIASES) -> dict[str, str]:
    out: dict[str, str] = {}
    if not path.exists():
        return out
    for line in path.read_text(encoding="utf-8").splitlines():
        if line.startswith("#") or "\t" not in line:
            continue
        key, name = (x.strip() for x in line.split("\t", 1))
        if key and name:
            out[key] = name
    return out


def write_aliases(aliases: dict[str, str], path: Path = ALIASES) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    tmp.write_text(HEADER + "".join(f"{k}\t{v}\n" for k, v in aliases.items()), encoding="utf-8")
    tmp.replace(path)


def show() -> None:
    aliases = read_aliases()
    print(f"This Mac: id {this_device_id()}")
    if TRACKER.exists():
        con = sqlite3.connect(f"file:{TRACKER}?mode=ro", uri=True)
        cols = {r[1] for r in con.execute("PRAGMA table_info(spans)")}
        idcol = "device_id" if "device_id" in cols else "NULL"
        rows = con.execute(f"""SELECT device, {idcol}, count(*), datetime(min(start_ts),'unixepoch','localtime'),
                                      datetime(max(end_ts),'unixepoch','localtime')
                               FROM spans GROUP BY 1, 2 ORDER BY 5""").fetchall()
        print("\nSeen in tracker.db (name | id | spans | first | last -> shown as):")
        for name, did, n, first, last in rows:
            shown = aliases.get(did or "") or aliases.get(name or "") or name
            print(f"  {name} | {did or '-'} | {n} | {first} | {last} -> {shown}")
    print(f"\nAliases ({ALIASES}):" if aliases else f"\nNo aliases yet ({ALIASES}).")
    for k, v in aliases.items():
        print(f"  {k} -> {v}")


def main(argv: list[str]) -> None:
    if not argv or argv == ["list"]:
        return show()
    cmd, args = argv[0], argv[1:]
    if cmd == "id":
        print(this_device_id())
    elif cmd == "alias" and len(args) == 2:
        a = read_aliases()
        a[args[0]] = args[1]
        write_aliases(a)
        print(f"{args[0]} -> {args[1]}")
    elif cmd == "merge" and len(args) >= 1:
        name, a = args[0], read_aliases()
        for key in [this_device_id(), *args[1:]]:
            a[key] = name
            print(f"{key} -> {name}")
        write_aliases(a)
        print("Restart stt-agent (launchctl kickstart -k gui/$(id -u)/<label>) and rerun build_db.py.")
    else:
        sys.exit(__doc__)


if __name__ == "__main__":
    main(sys.argv[1:])
