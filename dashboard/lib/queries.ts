// SQL shared by the local server (DuckDB for Node) and the hosted version (DuckDB-WASM in the browser).
// Both expose the same `activity` view over the Parquet files written by scripts/build_db.py.

export const isDate = (s: string | null | undefined): s is string => !!s && /^\d{4}-\d{2}-\d{2}$/.test(s);
export const lit = (s: string) => `'${s.replace(/'/g, "''")}'`;

// Productivity pulse as RescueTime defines it: weighted share of time, 0-100.
const PULSE = `round(100 * sum(seconds * (productivity + 2)) / nullif(4 * sum(seconds), 0))`;

// Devices: the Mac (RescueTime "computers" + local tracker) and the iPhone (Biome events synced by iCloud).
export const DEVICES = ["mac", "iphone", "all"] as const;
export type Device = (typeof DEVICES)[number];
export const devWhere = (d: Device) =>
  d === "iphone" ? `origin = 'iphone'` : d === "all" ? `(source = 'computers' OR origin = 'iphone')` : `source = 'computers'`;
const devOf = (sp: URLSearchParams): Device => ((DEVICES as readonly string[]).includes(sp.get("dev") ?? "") ? sp.get("dev") as Device : "all");

export type StatsParams = { from: string; to: string; q: string; dev: Device };

export function statsParams(sp: URLSearchParams): StatsParams {
  return {
    from: isDate(sp.get("from")) ? sp.get("from")! : "2000-01-01",
    to: isDate(sp.get("to")) ? sp.get("to")! : "2100-01-01",
    q: (sp.get("q") ?? "").trim(),
    dev: devOf(sp),
  };
}

export function statsQueries({ from, to, q, dev }: StatsParams) {
  const src = devWhere(dev);
  const where = `ts >= CAST(${lit(from)} AS TIMESTAMP) AND ts < CAST(${lit(to)} AS TIMESTAMP)`;
  // Each device is averaged over its own days with data and the averages are added up: the iPhone only has
  // recent data, so dividing its hours by every day of the range (or the Mac's by the iPhone's days) would be wrong.
  // `w` = seconds that a row adds to the average day of its device.
  const W = `WITH base AS (SELECT *, CASE WHEN origin = 'iphone' THEN 'iphone' ELSE 'mac' END AS dv FROM activity WHERE ${where} AND ${src}),
                 nd AS (SELECT dv, count(DISTINCT CAST(ts AS DATE)) AS n FROM base GROUP BY 1),
                 b AS (SELECT base.*, base.seconds / nd.n AS w FROM base JOIN nd ON nd.dv = base.dv)`;
  const PULSE_W = `round(100 * sum(w * (productivity + 2)) / nullif(4 * sum(w), 0))`;
  const queries = {
    summary: `${W}
           SELECT round(sum(seconds)/3600, 1) AS hours, count(DISTINCT CAST(ts AS DATE)) AS days,
                  round(sum(w)/3600, 2) AS per_day, ${PULSE_W} AS pulse,
                  (SELECT n FROM nd WHERE dv = 'mac') AS mac_days, (SELECT n FROM nd WHERE dv = 'iphone') AS phone_days
           FROM b`,
    daily: `SELECT strftime(CAST(ts AS DATE), '%Y-%m-%d') AS day, category, round(sum(seconds)/3600, 3) AS hours
           FROM activity WHERE ${where} AND ${src} GROUP BY 1, 2 ORDER BY 1`,
    categories: `${W}
           SELECT category, round(sum(seconds)/3600, 1) AS hours, round(sum(w)/3600, 4) AS per_day,
                  round(sum(w*productivity)/nullif(sum(w),0), 2) AS productivity
           FROM b GROUP BY 1 ORDER BY 3 DESC`,
    top: `SELECT activity, any_value(category) AS category, round(avg(productivity), 1) AS productivity,
                  round(sum(seconds)/3600, 1) AS hours, round(coalesce(sum(seconds) FILTER (origin = 'iphone'), 0)/3600, 1) AS phone
           FROM activity WHERE ${where} AND ${src} GROUP BY 1 ORDER BY 4 DESC LIMIT 30`,
    devices: `SELECT strftime(CAST(ts AS DATE), '%Y-%m-%d') AS day, CASE WHEN origin = 'iphone' THEN 'iphone' ELSE 'mac' END AS dev,
                  round(sum(seconds)/3600, 3) AS hours
           FROM activity WHERE ${where} AND ${src} GROUP BY 1, 2 ORDER BY 1`,
    heatmap: `${W}, nw AS (SELECT dv, isodow(ts) AS dow, count(DISTINCT CAST(ts AS DATE)) AS n FROM base GROUP BY 1, 2)
           SELECT isodow(ts) AS dow, hour(ts) AS hour, round(sum(seconds / nw.n)/60, 1) AS minutes, ${PULSE_W} AS pulse
           FROM b JOIN nw ON nw.dv = b.dv AND nw.dow = isodow(b.ts) GROUP BY 1, 2 ORDER BY 1, 2`,
    yearly: `WITH base AS (SELECT *, CASE WHEN origin = 'iphone' THEN 'iphone' ELSE 'mac' END AS dv FROM activity WHERE ${src}),
                  nd AS (SELECT year(ts) AS y, dv, count(DISTINCT CAST(ts AS DATE)) AS n FROM base GROUP BY 1, 2),
                  b AS (SELECT base.*, base.seconds / nd.n AS w FROM base JOIN nd ON nd.dv = base.dv AND nd.y = year(base.ts))
           SELECT year(ts) AS year, round(sum(seconds)/3600) AS hours, ${PULSE_W} AS pulse, round(sum(w)/3600, 2) AS per_day
           FROM b GROUP BY 1 ORDER BY 1`,
    monthly: `SELECT year(ts) AS year, month(ts) AS month, round(sum(seconds)/3600) AS hours
           FROM activity WHERE ${src} GROUP BY 1, 2 ORDER BY 1, 2`,
    range: `SELECT strftime(min(ts), '%Y-%m-%d') AS first, strftime(max(ts), '%Y-%m-%d') AS last,
                  count(*) FILTER (origin = 'local') AS local_rows FROM activity`,
    search: q
      ? `SELECT activity, document, round(sum(seconds)/3600, 2) AS hours,
              strftime(min(ts), '%Y-%m-%d') AS first, strftime(max(ts), '%Y-%m-%d') AS last
         FROM activity WHERE ${where} AND ${src} AND (activity ILIKE ${lit(`%${q}%`)} OR document ILIKE ${lit(`%${q}%`)})
         GROUP BY 1, 2 ORDER BY 3 DESC LIMIT 50`
      : "",
  };
  return queries;
}

