"use client";
// Week calendar: one column per day (Mon-Sun), hours down the side, activity grouped by category in
// zoom-minute blocks with the top apps / sites of each block listed inside it.

import { useRouter } from "next/navigation";
import { useEffect, useMemo, useState } from "react";
import { CLOUD, runQuery } from "@/lib/client";
import { useDevice } from "@/lib/device";
import { catColor, fmtH, SCORE, scoreOf } from "@/lib/semantics";
import { Loading, Panel, ScoreLegend, Seg } from "./ui";

type S = { start: number; secs: number; activity: string; category: string; productivity: number | null };
type Block = { start: number; end: number; category: string; productivity: number | null; minutes: number; apps: [string, number][] };
type Day = { date: string; segs: S[] };

const ZOOMS = [15, 30, 60];
const PX = 1.15; // px per minute
const DOW = ["Lun", "Mar", "Mié", "Jue", "Vie", "Sáb", "Dom"];
const iso = (d: Date) => d.toLocaleDateString("sv-SE");
const addDays = (d: string, n: number) => { const t = new Date(`${d}T12:00:00`); t.setDate(t.getDate() + n); return iso(t); };
export const mondayOf = (d: string) => { const t = new Date(`${d}T12:00:00`); return addDays(d, -((t.getDay() + 6) % 7)); };
const hhmm = (m: number) => `${String(Math.floor(m / 60) % 24).padStart(2, "0")}:${String(Math.round(m % 60)).padStart(2, "0")}`;
const fmtMin = (m: number) => fmtH(Math.max(1, m) / 60);

/** Dominant category per zoom slot, equal neighbours merged; apps are tallied inside each block. */
function blocks(segs: S[], zoom: number): Block[] {
  type V = { secs: number; productivity: number | null; apps: Map<string, number> };
  const slots = new Map<number, Map<string, V>>();
  for (const s of segs) {
    let t = s.start, left = s.secs;
    while (left > 0.5) {
      const i = Math.floor(t / zoom);
      const take = Math.min(left, ((i + 1) * zoom - t) * 60);
      const slot = slots.get(i) ?? new Map<string, V>();
      const v = slot.get(s.category) ?? { secs: 0, productivity: s.productivity, apps: new Map() };
      v.secs += take;
      v.apps.set(s.activity, (v.apps.get(s.activity) ?? 0) + take);
      slot.set(s.category, v);
      slots.set(i, slot);
      t += take / 60;
      left -= take;
    }
  }
  const minSecs = Math.min(120, zoom * 8);
  const out: (Omit<Block, "apps"> & { apps: Map<string, number> })[] = [];
  for (const i of [...slots.keys()].sort((a, b) => a - b)) {
    const slot = slots.get(i)!;
    const total = [...slot.values()].reduce((a, v) => a + v.secs, 0);
    if (total < minSecs) continue;
    const [cat, v] = [...slot.entries()].sort((a, b) => b[1].secs - a[1].secs)[0];
    const last = out[out.length - 1];
    if (last && last.category === cat && last.end === i * zoom) {
      last.end = (i + 1) * zoom;
      last.minutes += v.secs / 60;
      for (const [k, x] of v.apps) last.apps.set(k, (last.apps.get(k) ?? 0) + x);
    } else {
      out.push({ start: i * zoom, end: (i + 1) * zoom, category: cat, productivity: v.productivity, minutes: v.secs / 60, apps: new Map(v.apps) });
    }
  }
  return out.map((b) => ({ ...b, apps: [...b.apps.entries()].sort((a, c) => c[1] - a[1]) }));
}

