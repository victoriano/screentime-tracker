import { NextRequest } from "next/server";
import { query } from "@/lib/db";
import { namedQuery } from "@/lib/queries";

export async function GET(req: NextRequest) {
  const sp = req.nextUrl.searchParams;
  const sql = namedQuery(sp.get("name") ?? "", sp);
  if (!sql) return Response.json({ error: "unknown query" }, { status: 400 });
  return Response.json(await query(sql));
}
