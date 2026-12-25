# /// script
# requires-python = ">=3.11"
# dependencies = ["boto3>=1.34"]
# ///
"""Upload data/parquet/ and the original RescueTime files to the Cloudflare R2 bucket `screentime`.

  s3://screentime/parquet/...          mirror of data/parquet (stale objects removed)
  s3://screentime/raw/rescuetime/...   original API JSON + web archive files (never deleted remotely)
  s3://screentime/entries/, config/     AI time entries and labels, read by the hosted dashboard
  s3://screentime/daily/daily.json     daily totals per device type (also parquet/daily/daily.parquet)
  s3://screentime/snap/               precomputed default views (scripts/snapshots.py)

Credentials (env vars or ./local.env, git-ignored), either:
  R2_ACCOUNT_ID + R2_ACCESS_KEY_ID + R2_SECRET_ACCESS_KEY   (an R2 API token), or
  CF_API_TOKEN_OP_REF + CF_ACCOUNT_ID_OP_REF                 (1Password refs to a Cloudflare API token
                                                              and account id, read with `op` at runtime;
                                                              S3 keys derived: id = token id, secret = sha256(token)).

Usage: uv run scripts/sync_r2.py [--dry-run]
"""
import argparse
import hashlib
import json
import os
import subprocess
import urllib.request
from pathlib import Path

import boto3

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "data"
BUCKET = os.environ.get("R2_BUCKET", "screentime")


def load_local_env() -> None:
    f = ROOT / "local.env"
    if f.exists():
        for line in f.read_text().splitlines():
            if "=" in line and not line.lstrip().startswith("#"):
                k, v = line.split("=", 1)
                os.environ.setdefault(k.strip(), v.strip().strip('"'))


def op_read(ref: str) -> str:
    return subprocess.run(["op", "read", ref], check=True, capture_output=True, text=True).stdout.strip()


def credentials():
    load_local_env()
    global BUCKET
    BUCKET = os.environ.get("R2_BUCKET", BUCKET)
    if os.environ.get("R2_SECRET_ACCESS_KEY"):
        return os.environ["R2_ACCOUNT_ID"], os.environ["R2_ACCESS_KEY_ID"], os.environ["R2_SECRET_ACCESS_KEY"]
    if not os.environ.get("CF_API_TOKEN_OP_REF"):
        raise SystemExit("Set R2_* keys or CF_API_TOKEN_OP_REF + CF_ACCOUNT_ID_OP_REF (env or local.env)")
    token, account = op_read(os.environ["CF_API_TOKEN_OP_REF"]), op_read(os.environ["CF_ACCOUNT_ID_OP_REF"])
    req = urllib.request.Request("https://api.cloudflare.com/client/v4/user/tokens/verify",
                                 headers={"Authorization": f"Bearer {token}"})
    token_id = json.load(urllib.request.urlopen(req))["result"]["id"]
    return account, token_id, hashlib.sha256(token.encode()).hexdigest()


def md5(p: Path) -> str:
    h = hashlib.md5()
    with p.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()
    account, key_id, secret = credentials()
    s3 = boto3.client("s3", endpoint_url=f"https://{account}.r2.cloudflarestorage.com",
                      aws_access_key_id=key_id, aws_secret_access_key=secret, region_name="auto")

    def remote(prefix):
        out = {}
        for page in s3.get_paginator("list_objects_v2").paginate(Bucket=BUCKET, Prefix=prefix):
            for o in page.get("Contents", []):
                out[o["Key"]] = (o["Size"], o["ETag"].strip('"'))
        return out

    jobs = [
        (DATA / "parquet", "parquet/", True),
        (DATA / "rescuetime" / "raw", "raw/rescuetime/", False),
        # Read by the hosted dashboard (dashboard/cloud): AI time entries and their labels.
        (DATA / "entries", "entries/", True),
        # Daily totals as JSON (build_db.py), read by the iPhone app with an API token.
        (DATA / "daily", "daily/", True),
        (ROOT / "config", "config/", False),
        # Precomputed default views (scripts/snapshots.py); index.json sorts after the hex keys, so it goes up last.
        (DATA / "snap", "snap/", True),
    ]
    up = skip = deleted = 0
    for local_dir, prefix, mirror in jobs:
        rem = remote(prefix)
        seen = set()
        if not local_dir.exists():
            continue
        for p in sorted(local_dir.rglob("*")):
            if not p.is_file() or p.name.startswith("."):
                continue
            key = prefix + p.relative_to(local_dir).as_posix()
            seen.add(key)
            r = rem.get(key)
            # Multipart uploads have a non-MD5 ETag ("...-N"); then compare size only.
            if r and r[0] == p.stat().st_size and ("-" in r[1] or r[1] == md5(p)):
                skip += 1
                continue
            print("upload", key)
            if not args.dry_run:
                s3.upload_file(str(p), BUCKET, key)
            up += 1
        if mirror:
            for key in sorted(set(rem) - seen):
                print("delete", key)
                if not args.dry_run:
                    s3.delete_object(Bucket=BUCKET, Key=key)
                deleted += 1
    print(f"uploaded {up}, unchanged {skip}, deleted {deleted} -> r2://{BUCKET}")


if __name__ == "__main__":
    main()
