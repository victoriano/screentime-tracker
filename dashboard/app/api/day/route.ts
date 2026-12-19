import { NextRequest } from "next/server";
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { query } from "@/lib/db";
import {
  applyCategories, categoriesSql, isDate, lit, LOCAL_MIN_SECS, rescuetimeSql, rescuetimeToSegments, spansSql, spansToSegments,
  type Seg, type SpanRow,
} from "@/lib/queries";

// One day of activity as raw segments (start minute of the day + seconds), plus AI time entries.
// Past days come from the RescueTime parquet (5-minute buckets); today and every day the local
// tracker covered come straight from tracker.db (second precision, live).

const ROOT = path.resolve(process.cwd(), "..");
const PARQUET_DIR = path.join(ROOT, "data", "parquet");
const TRACKER_DB =
  process.env.SCREENTIME_TRACKER_DB ??
  path.join(os.homedir(), "Library", "Application Support", "screentime-tracker", "tracker.db");

function localSegments(date: string): Seg[] {
  if (!fs.existsSync(/*turbopackIgnore: true*/ TRACKER_DB)) return [];
  const db = new DatabaseSync(/*turbopackIgnore: true*/ TRACKER_DB, { readOnly: true });
  try {
    return spansToSegments(db.prepare(spansSql("spans", date)).all() as SpanRow[], date);
  } finally {
    db.close();
  }
}

async function categorise(segs: Seg[]) {
  const keys = [...new Set(segs.map((s) => s.activity))];
  if (!keys.length) return;
  const file = path.join(PARQUET_DIR, "activity_categories.parquet");
  applyCategories(segs, await query(categoriesSql(file, keys)));
}

async function rescuetimeSegments(date: string): Promise<Seg[]> {
  const dir = path.join(PARQUET_DIR, "activity", `year=${date.slice(0, 4)}`);
  if (!fs.existsSync(/*turbopackIgnore: true*/ dir)) return [];
  return rescuetimeToSegments(await query(rescuetimeSql(lit(path.join(dir, "*.parquet")), date)));
}

function readJson(file: string) {
  try {
    return JSON.parse(fs.readFileSync(/*turbopackIgnore: true*/ file, "utf8"));
  } catch {
    return null;
  }
}

export async function GET(req: NextRequest) {
  const sp = req.nextUrl.searchParams;
  const date = isDate(sp.get("date")) ? sp.get("date")! : new Date().toLocaleDateString("sv-SE");
  const want = sp.get("source") ?? "auto";

  const local = want === "rescuetime" ? [] : localSegments(date);
  const localSecs = local.reduce((a, s) => a + s.secs, 0);
  let used: "local" | "rescuetime" = "rescuetime";
  let segments: Seg[];
  if (want === "local" || (want === "auto" && localSecs >= LOCAL_MIN_SECS)) {
    used = "local";
    segments = local;
    await categorise(segments);
  } else {
    segments = await rescuetimeSegments(date);
  }

  const entries = readJson(path.join(ROOT, "data", "entries", `${date}.json`));
  const labels = readJson(path.join(ROOT, "config", "labels.json")) ?? [];

  return Response.json({
    date,
    source: used,
    localMinutes: Math.round(localSecs / 60),
    segments,
    entries: entries?.entries ?? [],
    entriesUpdated: entries?.updated ?? null,
    labels,
  });
}
