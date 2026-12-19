"use client";

import { useRouter, useSearchParams } from "next/navigation";
import { useEffect, useMemo, useState } from "react";
import { CLOUD, runQuery } from "@/lib/client";
import { useDevice } from "@/lib/device";
import { useDoneToday } from "@/lib/projection";
import { catColor, fmtH, SCORE, scoreOf } from "@/lib/semantics";
import { Dot, Kpi, Loading, PageHead, Panel, ScoreLegend, Seg } from "./ui";

type Seg = { start: number; secs: number; activity: string; document: string; category: string; productivity: number | null };
type Entry = { start: string; end: string; title: string; description?: string; label?: string };
type Label = { name: string; color: string; description: string };
type DayData = {
  date: string; source: "local" | "rescuetime"; localMinutes: number; segments: Seg[];
  entries: Entry[]; entriesUpdated: string | null; labels: Label[];
};
type Block = { start: number; end: number; key: string; minutes: number; doc: string; category: string; productivity: number | null };

const ZOOMS = [5, 15, 30, 60];
const PX_PER_MIN = 2.2;

const hhmm = (m: number) => `${String(Math.floor(m / 60) % 24).padStart(2, "0")}:${String(Math.round(m % 60)).padStart(2, "0")}`;
const toMin = (s: string) => { const [h, m] = s.split(":").map(Number); return h * 60 + m; };
const fmtMin = (m: number) => fmtH(Math.max(1, m) / 60);
const shift = (d: string, n: number) => {
  const t = new Date(`${d}T12:00:00`);
  t.setDate(t.getDate() + n);
  return t.toLocaleDateString("sv-SE");
};

// Cut segments into zoom-minute slots, keep the dominant key per slot, merge equal neighbours.
function blocks(segs: Seg[], zoom: number, keyOf: (s: Seg) => string): Block[] {
  type V = { secs: number; docs: Map<string, number>; category: string; productivity: number | null };
  const slots = new Map<number, Map<string, V>>();
  for (const s of segs) {
    let t = s.start, left = s.secs;
    while (left > 0.5) {
      const i = Math.floor(t / zoom);
      const take = Math.min(left, ((i + 1) * zoom - t) * 60);
      const k = keyOf(s);
      const slot = slots.get(i) ?? new Map<string, V>();
      const v = slot.get(k) ?? { secs: 0, docs: new Map(), category: s.category, productivity: s.productivity };
      v.secs += take;
      if (s.document) v.docs.set(s.document, (v.docs.get(s.document) ?? 0) + take);
      slot.set(k, v);
      slots.set(i, slot);
      t += take / 60;
      left -= take;
    }
  }
  const minSecs = Math.min(60, zoom * 6);
  const out: (Block & { docs: Map<string, number> })[] = [];
  for (const i of [...slots.keys()].sort((a, b) => a - b)) {
    const slot = slots.get(i)!;
    const total = [...slot.values()].reduce((a, v) => a + v.secs, 0);
    if (total < minSecs) continue;
    const [key, v] = [...slot.entries()].sort((a, b) => b[1].secs - a[1].secs)[0];
    const last = out[out.length - 1];
    if (last && last.key === key && last.end === i * zoom) {
      last.end = (i + 1) * zoom;
      last.minutes += v.secs / 60;
      for (const [d, x] of v.docs) last.docs.set(d, (last.docs.get(d) ?? 0) + x);
    } else {
      out.push({ start: i * zoom, end: (i + 1) * zoom, key, minutes: v.secs / 60, doc: "", category: v.category, productivity: v.productivity, docs: new Map(v.docs) });
    }
  }
  return out.map(({ docs, ...b }) => ({ ...b, doc: [...docs.entries()].sort((a, c) => c[1] - a[1])[0]?.[0] ?? "" }));
}

type Item = { start: number; end: number; color: string; head: string; sub?: string; detail?: string; tip: string };