export type StatsKey = keyof ReturnType<typeof statsQueries>;
export const SINGLE_ROW: StatsKey[] = ["summary", "range"];

// ---- Day view ----

export type Seg = { start: number; secs: number; activity: string; document: string; category: string; productivity: number | null };
export type SpanRow = { start_ts: number; end_ts: number; app_name: string | null; domain: string | null; doc: string | null };

/** Midnight of `date` in the viewer's (or server's) time zone, as epoch seconds. */
export const dayStartEpoch = (date: string) => new Date(`${date}T00:00:00`).getTime() / 1000;

/** Local tracker spans (`is_idle = 0`) that overlap the day, as SQL over a table or parquet file. */
export const spansSql = (from: string, date: string) => {
  const start = dayStartEpoch(date);
  return `SELECT start_ts, end_ts, app_name, domain, coalesce(nullif(tab_title,''), nullif(window_title,'')) AS doc
          FROM ${from} WHERE is_idle = 0 AND end_ts > ${start} AND start_ts < ${start + 86400 + 3600} ORDER BY start_ts`;
};

export function spansToSegments(rows: SpanRow[], date: string): Seg[] {
  const dayStart = dayStartEpoch(date);
  const out: Seg[] = [];
  for (const r of rows) {
    const s = Math.max(Number(r.start_ts), dayStart);
    const startMin = (s - dayStart) / 60;
    if (startMin >= 1440) continue;
    out.push({
      start: startMin,
      secs: Math.min(Number(r.end_ts) - s, (1440 - startMin) * 60),
      activity: (r.domain || r.app_name || "unknown").toLowerCase().replace(/^www\./, ""),
      document: r.doc ?? "",
      category: "",
      productivity: null,
    });
  }
  return out;
}

export const categoriesSql = (file: string, keys: string[]) =>
  `SELECT key, category, productivity FROM read_parquet(${lit(file)}) WHERE key IN (${keys.map(lit).join(",")})`;

