import { NextRequest } from "next/server";
import { query } from "@/lib/db";

// Productivity pulse as RescueTime defines it: weighted share of time, 0-100.
const PULSE = `round(100 * sum(seconds * (productivity + 2)) / nullif(4 * sum(seconds), 0))`;

export async function GET(req: NextRequest) {
  const sp = req.nextUrl.searchParams;
  const from = sp.get("from") ?? "2014-01-01";
  const to = sp.get("to") ?? "2100-01-01";
  const q = (sp.get("q") ?? "").trim();
  const p = { from, to };
  const where = `ts >= CAST($from AS TIMESTAMP) AND ts < CAST($to AS TIMESTAMP)`;

  const [summary, daily, categories, top, heatmap, yearly, monthly, range] = await Promise.all([
    query(`SELECT round(sum(seconds)/3600, 1) AS hours, count(DISTINCT CAST(ts AS DATE)) AS days,
                  round(sum(seconds)/3600 / nullif(count(DISTINCT CAST(ts AS DATE)),0), 2) AS per_day, ${PULSE} AS pulse
           FROM activity WHERE ${where} AND source = 'computers'`, p),
    query(`SELECT strftime(CAST(ts AS DATE), '%Y-%m-%d') AS day,
                  round(sum(seconds) FILTER (productivity = 2)/3600, 2) AS very_productive,
                  round(sum(seconds) FILTER (productivity = 1)/3600, 2) AS productive,
                  round(sum(seconds) FILTER (productivity = 0)/3600, 2) AS neutral,
                  round(sum(seconds) FILTER (productivity = -1)/3600, 2) AS distracting,
                  round(sum(seconds) FILTER (productivity = -2)/3600, 2) AS very_distracting
           FROM activity WHERE ${where} GROUP BY 1 ORDER BY 1`, p),
    query(`SELECT category, round(sum(seconds)/3600, 1) AS hours FROM activity WHERE ${where}
           GROUP BY 1 ORDER BY 2 DESC`, p),
    query(`SELECT activity, any_value(category) AS category, round(avg(productivity), 1) AS productivity,
                  round(sum(seconds)/3600, 1) AS hours
           FROM activity WHERE ${where} GROUP BY 1 ORDER BY 4 DESC LIMIT 30`, p),
    query(`SELECT isodow(ts) AS dow, hour(ts) AS hour,
                  round(sum(seconds)/60 / nullif(count(DISTINCT CAST(ts AS DATE)),0), 1) AS minutes,
                  ${PULSE} AS pulse
           FROM activity WHERE ${where} AND source = 'computers' GROUP BY 1, 2 ORDER BY 1, 2`, p),
    query(`SELECT year(ts) AS year, round(sum(seconds)/3600) AS hours, ${PULSE} AS pulse,
                  round(sum(seconds)/3600 / count(DISTINCT CAST(ts AS DATE)), 2) AS per_day
           FROM activity WHERE source = 'computers' GROUP BY 1 ORDER BY 1`),
    query(`SELECT year(ts) AS year, month(ts) AS month, round(sum(seconds)/3600) AS hours
           FROM activity WHERE source = 'computers' GROUP BY 1, 2 ORDER BY 1, 2`),
    query(`SELECT strftime(min(ts), '%Y-%m-%d') AS first, strftime(max(ts), '%Y-%m-%d') AS last,
                  count(*) FILTER (origin = 'local') AS local_rows FROM activity`),
  ]);

  let search: unknown[] = [];
  if (q) {
    search = await query(
      `SELECT activity, document, round(sum(seconds)/3600, 2) AS hours,
              strftime(min(ts), '%Y-%m-%d') AS first, strftime(max(ts), '%Y-%m-%d') AS last
       FROM activity WHERE ${where} AND (activity ILIKE $q OR document ILIKE $q)
       GROUP BY 1, 2 ORDER BY 3 DESC LIMIT 50`, { ...p, q: `%${q}%` });
  }

  return Response.json({ summary: summary[0], daily, categories, top, heatmap, yearly, monthly, range: range[0], search });
}
