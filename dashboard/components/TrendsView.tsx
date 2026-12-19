"use client";

import { useEffect, useMemo, useState } from "react";
import { Area, AreaChart, CartesianGrid, Line, LineChart, ReferenceArea, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { expandCats, runQuery, type CatRow } from "@/lib/client";
import { type Gran } from "@/lib/queries";
import { catColor, fmtH, SCORE, SCORES, scoreOf } from "@/lib/semantics";
import { AXIS, CategoryFilter, GRID, Loading, PageHead, Panel, Seg, TOOLTIP } from "./ui";
import { useDevice } from "@/lib/device";
import { bucketEnd, progress, useDoneToday } from "@/lib/projection";

type TRow = { bucket: string; category: string; hours: number; days: number; per_day: number };
type Metric = "perday" | "hours" | "share";
type Range = "30d" | "90d" | "12m" | "3y" | "5y" | "all";

const MES = ["ene", "feb", "mar", "abr", "may", "jun", "jul", "ago", "sep", "oct", "nov", "dic"];
const RANGES: Record<Gran, Range[]> = {
  day: ["30d", "90d", "12m"], week: ["90d", "12m", "3y", "5y"], month: ["12m", "3y", "5y", "all"],
  quarter: ["3y", "5y", "all"], year: ["all"],
};
const RANGE_LABEL: Record<Range, string> = { "30d": "30D", "90d": "90D", "12m": "12M", "3y": "3A", "5y": "5A", all: "TODO" };
const GRAN_LABEL: Record<Gran, string> = { day: "DÍA", week: "SEMANA", month: "MES", quarter: "TRIM.", year: "AÑO" };

function fromDate(r: Range) {
  if (r === "all") return "2000-01-01";
  const d = new Date();
  if (r.endsWith("d")) d.setDate(d.getDate() - Number(r.slice(0, -1)));
  else if (r === "12m") d.setFullYear(d.getFullYear() - 1);
  else d.setFullYear(d.getFullYear() - Number(r.slice(0, -1)));
  return d.toLocaleDateString("sv-SE");
}

function fmtBucket(b: string, g: Gran) {
  const [y, m, d] = b.split("-").map(Number);
  if (g === "year") return String(y);
  if (g === "quarter") return `T${Math.floor((m - 1) / 3) + 1} ${y}`;
  if (g === "month") return `${MES[m - 1]} ${y}`;
  return `${g === "week" ? "sem. " : ""}${d} ${MES[m - 1]} ${String(y).slice(2)}`;
}

export default function TrendsView() {
  const [gran, setGran] = useState<Gran>("month");
  const [range, setRange] = useState<Range>("all");
  const [metric, setMetric] = useState<Metric>("perday");
  const [group, setGroup] = useState<"score" | "category">("category");
  const [filter, setFilter] = useState<string[]>([]);
  const [catList, setCatList] = useState<CatRow[]>([]);
  const [rows, setRows] = useState<TRow[] | null>(null);
  const [loading, setLoading] = useState(true);

  const [dev] = useDevice();
  const f = useDoneToday(dev);
  useEffect(() => { runQuery<CatRow>("categories", { dev }).then(setCatList); }, [dev]);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    runQuery<TRow>("trends", { g: gran, from: fromDate(range), to: "2100-01-01", dev }).then((r) => {
      if (alive) {
        setRows(r.map((x) => ({ bucket: String(x.bucket), category: String(x.category ?? "Unknown"), hours: Number(x.hours), days: Number(x.days), per_day: Number(x.per_day) })));
        setLoading(false);
      }
    });
    return () => { alive = false; };
  }, [gran, range, dev]);

  function chooseGran(g: Gran) {
    setGran(g);
    if (!RANGES[g].includes(range)) setRange(RANGES[g][RANGES[g].length - 1]);
  }

  const prodOf = useMemo(() => new Map(catList.map((c) => [c.category, c.productivity])), [catList]);
  const selected = useMemo(() => new Set(expandCats(filter, catList)), [filter, catList]);

  const model = useMemo(() => {
    const raw = rows ?? [];
    const buckets = [...new Set(raw.map((r) => r.bucket))].sort();
    // Period in progress: project the last bucket to its end (totals by elapsed time, per day by today's share of a typical day).
    const lastB = buckets.at(-1);
    const prog = lastB ? progress(lastB, bucketEnd(lastB, gran), f) : null;
    const projB = prog ? lastB : null;
    const all = raw.map((r) => r.bucket !== projB ? r : {
      ...r,
      hours: (r.hours * prog!.n) / Math.max(0.1, prog!.done),
      per_day: r.days >= 1 ? (r.per_day * r.days) / Math.max(0.1, r.days - 1 + f) : r.per_day,
    });
    const lbl = (b: string) => fmtBucket(b, gran) + (b === projB ? " · proyección" : "");
    const days = new Map<string, number>(), total = new Map<string, number>();
    for (const r of all) { days.set(r.bucket, r.days); total.set(r.bucket, (total.get(r.bucket) ?? 0) + r.per_day); }
    const keep = (c: string) => selected.size === 0 || selected.has(c);
    const keyOf = (c: string) => (group === "score" ? `s${scoreOf(c, prodOf.get(c))}` : c);
    // Series keys, good first.
    const catHours = new Map<string, number>();
    for (const r of all) if (keep(r.category)) catHours.set(r.category, (catHours.get(r.category) ?? 0) + r.hours);
    const cats = [...catHours.entries()].map(([c, h]) => ({ category: c, hours: h }))
      .sort((a, b) => scoreOf(b.category, prodOf.get(b.category)) - scoreOf(a.category, prodOf.get(a.category)) || b.hours - a.hours);
    const keys = group === "score"
      ? SCORES.filter((s) => cats.some((c) => scoreOf(c.category, prodOf.get(c.category)) === s)).map((s) => ({ key: `s${s}`, name: SCORE[s].label, color: SCORE[s].color }))
      : cats.map((c) => ({ key: c.category, name: c.category, color: catColor(c.category, prodOf.get(c.category)) }));
    // per_day: each device averaged over its own days with data, then summed (the iPhone has only recent data).
    const val = (b: string, h: number, p: number) => (metric === "hours" ? h : metric === "perday" ? p : (100 * p) / Math.max(1e-9, total.get(b) ?? 1));
    const byB = new Map<string, Record<string, number | string>>(
      buckets.map((b) => [b, { bucket: b, label: lbl(b), ...Object.fromEntries(keys.map((k) => [k.key, 0])) }]));
    for (const r of all) {
      if (!keep(r.category)) continue;
      const o = byB.get(r.bucket)!;
      const k = keyOf(r.category);
      o[k] = Number(o[k]) + val(r.bucket, r.hours, r.per_day);
    }
    const data = [...byB.values()].map((o) => {
      for (const k of keys) o[k.key] = Math.round(Number(o[k.key]) * 100) / 100;
      return o;
    });
    // Good vs bad share per bucket (always over every category).
    const gb = new Map<string, { g: number; bad: number }>();
    const cell = new Map<string, number>();
    for (const r of all) {
      const s = scoreOf(r.category, prodOf.get(r.category));
      const v = gb.get(r.bucket) ?? { g: 0, bad: 0 };
      if (s > 0) v.g += r.per_day; else if (s < 0) v.bad += r.per_day;
      gb.set(r.bucket, v);
      cell.set(`${r.bucket}|${r.category}`, r.per_day);
    }
    const share = buckets.map((b) => {
      const t = Math.max(1e-9, total.get(b) ?? 1), v = gb.get(b) ?? { g: 0, bad: 0 };
      return { label: lbl(b), good: Math.round((100 * v.g) / t), bad: Math.round((100 * v.bad) / t) };
    });
    // Small multiples: hours per day for each category, last bucket vs. the average of the range.
    const multiples = cats.map((c) => {
      const series = buckets.map((b) => ({ b, label: lbl(b), v: cell.get(`${b}|${c.category}`) ?? 0 }));
      // Average of the closed periods only, so the projection is compared with finished ones.
      const closed = projB ? series.slice(0, -1) : series;
      const avg = closed.reduce((a, s) => a + s.v, 0) / Math.max(1, closed.length);
      const prev = series.length > 1 ? series[series.length - 2].v : avg;
      const last = series.at(-1)?.v ?? 0;
      return { ...c, series, avg, last, prev, score: scoreOf(c.category, prodOf.get(c.category)), color: catColor(c.category, prodOf.get(c.category)) };
    });
    const projFrom = projB && buckets.length > 1 ? fmtBucket(buckets[buckets.length - 2], gran) : null;
    return { data, keys, share, multiples, projected: !!projB, projFrom, projTo: projB ? lbl(projB) : null };
  }, [rows, selected, group, metric, gran, prodOf, f]);

  const unit = metric === "share" ? "%" : "h";
  const fmt = (v: number) => (metric === "share" ? `${Math.round(v)}%` : fmtH(v));

  return (
    <>
      <PageHead kicker="Tendencias" title={metric === "perday" ? "Horas por día activo" : metric === "hours" ? "Horas totales" : "Reparto del tiempo"}
        sub={`por ${GRAN_LABEL[gran].toLowerCase()} · ${range === "all" ? "todo el histórico" : `últimos ${RANGE_LABEL[range]}`}`}>
        <Seg value={gran} onChange={chooseGran} options={(Object.keys(GRAN_LABEL) as Gran[]).map((g) => ({ value: g, label: GRAN_LABEL[g] }))} />
        <Seg value={range} onChange={setRange} options={RANGES[gran].map((r) => ({ value: r, label: RANGE_LABEL[r] }))} />
      </PageHead>

      <Panel title="Filtros" right={
        <div className="flex flex-wrap gap-2">
          <Seg value={metric} onChange={setMetric} options={[{ value: "perday", label: "H/DÍA" }, { value: "hours", label: "TOTAL" }, { value: "share", label: "%" }]} />
          <Seg value={group} onChange={setGroup} options={[{ value: "category", label: "CATEGORÍA" }, { value: "score", label: "BUENO/MALO" }]} />
        </div>}>
        <CategoryFilter value={filter} onChange={setFilter}
          categories={catList.map((c) => ({ category: c.category, color: catColor(c.category, c.productivity) }))} />
      </Panel>

      {loading && <Loading />}

      <div className={`space-y-4 ${loading ? "opacity-60" : ""}`}>
        <Panel title="Evolución por categoría" right={
          <div className="flex max-w-full flex-wrap gap-x-3 gap-y-1">
            {model.keys.slice(0, 14).map((k) => (
              <span key={k.key} className="label-xs flex items-center gap-1.5 !normal-case !tracking-normal"><span className="h-2 w-2" style={{ background: k.color }} />{k.name}</span>
            ))}
          </div>}>
          <ResponsiveContainer width="100%" height={320}>
            <AreaChart data={model.data}>
              <CartesianGrid {...GRID} />
              <XAxis dataKey="label" minTickGap={30} {...AXIS} />
              <YAxis unit={unit} width={40} {...AXIS} domain={metric === "share" ? [0, 100] : undefined} />
              <Tooltip {...TOOLTIP} formatter={(v) => fmt(Number(v))} itemSorter={(i) => -Number(i.value)} />
              {model.projFrom && <ReferenceArea x1={model.projFrom} x2={model.projTo!} fill="#ffffff" fillOpacity={0.05} stroke="#5f6b7c" strokeDasharray="3 3"
                label={{ value: "PROY.", position: "insideTopRight", fill: "#8f99a8", fontSize: 10 }} />}
              {model.keys.map((k) => (
                <Area key={k.key} dataKey={k.key} name={k.name} stackId="a" stroke={k.color} strokeWidth={1}
                  fill={k.color} fillOpacity={0.55} type="monotone" isAnimationActive={false} />
              ))}
            </AreaChart>
          </ResponsiveContainer>
        </Panel>

        <Panel title="Productivo vs distracción · % del tiempo">
          <ResponsiveContainer width="100%" height={200}>
            <LineChart data={model.share}>
              <CartesianGrid {...GRID} />
              <XAxis dataKey="label" minTickGap={30} {...AXIS} />
              <YAxis unit="%" width={40} domain={[0, 100]} {...AXIS} />
              <ReferenceLine y={50} stroke="#383e47" />
              <Tooltip {...TOOLTIP} formatter={(v) => `${v}%`} />
              {model.projFrom && <ReferenceArea x1={model.projFrom} x2={model.projTo!} fill="#ffffff" fillOpacity={0.05} stroke="#5f6b7c" strokeDasharray="3 3" />}
              <Line dataKey="good" name="Productivo" stroke={SCORE[2].color} strokeWidth={2} dot={false} type="monotone" isAnimationActive={false} />
              <Line dataKey="bad" name="Distracción" stroke={SCORE[-2].color} strokeWidth={2} dot={false} type="monotone" isAnimationActive={false} />
            </LineChart>
          </ResponsiveContainer>
        </Panel>

        <Panel title="Cada categoría · horas por día" right={<span className="label-xs">{model.projected ? "periodo en curso (proyección) vs media" : "último periodo vs media"}</span>}>
          <div className="grid border-l border-t border-[#2f343c] sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
            {model.multiples.map((m) => {
              const delta = m.last - m.avg;
              const good = m.score > 0 ? delta >= 0 : m.score < 0 ? delta <= 0 : true;
              const tone = Math.abs(delta) < 0.05 || m.score === 0 ? "#8f99a8" : good ? SCORE[2].color : SCORE[-2].color;
              return (
                <div key={m.category} className="border-b border-r border-[#2f343c] p-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="flex min-w-0 items-center gap-1.5 text-[12px]"><span className="h-2 w-2 shrink-0" style={{ background: m.color }} />
                      <span className="truncate">{m.category}</span></span>
                    <span className="num text-[11px]" style={{ color: tone }}>{delta >= 0 ? "▲" : "▼"} {fmtH(Math.abs(delta))}</span>
                  </div>
                  <div className="num flex items-baseline gap-2">
                    <span className="text-lg font-semibold text-white">{model.projected && "~"}{fmtH(m.last)}</span>
                    {model.projected && <span className="text-[10px] text-[#8f99a8]">proy.</span>}
                    <span className="text-[10px] text-[#8f99a8]">media {fmtH(m.avg)}</span>
                  </div>
                  <ResponsiveContainer width="100%" height={40}>
                    <AreaChart data={m.series}>
                      <YAxis hide domain={[0, "dataMax"]} />
                      <Tooltip cursor={{ stroke: "#5f6b7c", strokeDasharray: "2 2" }} wrapperStyle={{ zIndex: 20, outline: "none" }}
                        allowEscapeViewBox={{ x: false, y: true }} isAnimationActive={false}
                        content={({ active, payload }) => active && payload?.length ? (
                          <div className="border border-[#383e47] bg-[#111418] px-2 py-1 text-[11px] shadow-lg">
                            <div className="text-[#8f99a8]">{String(payload[0].payload.label)}</div>
                            <div className="num font-semibold text-white">{fmtH(Number(payload[0].value))}<span className="font-normal text-[#8f99a8]"> /día</span></div>
                          </div>) : null} />
                      <Area dataKey="v" activeDot={{ r: 3, fill: m.color, stroke: "#111418" }} stroke={m.color} fill={m.color} fillOpacity={0.2} strokeWidth={1.25} dot={false} type="monotone" isAnimationActive={false} />
                    </AreaChart>
                  </ResponsiveContainer>
                </div>
              );
            })}
          </div>
        </Panel>
      </div>
    </>
  );
}