export function applyCategories(segs: Seg[], rows: { key: string; category: string | null; productivity: number | null }[]) {
  const m = new Map(rows.map((r) => [r.key, r]));
  for (const s of segs) {
    const c = m.get(s.activity);
    s.category = c?.category ?? "Sin categoría";
    s.productivity = c?.productivity == null ? null : Number(c.productivity);
  }
}

/** RescueTime 5-minute buckets of one day; `files` is a read_parquet() argument (glob or list). */
export const rescuetimeSql = (files: string, date: string) =>
  `SELECT hour(ts) * 60 + minute(ts) AS m, seconds AS secs, lower(activity) AS activity, document, category, productivity
   FROM read_parquet(${files}, hive_partitioning = false)
   WHERE origin = 'rescuetime' AND source = 'computers'
     AND ts >= CAST(${lit(date)} AS TIMESTAMP) AND ts < CAST(${lit(date)} AS TIMESTAMP) + INTERVAL 1 DAY
   ORDER BY ts`;

export const rescuetimeToSegments = (
  rows: { m: number; secs: number; activity: string; document: string | null; category: string | null; productivity: number | null }[],
): Seg[] =>
  rows.map((r) => ({
    start: Number(r.m),
    secs: Number(r.secs),
    activity: r.activity,
    document: r.document && r.document !== "No Details" ? r.document : "",
    category: r.category ?? "Sin categoría",
    productivity: r.productivity === null ? null : Number(r.productivity),
  }));

export const LOCAL_MIN_SECS = 1800; // "auto" uses the local tracker when it has at least 30 min that day

// ---- Named queries for the calendar and trends pages (same SQL locally and in the browser) ----

export const GRANS = ["day", "week", "month", "quarter", "year"] as const;
export type Gran = (typeof GRANS)[number];

