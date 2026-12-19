"use client";
// Projections for the period in progress (today, this week, month, quarter, year).
// Today only counts for the share of a typical day's use that is usually done by this time
// (from the last 90 days, per quarter hour), so a morning does not look like a short day.
import { useEffect, useState } from "react";
import { runQuery } from "./client";
import type { Device, Gran } from "./queries";

export const todayIso = () => new Date().toLocaleDateString("sv-SE");
export const ago = (n: number) => new Date(Date.now() - n * 864e5).toLocaleDateString("sv-SE");
const dayNo = (iso: string) => Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10)) / 864e5;
const isoOf = (n: number) => new Date(n * 864e5).toISOString().slice(0, 10);

const cache = new Map<string, Promise<number[]>>();

/** Share (0.1–1) of a typical day's screen time already done at this moment. */
export function useDoneToday(dev: Device): number {
  const [f, setF] = useState(1);
  useEffect(() => {
    let alive = true;
    const key = dev;
    if (!cache.has(key)) {
      cache.set(key, runQuery<{ q: number; s: number }>("profile", { from: ago(90), to: "2100-01-01", dev }).then((rows) => {
        const v = Array(96).fill(0);
        for (const r of rows) v[Number(r.q)] = Number(r.s);
        return v;
      }).catch(() => Array(96).fill(1)));
    }
    const calc = (v: number[]) => {
      const now = new Date(), m = now.getHours() * 60 + now.getMinutes(), q = Math.floor(m / 15);
      const tot = v.reduce((a, b) => a + b, 0) || 1;
      const done = v.slice(0, q).reduce((a, b) => a + b, 0) + (v[q] ?? 0) * ((m % 15) / 15);
      return Math.min(1, Math.max(0.1, done / tot));
    };
    cache.get(key)!.then((v) => { if (alive) setF(calc(v)); });
    const t = setInterval(() => cache.get(key)!.then((v) => { if (alive) setF(calc(v)); }), 5 * 60_000);
    return () => { alive = false; clearInterval(t); };
  }, [dev]);
  return f;
}

/** End (exclusive) of the bucket that starts on `start`. */
export function bucketEnd(start: string, g: Gran): string {
  const [y, m] = [+start.slice(0, 4), +start.slice(5, 7)];
  if (g === "day") return isoOf(dayNo(start) + 1);
  if (g === "week") return isoOf(dayNo(start) + 7);
  if (g === "month") return new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 10);
  if (g === "quarter") return new Date(Date.UTC(y, m + 2, 1)).toISOString().slice(0, 10);
  return `${y + 1}-01-01`;
}

/** Progress of a period [start, end) that contains today, or null when it is over (or not started). */
export function progress(start: string, end: string, f: number) {
  const t = todayIso();
  if (t < start || t >= end) return null;
  const n = dayNo(end) - dayNo(start), done = dayNo(t) - dayNo(start) + f;
  return done >= n ? null : { n, done };
}

/** Total of the whole period, from the total so far. */
export const projTotal = (hours: number, p: { n: number; done: number }) => (hours * p.n) / Math.max(0.1, p.done);

/** Hours per day with data, with today counted only for its share of a typical day. */
export const projPerDay = (perDay: number, days: number, f: number) =>
  days >= 1 ? (perDay * days) / Math.max(0.1, days - 1 + f) : perDay;