function Column({ title, items, range, className = "" }: { title: string; range: [number, number]; items: Item[]; className?: string }) {
  return (
    <div className={`min-w-0 flex-1 border-l border-base-300 ${className}`}>
      <div className="label-xs sticky top-0 z-10 border-b border-base-300 bg-base-100 px-2 py-1.5">{title}</div>
      <div className="relative my-2" style={{
        height: (range[1] - range[0]) * PX_PER_MIN,
        backgroundImage: `repeating-linear-gradient(to bottom, #2f343c 0 1px, transparent 1px ${60 * PX_PER_MIN}px)`,
      }}>
        {items.map((b, i) => {
          const h = (b.end - b.start) * PX_PER_MIN - 2;
          return (
            <div key={i} title={b.tip}
              className="absolute inset-x-1 overflow-hidden border-l-[3px] px-1.5 py-0.5 text-[11px] leading-tight text-white"
              style={{ top: (b.start - range[0]) * PX_PER_MIN + 1, height: Math.max(h, 3), borderColor: b.color, background: `${b.color}2e` }}>
              {h >= 14 && <div className="truncate font-medium">{b.head}</div>}
              {h >= 28 && b.sub && <div className="num truncate text-[10px] text-[#abb3bf]">{b.sub}</div>}
              {h >= 44 && b.detail && (
                <div className="overflow-hidden text-[#c5cbd3]" style={{ display: "-webkit-box", WebkitBoxOrient: "vertical", WebkitLineClamp: Math.max(1, Math.floor((h - 32) / 14)) }}>{b.detail}</div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

export default function DayView() {
  const sp = useSearchParams();
  const router = useRouter();
  const today = new Date().toLocaleDateString("sv-SE");
  const date = sp.get("date") ?? today;
  const zoom = Number(sp.get("zoom") ?? 15);
  const source = sp.get("source") ?? "auto";
  const [data, setData] = useState<DayData | null>(null);
  const [loading, setLoading] = useState(true);
  const [tab, setTab] = useState<"apps" | "phone" | "cats" | "ai">("apps"); // mobile: one column at a time
  const [dev] = useDevice();
  const f = useDoneToday(dev);
  const [phone, setPhone] = useState<Seg[]>([]);
  const withMac = dev !== "iphone", withPhone = dev !== "mac";
  const curTab = !withMac && tab === "apps" ? "phone" : !withPhone && tab === "phone" ? "apps" : tab;

  function go(p: Record<string, string | number>) {
    const u = new URLSearchParams({ date, zoom: String(zoom), source, ...Object.fromEntries(Object.entries(p).map(([k, v]) => [k, String(v)])) });
    setLoading(true);
    router.push(`/day?${u}`);
  }

  useEffect(() => {
    let alive = true;
    const load = () =>
      (CLOUD ? import("@/lib/cloud").then((m) => m.cloudDay(date, source) as Promise<DayData>) : fetch(`/api/day?${new URLSearchParams({ date, source })}`).then((r) => r.json())).then((d) => {
        if (alive) { setData(d); setLoading(false); }
      });
    load();
    const t = date === today ? setInterval(load, 60_000) : undefined; // live refresh for today
    return () => { alive = false; if (t) clearInterval(t); };
  }, [date, source, today]);

  // iPhone app sessions of the day (Biome, synced by iCloud).
  useEffect(() => {
    let alive = true;
    if (!withPhone) { setPhone([]); return; }
    runQuery<{ m: number; secs: number; activity: string; category: string | null; productivity: number | null }>("phone_day", { date })
      .then((rows) => { if (alive) setPhone(rows.map((r) => ({ start: Number(r.m), secs: Number(r.secs), activity: r.activity, document: "",
        category: r.category ?? "Sin categoría", productivity: r.productivity == null ? null : Number(r.productivity) }))); })
      .catch(() => alive && setPhone([]));
    return () => { alive = false; };
  }, [date, withPhone]);

  const view = useMemo(() => {
    if (!data) return null;
    const mac = withMac ? data.segments : [];
    const segs = [...mac, ...(withPhone ? phone : [])];
    const apps = blocks(mac, zoom, (s) => s.activity);
    const phoneBlocks = blocks(withPhone ? phone : [], zoom, (s) => s.activity);
    const cats = blocks(segs, zoom, (s) => s.category);
    const labelColor = new Map(data.labels.map((l) => [l.name, l.color]));
    const entries = data.entries.map((e) => ({ ...e, s: toMin(e.start), e: toMin(e.end) }));
    const all = [...apps.map((b) => [b.start, b.end]), ...phoneBlocks.map((b) => [b.start, b.end]), ...entries.map((e) => [e.s, e.e])];
    const range: [number, number] = all.length
      ? [Math.floor(Math.min(...all.map((x) => x[0])) / 60) * 60, Math.ceil(Math.max(...all.map((x) => x[1])) / 60) * 60]
      : [9 * 60, 18 * 60];
    const totalMin = segs.reduce((a, s) => a + s.secs, 0) / 60;
    const macMin = mac.reduce((a, s) => a + s.secs, 0) / 60;
    const byCat = new Map<string, { min: number; productivity: number | null }>();
    for (const s of segs) {
      const v = byCat.get(s.category) ?? { min: 0, productivity: s.productivity };
      v.min += s.secs / 60;
      byCat.set(s.category, v);
    }
    const topCats = [...byCat.entries()].map(([c, v]) => ({ category: c, ...v, color: catColor(c, v.productivity), score: scoreOf(c, v.productivity) }))
      .sort((a, b) => b.min - a.min);
    const share = (t: (s: number) => boolean) => topCats.filter((c) => t(c.score)).reduce((a, c) => a + c.min, 0);
    const first = segs.length ? Math.min(...segs.map((s) => s.start)) : null;
    const last = segs.length ? Math.max(...segs.map((s) => s.start + s.secs / 60)) : null;
    return { apps, phoneBlocks, cats, entries, labelColor, range, totalMin, macMin, phoneMin: totalMin - macMin, topCats,
      good: share((s) => s > 0), bad: share((s) => s < 0), first, last, empty: segs.length === 0 };
  }, [data, zoom, phone, withMac, withPhone]);

  const weekday = new Date(`${date}T12:00:00`).toLocaleDateString("es-ES", { weekday: "short", day: "numeric", month: "short", year: "numeric" });

  const colApps = view && (
    withMac && <Column key="apps" title={withPhone ? "Mac · apps y webs" : "Apps y webs"} range={view.range} className={curTab === "apps" ? "" : "hidden md:block"} items={view.apps.map((b) => ({
      start: b.start, end: b.end, color: catColor(b.category, b.productivity),
      head: `${b.key} · ${fmtMin(b.minutes)}`, sub: `${hhmm(b.start)}–${hhmm(b.end)} · ${b.category}`, detail: b.doc,
      tip: `${b.key} (${b.category})\n${hhmm(b.start)}–${hhmm(b.end)} · ${fmtMin(b.minutes)}${b.doc ? `\n${b.doc}` : ""}`,
    }))} />
  );
  const colPhone = view && withPhone && (
    <Column key="phone" title="iPhone" range={view.range} className={curTab === "phone" ? "" : "hidden md:block"} items={view.phoneBlocks.map((b) => ({
      start: b.start, end: b.end, color: catColor(b.category, b.productivity),
      head: `${b.key} · ${fmtMin(b.minutes)}`, sub: `${hhmm(b.start)}–${hhmm(b.end)} · ${b.category}`,
      tip: `${b.key} (${b.category})\n${hhmm(b.start)}–${hhmm(b.end)} · ${fmtMin(b.minutes)}`,
    }))} />
  );
  const colCats = view && (
    <Column key="cats" title="Categorías" range={view.range} className={curTab === "cats" ? "" : "hidden md:block"} items={view.cats.map((b) => ({
      start: b.start, end: b.end, color: catColor(b.key, b.productivity),
      head: b.key, sub: `${fmtMin(b.minutes)} · ${hhmm(b.start)}–${hhmm(b.end)}`,
      tip: `${b.key}\n${hhmm(b.start)}–${hhmm(b.end)} · ${fmtMin(b.minutes)}`,
    }))} />
  );
  const colAi = view && (
    <Column key="ai" title="Entradas IA" range={view.range} className={curTab === "ai" ? "" : "hidden md:block"} items={view.entries.map((e) => ({
      start: e.s, end: e.e, color: view.labelColor.get(e.label ?? "") ?? "#738091",
      head: e.title, sub: `${e.label ?? ""} · ${e.start}–${e.end}`, detail: e.description,
      tip: `${e.title}\n${e.label ?? ""} · ${e.start}–${e.end}${e.description ? `\n${e.description}` : ""}`,
    }))} />
  );

  return (
    <>
      <PageHead kicker="Día" title={weekday.charAt(0).toUpperCase() + weekday.slice(1)}
        sub={`fuente: ${data?.source === "local" ? "tracker local (en vivo)" : "RescueTime (bloques de 5 min)"}${
          data && data.localMinutes > 0 && data.source !== "local" ? ` · ${data.localMinutes} min locales` : ""}`}>
        <div className="flex border border-base-300 bg-base-200">
          <button className="px-2.5 text-[#abb3bf] hover:text-white" onClick={() => go({ date: shift(date, -1) })}>‹</button>
          <input type="date" className="num w-[7.5rem] bg-transparent px-1 py-1 text-[11px] [color-scheme:dark]" value={date} max={today}
            onChange={(e) => e.target.value && go({ date: e.target.value })} />
          <button className="px-2.5 text-[#abb3bf] hover:text-white disabled:opacity-30" disabled={date >= today} onClick={() => go({ date: shift(date, 1) })}>›</button>
        </div>
        <button className="num border border-base-300 bg-base-200 px-2.5 py-1 text-[11px] text-[#abb3bf] hover:text-white" onClick={() => go({ date: today })}>HOY</button>
        <Seg value={zoom} onChange={(z) => go({ zoom: z })} options={ZOOMS.map((z) => ({ value: z, label: `${z}m` }))} />
        <Seg value={source} onChange={(s) => go({ source: s })} options={[
          { value: "auto", label: "AUTO" }, { value: "local", label: "LOCAL" }, { value: "rescuetime", label: "RT" },
        ]} />
      </PageHead>

      {loading && <Loading />}

      {view && (
        <div className="grid grid-cols-2 gap-px border border-base-300 bg-base-300 sm:grid-cols-4">
          {[
            <Kpi key="a" label="Activo" value={fmtMin(view.totalMin)}
              hint={[date === today && f < 1 && view.totalMin > 0 ? `proyección ≈ ${fmtMin(view.totalMin / f)}` : "",
                withMac && withPhone && view.phoneMin > 0 ? `Mac ${fmtMin(view.macMin)} · iPhone ${fmtMin(view.phoneMin)}` : ""].filter(Boolean).join(" · ") || undefined} />,
            <Kpi key="g" label="Productivo" value={fmtMin(view.good)} tone={SCORE[2].color}
              hint={view.totalMin ? `${Math.round((100 * view.good) / view.totalMin)}%` : undefined} />,
            <Kpi key="b" label="Distracción" value={fmtMin(view.bad)} tone={SCORE[-2].color}
              hint={view.totalMin ? `${Math.round((100 * view.bad) / view.totalMin)}%` : undefined} />,
            <Kpi key="r" label="Primera → última" value={view.first == null ? "–" : `${hhmm(view.first)}–${hhmm(view.last!)}`} tone="#738091" />,
          ].map((k, i) => <div key={i} className="bg-base-100">{k}</div>)}
        </div>
      )}

      {view && view.topCats.length > 0 && (
        <Panel title="Reparto del día" right={<ScoreLegend />}>
          <div className="flex h-3 w-full overflow-hidden">
            {view.topCats.map((c) => <div key={c.category} title={`${c.category} · ${fmtMin(c.min)}`} style={{ width: `${(100 * c.min) / view.totalMin}%`, background: c.color }} />)}
          </div>
          <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1">
            {view.topCats.slice(0, 8).map((c) => (
              <span key={c.category} className="flex items-center gap-1.5 text-[11px] text-[#c5cbd3]">
                <Dot color={c.color} />{c.category} <span className="num text-[#8f99a8]">{fmtMin(c.min)}</span>
              </span>
            ))}
          </div>
        </Panel>
      )}

      <section className={`border border-base-300 bg-base-100 ${loading ? "opacity-60" : ""}`}>
        <div className="flex border-b border-base-300 md:hidden">
          {([["apps", "Mac"], ["phone", "iPhone"], ["cats", "Categorías"], ["ai", "IA"]] as const)
            .filter(([k]) => (k !== "apps" || withMac) && (k !== "phone" || withPhone)).map(([k, l]) => (
            <button key={k} onClick={() => setTab(k)}
              className={`flex-1 border-b-2 py-1.5 text-[11px] ${curTab === k ? "border-primary text-white" : "border-transparent text-[#8f99a8]"}`}>{l}</button>
          ))}
        </div>
        {view && data && view.empty && view.entries.length === 0 ? (
          <div className="p-10 text-center text-[#8f99a8]">Sin actividad registrada este día.</div>
        ) : view && data ? (
          <div className="flex max-h-[75vh] overflow-auto">
            <div className="w-11 shrink-0">
              <div className="label-xs sticky top-0 z-10 border-b border-base-300 bg-base-100 py-1.5">&nbsp;</div>
              <div className="relative my-2" style={{ height: (view.range[1] - view.range[0]) * PX_PER_MIN }}>
                {Array.from({ length: (view.range[1] - view.range[0]) / 60 + 1 }, (_, i) => (
                  <div key={i} className="num absolute right-1.5 -translate-y-1/2 text-[10px] text-[#5f6b7c]" style={{ top: i * 60 * PX_PER_MIN }}>
                    {hhmm(view.range[0] + i * 60)}
                  </div>
                ))}
              </div>
            </div>
            {colApps}{colPhone}{colCats}{colAi}
          </div>
        ) : (
          <div className="p-10" />
        )}
      </section>
      {data && view && view.entries.length === 0 && data.segments.length > 0 && (
        <p className="label-xs">Sin entradas de IA para este día · <code className="normal-case">uv run scripts/entries.py --date {date}</code></p>
      )}
      {data?.entriesUpdated && <p className="label-xs">Entradas actualizadas: {data.entriesUpdated}</p>}
    </>
  );
}
