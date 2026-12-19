"use client";
// Hosted mode (Cloudflare): the same SQL as the local server, run in the browser with DuckDB-WASM
// over the Parquet files that scripts/sync_r2.py uploads to R2. The Worker (cloud/worker.js) serves
// them under /data/ (with HTTP range requests) behind its login.

import * as duckdb from "@duckdb/duckdb-wasm";
import {
  applyCategories, categoriesSql, lit, LOCAL_MIN_SECS, namedQuery, rescuetimeSql, rescuetimeToSegments, SINGLE_ROW, spansSql,
  spansToSegments, statsParams, statsQueries, type Seg, type SpanRow, type StatsKey,
} from "./queries";
import { canonical, snapKey } from "./snap";

const url = (key: string) => `${location.origin}/data/${key}`;

async function list(prefix: string): Promise<string[]> {
  const r = await fetch(`/data/_list?prefix=${encodeURIComponent(prefix)}`, { cache: "no-store" });
  if (!r.ok) throw new Error(`list ${prefix}: ${r.status}`);
  return ((await r.json()) as { key: string; etag: string }[]).map((o) => `v/${o.etag}/${o.key}`);
}

// ---- Precomputed answers (scripts/snapshots.py, uploaded with each rebuild) ----
// The default views are answered from small JSON files, so the first paint needs no DuckDB-WASM
// download and no Parquet reads. Anything else (other ranges, filters, searches) falls back to SQL.
type Manifest = { generated: string; keys: string[] };
let manifest: Promise<Manifest | null> | null = null;
let manifestAt = 0;

export function snapManifest() {
  if (!manifest || Date.now() - manifestAt > 5 * 60_000) { // re-check every 5 min for long-open tabs
    manifestAt = Date.now();
    manifest = fetch(url("snap/index.json"), { cache: "no-store" }).then((r) => (r.ok ? (r.json() as Promise<Manifest>) : null)).catch(() => null);
  }
  return manifest;
}

async function cached<T>(kind: string, params: Record<string, string>, compute: () => Promise<T>): Promise<T> {
  const m = await snapManifest();
  const key = snapKey(kind, params);
  if (m?.keys.includes(key)) {
    const r = await fetch(url(`snap/${key}.json`), { cache: "no-store" }).catch(() => null);
    const j = r?.ok ? ((await r.json()) as { q: string; data: T }) : null;
    if (j && j.q === canonical(kind, params)) {
      warm();
      return j.data;
    }
  }
  return compute();
}

// After a page is drawn from a snapshot, get DuckDB ready in the background for the next interaction.
let warmed = false;
function warm() {
  if (warmed) return;
  warmed = true;
  const go = () => { activityView().catch(() => {}); };
  if ("requestIdleCallback" in window) requestIdleCallback(go, { timeout: 3000 }); else setTimeout(go, 1500);
}

let ready: Promise<duckdb.AsyncDuckDBConnection> | null = null;
let activity: Promise<unknown> | null = null;

function connection() {
  if (!ready) {
    ready = (async () => {
      const bundle = await duckdb.selectBundle(duckdb.getJsDelivrBundles());
      const workerUrl = URL.createObjectURL(new Blob([`importScripts("${bundle.mainWorker}");`], { type: "text/javascript" }));
      const db = new duckdb.AsyncDuckDB(new duckdb.VoidLogger(), new Worker(workerUrl));
      await db.instantiate(bundle.mainModule, bundle.pthreadWorker);
      URL.revokeObjectURL(workerUrl);
      return db.connect();
    })();
    ready.catch(() => { ready = null; });
  }
  return ready;
}

/** The `activity` view over every year (only the summary page needs all of them). */
function activityView() {
  if (!activity) {
    activity = (async () => {
      const c = await connection();
      // The etag in each path (/data/v/<etag>/...) busts the browser cache when the hourly rebuild changes a file.
      const files = (await list("parquet/activity/")).filter((k) => k.endsWith(".parquet"));
      await c.query(`CREATE OR REPLACE VIEW activity AS SELECT * FROM read_parquet([${files.map((k) => lit(url(k))).join(",")}], hive_partitioning = false)`);
    })();
    activity.catch(() => { activity = null; });
  }
  return activity;
}