export default function WeekView() {
  const router = useRouter();
  const [dev] = useDevice();
  const today = iso(new Date());
  const [week, setWeek] = useState(() => mondayOf(today));
  const [zoom, setZoom] = useState(15);
  const [loaded, setLoaded] = useState<{ key: string; days: Day[] } | null>(null);
  const dates = useMemo(() => Array.from({ length: 7 }, (_, i) => addDays(week, i)), [week]);

  useEffect(() => {
    let alive = true;
    const key = `${week}|${dev}`;
    const withMac = dev !== "iphone", withPhone = dev !== "mac";
    const mac = (date: string): Promise<S[]> => !withMac || date > today ? Promise.resolve([]) :
      (CLOUD ? import("@/lib/cloud").then((m) => m.cloudDay(date, "auto")) : fetch(`/api/day?${new URLSearchParams({ date, source: "auto" })}`).then((r) => r.json()))
        .then((d: { segments: S[] }) => d.segments ?? []).catch(() => []);
    const phone = (date: string): Promise<S[]> => !withPhone || date > today ? Promise.resolve([]) :
      runQuery<{ m: number; secs: number; activity: string; category: string | null; productivity: number | null }>("phone_day", { date })
        .then((rows) => rows.map((r) => ({ start: Number(r.m), secs: Number(r.secs), activity: `📱 ${r.activity}`,
          category: r.category ?? "Sin categoría", productivity: r.productivity == null ? null : Number(r.productivity) }))).catch(() => []);
    const load = () => Promise.all(dates.map(async (date) => ({ date, segs: [...await mac(date), ...await phone(date)] }))).then((d) => {
      if (alive) setLoaded({ key, days: d });
    });
    load();
    const t = dates.includes(today) ? setInterval(load, 120_000) : undefined;
    return () => { alive = false; if (t) clearInterval(t); };
  }, [dates, dev, today, week]);
  const days = loaded?.days ?? null;
  const loading = loaded?.key !== `${week}|${dev}`;

  const view = useMemo(() => {
    if (!days) return null;
    const cols = days.map((d) => {
      const bs = blocks(d.segs, zoom);
      const total = d.segs.reduce((a, s) => a + s.secs, 0) / 60;
      const good = d.segs.filter((s) => scoreOf(s.category, s.productivity) > 0).reduce((a, s) => a + s.secs, 0) / 60;
      return { ...d, blocks: bs, total, good };
    });
    const all = cols.flatMap((c) => c.blocks);
    const range: [number, number] = all.length
      ? [Math.floor(Math.min(...all.map((b) => b.start)) / 60) * 60, Math.ceil(Math.max(...all.map((b) => b.end)) / 60) * 60]
      : [9 * 60, 18 * 60];
    const total = cols.reduce((a, c) => a + c.total, 0);
    return { cols, range, total, good: cols.reduce((a, c) => a + c.good, 0) };
  }, [days, zoom]);

  const fmtRange = () => {
    const a = new Date(`${week}T12:00:00`), b = new Date(`${addDays(week, 6)}T12:00:00`);
    const m = (d: Date) => d.toLocaleDateString("es-ES", { month: "short" });
    return a.getMonth() === b.getMonth()
      ? `${a.getDate()} – ${b.getDate()} ${m(b)} ${b.getFullYear()}`
      : `${a.getDate()} ${m(a)} – ${b.getDate()} ${m(b)} ${b.getFullYear()}`;
  };

  return (
    <Panel title={`Semana · ${fmtRange()}`} bodyClass="p-0"
      right={
        <div className="flex items-center gap-2">
          {view && view.total > 0 && (
            <span className="num hidden text-[11px] text-[#abb3bf] sm:inline">
              {fmtMin(view.total)} · <span style={{ color: SCORE[2].color }}>{Math.round((100 * view.good) / view.total)}% productivo</span>
            </span>
          )}
          <Seg value={zoom} onChange={setZoom} options={ZOOMS.map((z) => ({ value: z, label: `${z}m` }))} />
          <div className="flex border border-base-300 bg-base-200">
            <button className="px-2.5 text-[#abb3bf] hover:text-white" onClick={() => setWeek(addDays(week, -7))}>‹</button>
            <button className="num px-2 py-1 text-[11px] text-[#abb3bf] hover:text-white" onClick={() => setWeek(mondayOf(today))}>HOY</button>
            <button className="px-2.5 text-[#abb3bf] hover:text-white disabled:opacity-30" disabled={addDays(week, 7) > today} onClick={() => setWeek(addDays(week, 7))}>›</button>
          </div>
        </div>
      }>
      {loading && !view && <Loading />}
      {view && (
        <div className={`max-h-[78vh] overflow-auto ${loading ? "opacity-60" : ""}`}>
          <div className="min-w-[880px]">
            <div className="sticky top-0 z-20 flex border-b border-base-300 bg-base-100">
              <div className="w-11 shrink-0" />
              {view.cols.map((c, i) => (
                <button key={c.date} onClick={() => router.push(`/day?date=${c.date}`)}
                  className={`min-w-0 flex-1 border-l border-base-300 py-1.5 text-center hover:bg-base-200 ${c.date === today ? "text-primary" : "text-white"}`}>
                  <div className="text-[12px]"><span className="text-[#8f99a8]">{DOW[i]}</span> <span className="num font-semibold">{Number(c.date.slice(8))}</span></div>
                  <div className="num text-[10px] text-[#8f99a8]">{c.total > 0 ? fmtMin(c.total) : "–"}</div>
                </button>
              ))}
            </div>
            <div className="flex">
              <div className="relative w-11 shrink-0" style={{ height: (view.range[1] - view.range[0]) * PX + 16 }}>
                {Array.from({ length: (view.range[1] - view.range[0]) / 60 + 1 }, (_, i) => (
                  <div key={i} className="num absolute right-1.5 -translate-y-1/2 text-[10px] text-[#5f6b7c]" style={{ top: 8 + i * 60 * PX }}>
                    {hhmm(view.range[0] + i * 60)}
                  </div>
                ))}
              </div>
              {view.cols.map((c) => (
                <div key={c.date} className={`relative min-w-0 flex-1 border-l border-base-300 ${c.date === today ? "bg-primary/5" : ""}`}
                  style={{
                    height: (view.range[1] - view.range[0]) * PX + 16,
                    backgroundImage: `repeating-linear-gradient(to bottom, transparent 0 8px, #2f343c 8px 9px, transparent 9px ${8 + 60 * PX}px)`,
                    backgroundSize: `100% ${60 * PX}px`, backgroundPosition: "0 0",
                  }}>
                  {c.blocks.map((b, i) => {
                    const h = (b.end - b.start) * PX - 2;
                    const color = catColor(b.category, b.productivity);
                    const apps = b.apps.filter(([, s]) => s >= 60);
                    const room = Math.max(0, Math.floor((h - 30) / 13));
                    return (
                      <button key={i} onClick={() => router.push(`/day?date=${c.date}`)}
                        title={`${b.category}\n${hhmm(b.start)}–${hhmm(b.end)} · ${fmtMin(b.minutes)}\n${b.apps.slice(0, 8).map(([k, s]) => `${k} · ${fmtMin(s / 60)}`).join("\n")}`}
                        className="absolute inset-x-0.5 overflow-hidden border-l-[3px] px-1.5 py-0.5 text-left text-[11px] leading-tight text-white hover:brightness-125"
                        style={{ top: 8 + (b.start - view.range[0]) * PX + 1, height: Math.max(h, 3), borderColor: color, background: `${color}33` }}>
                        {h >= 12 && <div className="truncate font-medium">{b.category}</div>}
                        {h >= 25 && <div className="num truncate text-[10px] text-[#abb3bf]">{hhmm(b.start)}–{hhmm(b.end)}</div>}
                        {apps.slice(0, room).map(([k]) => (
                          <div key={k} className="flex items-center gap-1 truncate text-[10.5px] text-[#c5cbd3]">
                            <span className="h-1.5 w-1.5 shrink-0 rounded-full" style={{ background: color }} />
                            <span className="truncate">{k}</span>
                          </div>
                        ))}
                      </button>
                    );
                  })}
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
      {view && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-base-300 px-3 py-2">
          <span className="label-xs">Bloques de {zoom} min por categoría dominante · clic para abrir el día</span>
          <ScoreLegend />
        </div>
      )}
    </Panel>
  );
}