/** `cats` is a `|`-separated list of category names (empty = all). */
export function namedQuery(name: string, sp: URLSearchParams): string | null {
  const { from, to, dev } = statsParams(sp);
  const src = devWhere(dev);
  const where = `ts >= CAST(${lit(from)} AS TIMESTAMP) AND ts < CAST(${lit(to)} AS TIMESTAMP) AND ${src}`;
  const cats = (sp.get("cats") ?? "").split("|").map((s) => s.trim()).filter(Boolean).slice(0, 60);
  const pwhere = `st >= CAST(${lit(from)} AS TIMESTAMP) AND st < CAST(${lit(to)} AS TIMESTAMP)`;
  const apps = (sp.get("apps") ?? "").split("|").map((s) => s.trim()).filter(Boolean).slice(0, 30);
  const appWhere = apps.length ? ` AND app IN (${apps.map(lit).join(",")})` : "";
  const catWhere = cats.length ? ` AND category IN (${cats.map(lit).join(",")})` : "";
  switch (name) {
    case "profile": // typical day: seconds per quarter hour (for projections of today)
      return `SELECT hour(ts) * 4 + minute(ts) // 15 AS q, sum(seconds) AS s FROM activity WHERE ${where} GROUP BY 1 ORDER BY 1`;
    case "calendar":
      return `SELECT strftime(CAST(ts AS DATE), '%Y-%m-%d') AS day, round(sum(seconds)/3600, 2) AS hours, ${PULSE} AS pulse,
                     round(coalesce(sum(seconds) FILTER (origin = 'iphone'), 0)/3600, 2) AS phone
              FROM activity WHERE ${where}${catWhere} GROUP BY 1 ORDER BY 1`;
    case "trends": {
      const g = (GRANS as readonly string[]).includes(sp.get("g") ?? "") ? sp.get("g")! : "month";
      // per_day: each device averaged over its own days in the bucket, then added up.
      return `WITH a AS (SELECT date_trunc('${g}', ts) AS b, CAST(ts AS DATE) AS d, CASE WHEN origin = 'iphone' THEN 'iphone' ELSE 'mac' END AS dv,
                                category, seconds FROM activity WHERE ${where}),
                   n AS (SELECT b, dv, count(DISTINCT d) AS dd FROM a GROUP BY 1, 2),
                   t AS (SELECT b, count(DISTINCT d) AS days FROM a GROUP BY 1)
              SELECT strftime(b, '%Y-%m-%d') AS bucket, category, round(sum(seconds)/3600, 3) AS hours,
                     round(sum(seconds / n.dd)/3600, 4) AS per_day, any_value(t.days) AS days
              FROM a JOIN n USING (b, dv) JOIN t USING (b) GROUP BY b, category ORDER BY b`;
    }
    case "categories":
      return `SELECT category, round(sum(seconds)/3600, 1) AS hours, round(sum(seconds*productivity)/nullif(sum(seconds),0), 2) AS productivity
              FROM activity WHERE ${src} AND category IS NOT NULL GROUP BY 1 ORDER BY 2 DESC`;
    case "years":
      return `SELECT year(ts) AS year, round(sum(seconds)/3600) AS hours FROM activity WHERE ${src} GROUP BY 1 ORDER BY 1`;
    // ---- iPhone (table iphone_sessions: st, en, seconds, bundle_id, app, category, productivity, kind, opened) ----
    case "phone_day": {
      const date = isDate(sp.get("date")) ? sp.get("date")! : "2000-01-01";
      return `SELECT hour(st) * 60 + minute(st) + second(st) / 60.0 AS m, seconds AS secs, app AS activity, category, productivity
              FROM iphone_sessions WHERE kind = 'app' AND st >= CAST(${lit(date)} AS TIMESTAMP)
                AND st < CAST(${lit(date)} AS TIMESTAMP) + INTERVAL 1 DAY ORDER BY st`;
    }
    case "phone_daily":
      return `SELECT strftime(CAST(st AS DATE), '%Y-%m-%d') AS day,
                     round(sum(seconds) FILTER (kind = 'app') / 3600, 2) AS hours,
                     count(*) FILTER (kind = 'app' AND opened) AS opens,
                     count(*) FILTER (kind = 'lock') AS unlocks,
                     count(*) FILTER (bundle_id = 'wtf.riedel.one-sec') AS pauses,
                     round(sum(seconds) FILTER (kind = 'app' AND productivity > 0) / nullif(sum(seconds) FILTER (kind = 'app'), 0) * 100) AS good,
                     round(sum(seconds) FILTER (kind = 'app' AND category IN ('Social Networking', 'Entertainment', 'News & Opinion', 'Shopping'))
                           / nullif(sum(seconds) FILTER (kind = 'app'), 0) * 100) AS bad,
                     strftime(min(st) FILTER (kind = 'app'), '%H:%M') AS first, strftime(max(en) FILTER (kind = 'app'), '%H:%M') AS last
              FROM iphone_sessions WHERE ${pwhere} GROUP BY 1 ORDER BY 1`;
    case "phone_apps":
      return `SELECT app, any_value(category) AS category, any_value(productivity) AS productivity,
                     round(sum(seconds) / 3600, 2) AS hours, count(*) FILTER (opened) AS opens,
                     round(sum(seconds) / nullif(count(*) FILTER (opened), 0)) AS secs_per_open,
                     count(DISTINCT CAST(st AS DATE)) AS days
              FROM iphone_sessions WHERE ${pwhere} AND kind = 'app' GROUP BY 1 ORDER BY hours DESC`;
    case "phone_opens":
      return `SELECT strftime(CAST(st AS DATE), '%Y-%m-%d') AS day, app, count(*) FILTER (opened) AS opens, round(sum(seconds) / 60, 1) AS minutes
              FROM iphone_sessions WHERE ${pwhere} AND kind = 'app'${appWhere} GROUP BY 1, 2 ORDER BY 1`;
    case "phone_hours":
      return `WITH d AS (SELECT count(DISTINCT CAST(st AS DATE)) AS n FROM iphone_sessions WHERE ${pwhere})
              SELECT hour(st) AS hour, CASE WHEN kind = 'lock' THEN '__unlock' ELSE app END AS app,
                     round(count(*) FILTER (opened OR kind = 'lock') / any_value(d.n), 2) AS opens,
                     round(sum(seconds) FILTER (kind = 'app') / 60 / any_value(d.n), 1) AS minutes
              FROM iphone_sessions, d WHERE ${pwhere} AND (kind = 'lock'${apps.length ? ` OR app IN (${apps.map(lit).join(",")})` : " OR kind = 'app'"})
              GROUP BY 1, 2 ORDER BY 1`;
    default:
      return null;
  }
}