let phone: Promise<unknown> | null = null;
function phoneView() {
  if (!phone) {
    phone = (async () => {
      const c = await connection();
      const [f] = await list("parquet/iphone_sessions.parquet");
      await c.query(f ? `CREATE OR REPLACE VIEW iphone_sessions AS SELECT * FROM read_parquet(${lit(url(f))})`
        : `CREATE OR REPLACE TABLE iphone_sessions(st TIMESTAMP, en TIMESTAMP, seconds DOUBLE, bundle_id VARCHAR, app VARCHAR,
           category VARCHAR, productivity INTEGER, kind VARCHAR, opened BOOLEAN)`);
    })();
    phone.catch(() => { phone = null; });
  }
  return phone;
}

const plain = (v: unknown): unknown =>
  typeof v === "bigint" ? Number(v) : v && typeof v === "object" && "valueOf" in v && typeof (v as { valueOf: () => unknown }).valueOf() === "number" ? Number(v) : v;

async function query<T = Record<string, unknown>>(sql: string): Promise<T[]> {
  const c = await connection();
  const t = await c.query(sql);
  return t.toArray().map((row) => {
    const o = row.toJSON() as Record<string, unknown>;
    for (const k of Object.keys(o)) o[k] = plain(o[k]);
    return o as T;
  });
}

const obj = (sp: URLSearchParams) => Object.fromEntries(sp.entries());

export function cloudStats(sp: URLSearchParams) {
  return cached("stats", obj(sp), () => cloudStatsSql(sp));
}

async function cloudStatsSql(sp: URLSearchParams) {
  await activityView();
  const qs = statsQueries(statsParams(sp));
  const keys = Object.keys(qs) as StatsKey[];
  const out: Record<string, unknown> = {};
  // One connection runs queries one after another anyway.
  for (const k of keys) {
    const rows = qs[k] ? await query(qs[k]) : [];
    out[k] = SINGLE_ROW.includes(k) ? rows[0] : rows;
  }
  return out;
}

async function json(key: string) {
  const r = await fetch(url(key), { cache: "no-store" });
  return r.ok ? r.json() : null;
}

export function cloudDay(date: string, want: string) {
  return cached("day", { date, source: want }, () => cloudDaySql(date, want));
}

async function cloudDaySql(date: string, want: string) {
  let local: Seg[] = [];
  if (want !== "rescuetime") {
    const [spans] = await list("parquet/local_spans.parquet");
    if (spans) local = spansToSegments(await query<SpanRow>(spansSql(`read_parquet(${lit(url(spans))})`, date)), date);
  }
  const localSecs = local.reduce((a, s) => a + s.secs, 0);
  let used: "local" | "rescuetime" = "rescuetime";
  let segments: Seg[];
  if (want === "local" || (want === "auto" && localSecs >= LOCAL_MIN_SECS)) {
    used = "local";
    segments = local;
    const keys = [...new Set(segments.map((s) => s.activity))];
    const [cats] = await list("parquet/activity_categories.parquet");
    if (keys.length && cats) applyCategories(segments, await query(categoriesSql(url(cats), keys)));
  } else {
    const files = (await list(`parquet/activity/year=${date.slice(0, 4)}/`)).filter((k) => k.endsWith(".parquet"));
    segments = files.length
      ? rescuetimeToSegments(await query(rescuetimeSql(`[${files.map((k) => lit(url(k))).join(",")}]`, date)))
      : [];
  }
  const [entries, labels] = await Promise.all([json(`entries/${date}.json`), json("config/labels.json")]);
  return {
    date,
    source: used,
    localMinutes: Math.round(localSecs / 60),
    segments,
    entries: entries?.entries ?? [],
    entriesUpdated: entries?.updated ?? null,
    labels: labels ?? [],
  };
}

export function cloudQuery(name: string, sp: URLSearchParams) {
  return cached("q", obj(sp), () => cloudQuerySql(name, sp));
}

async function cloudQuerySql(name: string, sp: URLSearchParams) {
  const sql = namedQuery(name, sp);
  if (!sql) throw new Error(`unknown query ${name}`);
  await (name.startsWith("phone_") ? phoneView() : activityView());
  return query(sql);
}
