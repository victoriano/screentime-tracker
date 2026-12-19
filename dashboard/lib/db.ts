import { DuckDBInstance, DuckDBConnection } from "@duckdb/node-api";
import path from "node:path";

// Parquet written by scripts/build_db.py (RescueTime history + local tracker), one folder per year.
export const PARQUET =
  process.env.SCREENTIME_PARQUET ??
  path.resolve(process.cwd(), "..", "data", "parquet", "activity", "*", "*.parquet");

let conn: Promise<DuckDBConnection> | null = null;

async function connection() {
  if (!conn) {
    conn = (async () => {
      const db = await DuckDBInstance.create(":memory:");
      const c = await db.connect();
      await c.run(`CREATE OR REPLACE VIEW activity AS SELECT * FROM read_parquet('${PARQUET.replace(/'/g, "''")}', hive_partitioning = false)`);
      // iPhone sessions (scripts/build_db.py); an empty table when there is no iPhone data yet.
      const phone = path.resolve(path.dirname(path.dirname(path.dirname(PARQUET))), "iphone_sessions.parquet").replace(/'/g, "''");
      await c.run(`CREATE OR REPLACE VIEW iphone_sessions AS SELECT * FROM read_parquet('${phone}')`).catch(() =>
        c.run(`CREATE OR REPLACE TABLE iphone_sessions(st TIMESTAMP, en TIMESTAMP, seconds DOUBLE, bundle_id VARCHAR, app VARCHAR,
               category VARCHAR, productivity INTEGER, kind VARCHAR, opened BOOLEAN)`));
      return c;
    })();
  }
  return conn;
}

export async function query<T = Record<string, unknown>>(sql: string, params: Record<string, string | number> = {}) {
  const c = await connection();
  const reader = await c.runAndReadAll(sql, params);
  return reader.getRowObjectsJson() as T[];
}
