"use client";
// Run a named query (lib/queries.ts) on the local server or, in hosted mode, in the browser.
import type { Score } from "./semantics";
import { GROUPS, scoreOf, type Group } from "./semantics";

export const CLOUD = process.env.NEXT_PUBLIC_STT_CLOUD === "1";

export async function runQuery<T = Record<string, unknown>>(name: string, params: Record<string, string> = {}): Promise<T[]> {
  const sp = new URLSearchParams({ name, ...params });
  if (CLOUD) return (await import("./cloud")).cloudQuery(name, sp) as Promise<T[]>;
  const r = await fetch(`/api/q?${sp}`);
  if (!r.ok) throw new Error(`${name}: ${r.status}`);
  return r.json();
}

export type CatRow = { category: string; hours: number; productivity: number | null };

/** Turn a filter value (category names or one "@group") into the list of category names. */
export function expandCats(value: string[], all: CatRow[]): string[] {
  if (value.length === 1 && value[0].startsWith("@")) {
    const g = GROUPS[value[0].slice(1) as Group];
    return g ? all.filter((c) => g.test(scoreOf(c.category, c.productivity) as Score)).map((c) => c.category) : [];
  }
  return value;
}
