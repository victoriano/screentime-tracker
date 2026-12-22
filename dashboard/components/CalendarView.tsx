"use client";

import { useRouter } from "next/navigation";
import { useEffect, useMemo, useState } from "react";
import { expandCats, runQuery, type CatRow } from "@/lib/client";
import { catColor, fmtH, GROUPS, pulseColor, SCORE, type Group } from "@/lib/semantics";
import { CategoryFilter, Dot, Kpi, Loading, PageHead, Panel, Seg } from "./ui";
import { useDevice } from "@/lib/device";
import { bucketEnd, progress, projTotal, useDoneToday } from "@/lib/projection";
import WeekView from "./WeekView";

type DayRow = { day: string; hours: number; pulse: number | null; phone: number };

const MONTHS = ["Enero", "Febrero", "Marzo", "Abril", "Mayo", "Junio", "Julio", "Agosto", "Septiembre", "Octubre", "Noviembre", "Diciembre"];
const DOW = ["L", "M", "X", "J", "V", "S", "D"];
const iso = (d: Date) => d.toLocaleDateString("sv-SE");

function quantile(xs: number[], q: number) {
  if (!xs.length) return 1;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(q * s.length))] || 1;
}

export default function CalendarView() {
  const router = useRouter();
  const [dev] = useDevice();
  const thisYear = new Date().getFullYear();
  const [year, setYear] = useState(thisYear);
  const [scope, setScope] = useState<"week" | "year" | "all">("week");
  const [mode, setMode] = useState<"hours" | "pulse">("hours");
  const [filter, setFilter] = useState<string[]>([]);
  const [years, setYears] = useState<number[]>([]);
  const [catList, setCatList] = useState<CatRow[]>([]);
  const [rows, setRows] = useState<DayRow[] | null>(null);
  const [loading, setLoading] = useState(true);
  const f = useDoneToday(dev);
  // "Xh → ~Yh" for a period [start, end) still in progress.
  const projOf = (h: number, start: string, end: string) => { const p = progress(start, end, f); return p ? projTotal(h, p) : null; };

  useEffect(() => {
    runQuery<{ year: number }>("years", { dev }).then((r) => setYears(r.map((x) => Number(x.year))));
    runQuery<CatRow>("categories", { dev }).then(setCatList);
  }, [dev]);

  const cats = useMemo(() => expandCats(filter, catList), [filter, catList]);

  useEffect(() => {
    let alive = true;
    if (scope === "week") return;
    setLoading(true);
    const range = scope === "all" ? { from: "2000-01-01", to: "2100-01-01" } : { from: `${year}-01-01`, to: `${year + 1}-01-01` };
    runQuery<DayRow>("calendar", { ...range, cats: cats.join("|"), dev }).then((r) => {
      if (alive) { setRows(r.map((x) => ({ day: String(x.day), hours: Number(x.hours), pulse: x.pulse == null ? null : Number(x.pulse), phone: Number(x.phone ?? 0) }))); setLoading(false); }
    });
    return () => { alive = false; };
  }, [year, scope, cats, dev]);

  const base = useMemo(() => {
    if (filter.length === 1 && filter[0].startsWith("@")) return GROUPS[filter[0].slice(1) as Group].color;
    if (filter.length === 1) return catColor(filter[0], catList.find((c) => c.category === filter[0])?.productivity);
    return "#2d72d2";
  }, [filter, catList]);

  const stats = useMemo(() => {
    const m = new Map((rows ?? []).map((r) => [r.day, r]));
    const hs = (rows ?? []).map((r) => r.hours).filter((h) => h > 0);
    const total = hs.reduce((a, b) => a + b, 0);
    const max = (rows ?? []).reduce<DayRow | null>((a, r) => (!a || r.hours > a.hours ? r : a), null);
    const scale = quantile(hs, 0.95);
    const dow = Array.from({ length: 7 }, () => ({ h: 0, n: 0 }));
    for (const r of rows ?? []) { const d = (new Date(`${r.day}T12:00:00`).getDay() + 6) % 7; dow[d].h += r.hours; dow[d].n++; }
    // Each device is averaged over its own days with data, then added (iPhone history is much shorter).
    const ph = (rows ?? []).map((r) => r.phone).filter((h) => h > 0);
    const mh = (rows ?? []).map((r) => r.hours - r.phone).filter((h) => h > 0);
    const avg = (a: number[]) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);
    const mean = avg(mh) + avg(ph);
    return { m, total, days: hs.length, mean, macDays: mh.length, phoneDays: ph.length, max, scale, dow: dow.map((d) => (d.n ? d.h / d.n : 0)), over8: hs.filter((h) => h >= 8).length };
  }, [rows]);

  const cellStyle = (r: DayRow | undefined) => {
    if (!r || r.hours <= 0) return undefined;
    const a = Math.min(1, 0.12 + (0.88 * r.hours) / stats.scale);
    const color = mode === "pulse" && r.pulse != null ? pulseColor(r.pulse) : base;
    return { background: color, opacity: mode === "pulse" ? Math.max(0.35, a) : a };
  };
  const tip = (d: string, r?: DayRow) => `${d} · ${r ? fmtH(r.hours) : "sin datos"}${r?.pulse != null ? ` · pulse ${r.pulse}` : ""}`;
  const open = (d: string) => router.push(`/day?date=${d}`);
  const today = iso(new Date());

  return (
    <>
      <PageHead kicker="Calendario" title={scope === "week" ? "Semana" : scope === "all" ? "Todo el histórico" : `Año ${year}`}
        sub={scope === "week" ? "actividad por categoría, hora a hora" : filter.length ? `filtro: ${filter.map((f) => (f.startsWith("@") ? GROUPS[f.slice(1) as Group].label : f)).join(", ")}` : "todas las categorías"}>
        <Seg value={scope} onChange={setScope} options={[{ value: "week", label: "SEMANA" }, { value: "year", label: "AÑO" }, { value: "all", label: "HISTÓRICO" }]} />
        {scope === "year" && (
          <div className="flex border border-base-300 bg-base-200">
            <button className="px-2.5 text-[#abb3bf] hover:text-white disabled:opacity-30" disabled={!!years.length && year <= years[0]} onClick={() => setYear(year - 1)}>‹</button>
            <select className="num bg-transparent px-1 py-1 text-[11px]" value={year} onChange={(e) => setYear(Number(e.target.value))}>
              {(years.length ? years : [year]).map((y) => <option key={y} value={y} className="bg-base-200">{y}</option>)}
            </select>
            <button className="px-2.5 text-[#abb3bf] hover:text-white disabled:opacity-30" disabled={year >= thisYear} onClick={() => setYear(year + 1)}>›</button>
          </div>
        )}
        {scope !== "week" && <Seg value={mode} onChange={setMode} options={[{ value: "hours", label: "HORAS" }, { value: "pulse", label: "PRODUCTIVIDAD" }]} />}
      </PageHead>

      {scope === "week" ? <WeekView /> : <>

      <Panel title="Filtrar por categoría">
        <CategoryFilter value={filter} onChange={setFilter}
          categories={catList.map((c) => ({ category: c.category, color: catColor(c.category, c.productivity) }))} />
      </Panel>

      {loading && <Loading />}

      <div className="grid grid-cols-2 gap-px border border-base-300 bg-base-300 sm:grid-cols-5">
        {[
          <Kpi key="t" label="Horas" value={Math.round(stats.total).toLocaleString("es-ES")} unit="h" tone={base}
            hint={(() => { const y = scope === "year" ? projOf(stats.total, `${year}-01-01`, `${year + 1}-01-01`) : null; return y ? `proyección ≈ ${Math.round(y).toLocaleString("es-ES")}h` : undefined; })()} />,
          <Kpi key="d" label="Días con uso" value={stats.days} tone={base} />,
          <Kpi key="m" label="Media / día" value={fmtH(stats.mean)} hint={stats.phoneDays && stats.macDays ? `Mac ${stats.macDays} d · iPhone ${stats.phoneDays} d` : undefined} tone={base} />,
          <Kpi key="x" label="Día máximo" value={stats.max ? fmtH(stats.max.hours) : "–"} hint={stats.max?.day} tone={base} />,
          <Kpi key="o" label="Días ≥ 8h" value={stats.over8} tone={SCORE[-1].color} />,
        ].map((k, i) => <div key={i} className={`bg-base-100 ${i === 4 ? "col-span-2 sm:col-span-1" : ""}`}>{k}</div>)}
      </div>

      <div className={`space-y-4 ${loading ? "opacity-60" : ""}`}>
        {scope === "year" ? (
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
            {MONTHS.map((name, mi) => {
              const first = new Date(year, mi, 1);
              const n = new Date(year, mi + 1, 0).getDate();
              const pad = (first.getDay() + 6) % 7;
              const days = Array.from({ length: n }, (_, i) => iso(new Date(year, mi, i + 1)));
              const monthH = days.reduce((a, d) => a + (stats.m.get(d)?.hours ?? 0), 0);
              const monthP = projOf(monthH, days[0], bucketEnd(days[0], "month"));
              return (
                <Panel key={name} title={name} bodyClass="p-2"
                  right={<span className="num text-[11px] text-[#abb3bf]" title={monthP ? "proyección a fin de mes" : undefined}>{Math.round(monthH)}h{monthP && <span className="text-[#8f99a8]"> → ~{Math.round(monthP)}h</span>}</span>}>
                  <div className="grid grid-cols-7 gap-0.5">
                    {DOW.map((d) => <span key={d} className="label-xs text-center !text-[9px]">{d}</span>)}
                    {Array.from({ length: pad }, (_, i) => <span key={`p${i}`} />)}
                    {days.map((d, i) => {
                      const r = stats.m.get(d);
                      const st = cellStyle(r);
                      const strong = !!st && Number(st.opacity) > 0.55;
                      return (
                        <button key={d} title={tip(d, r)} onClick={() => open(d)} disabled={d > today}
                          className={`relative aspect-square min-h-8 bg-base-200 text-left hover:outline hover:outline-1 hover:outline-white disabled:opacity-40 ${d === today ? "outline outline-1 outline-primary" : ""}`}>
                          <span className="absolute inset-0" style={st} />
                          <span className={`num absolute left-1 top-0.5 text-[9px] ${strong ? "text-white/80" : "text-[#5f6b7c]"}`}>{i + 1}</span>
                          {r && r.hours >= 0.05 && (
                            <span className={`num absolute inset-x-0 bottom-0.5 text-center text-[10px] font-medium ${strong ? "text-white" : "text-[#c5cbd3]"}`}>
                              {r.hours >= 10 ? Math.round(r.hours) : r.hours.toFixed(1)}
                            </span>
                          )}
                        </button>
                      );
                    })}
                  </div>
                </Panel>
              );
            })}
          </div>
        ) : (
          <Panel title="Horas por día · todos los años" bodyClass="p-3 overflow-x-auto">
            <div className="min-w-[640px] space-y-2">
              {[...years].reverse().map((y) => {
                const start = new Date(y, 0, 1);
                const pad = (start.getDay() + 6) % 7;
                const n = (new Date(y + 1, 0, 1).getTime() - start.getTime()) / 864e5;
                const yearH = Array.from({ length: n }, (_, i) => stats.m.get(iso(new Date(y, 0, i + 1)))?.hours ?? 0).reduce((a, b) => a + b, 0);
                return (
                  <div key={y} className="flex items-start gap-2">
                    <div className="w-12 shrink-0 pt-0.5">
                      <button className="num text-[11px] text-white hover:text-primary" onClick={() => { setYear(y); setScope("year"); }}>{y}</button>
                      <div className="num text-[9px] text-[#8f99a8]">{Math.round(yearH)}h</div>
                      {(() => { const pY = projOf(yearH, `${y}-01-01`, `${y + 1}-01-01`); return pY ? <div className="num text-[9px] text-[#5f6b7c]" title="proyección a fin de año">~{Math.round(pY)}h</div> : null; })()}
                    </div>
                    <div className="grid flex-1 grid-flow-col grid-rows-7 gap-px" style={{ gridTemplateColumns: "repeat(54, minmax(0, 1fr))" }}>
                      {Array.from({ length: pad }, (_, i) => <span key={`p${i}`} />)}
                      {Array.from({ length: n }, (_, i) => {
                        const d = iso(new Date(y, 0, i + 1));
                        const r = stats.m.get(d);
                        return (
                          <button key={d} title={tip(d, r)} onClick={() => open(d)} className="relative aspect-square bg-base-200 hover:outline hover:outline-1 hover:outline-white">
                            <span className="absolute inset-0" style={cellStyle(r)} />
                          </button>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
            </div>
          </Panel>
        )}

        <div className="grid gap-4 md:grid-cols-2">
          <Panel title="Media por día de la semana">
            <div className="space-y-1">
              {DOW.map((d, i) => (
                <div key={d} className="grid grid-cols-[1.5rem_1fr_4rem] items-center gap-2">
                  <span className="label-xs">{["Lun", "Mar", "Mié", "Jue", "Vie", "Sáb", "Dom"][i]}</span>
                  <div className="h-3 bg-base-200"><div className="h-full" style={{ width: `${(100 * stats.dow[i]) / Math.max(0.01, ...stats.dow)}%`, background: base }} /></div>
                  <span className="num text-right text-[11px] text-[#abb3bf]">{fmtH(stats.dow[i])}</span>
                </div>
              ))}
            </div>
          </Panel>
          <Panel title="Leyenda">
            <div className="space-y-2 text-[11px] text-[#abb3bf]">
              <div className="flex items-center gap-2">
                <span className="label-xs w-20">Horas</span>
                {[0.15, 0.35, 0.55, 0.75, 1].map((a) => <span key={a} className="h-3 w-6" style={{ background: base, opacity: a }} />)}
                <span className="num">0 → {fmtH(stats.scale)}+</span>
              </div>
              <div className="flex items-center gap-2">
                <span className="label-xs w-20">Product.</span>
                {[90, 65, 50, 35, 10].map((p) => <span key={p} className="h-3 w-6" style={{ background: pulseColor(p) }} />)}
                <span>bueno → malo</span>
              </div>
              <p className="flex items-center gap-1.5"><Dot color="#2d72d2" size={7} />Clic en un día para abrir su vista detallada.</p>
            </div>
          </Panel>
        </div>
      </div>
      </>}
    </>
  );
}
