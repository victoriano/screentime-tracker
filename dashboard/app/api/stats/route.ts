import { NextRequest } from "next/server";
import { query } from "@/lib/db";
import { SINGLE_ROW, statsParams, statsQueries, type StatsKey } from "@/lib/queries";

export async function GET(req: NextRequest) {
  const qs = statsQueries(statsParams(req.nextUrl.searchParams));
  const keys = Object.keys(qs) as StatsKey[];
  const results = await Promise.all(keys.map((k) => (qs[k] ? query(qs[k]) : Promise.resolve([]))));
  const out: Record<string, unknown> = {};
  keys.forEach((k, i) => { out[k] = SINGLE_ROW.includes(k) ? results[i][0] : results[i]; });
  return Response.json(out);
}
