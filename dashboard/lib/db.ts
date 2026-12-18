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
