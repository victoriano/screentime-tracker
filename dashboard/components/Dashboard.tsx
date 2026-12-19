"use client";

import { useRouter } from "next/navigation";
import { useEffect, useMemo, useState } from "react";
import {
  Bar, BarChart, CartesianGrid, ComposedChart, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis,
} from "recharts";
import { CLOUD } from "@/lib/client";
import { catColor, fmtH, pulseColor, SCORE, SCORES, scoreOf, type Score } from "@/lib/semantics";
import { AXIS, Dot, GRID, Kpi, Loading, MacIcon, PageHead, Panel, PhoneIcon, ScoreLegend, Seg, TOOLTIP } from "./ui";
import { DEVICE_COLOR, DEVICE_LABEL, useDevice } from "@/lib/device";
import PhonePanels from "./PhonePanels";
import { bucketEnd, progress, projTotal, todayIso, useDoneToday } from "@/lib/projection";

type Row = Record<string, number | string | null>;
type Stats = {
  summary: Row; daily: Row[]; categories: Row[]; top: Row[]; heatmap: Row[];
  yearly: Row[]; monthly: Row[]; range: Row; search: Row[]; devices: Row[];
};

const DOW = ["", "Lun", "Mar", "Mié", "Jue", "Vie", "Sáb", "Dom"];
const MONTHS = ["Ene", "Feb", "Mar", "Abr", "May", "Jun", "Jul", "Ago", "Sep", "Oct", "Nov", "Dic"];

const weekStart = (d: string) => {
  const t = new Date(`${d}T12:00:00`);
  t.setDate(t.getDate() - ((t.getDay() + 6) % 7));
  return t.toLocaleDateString("sv-SE");
};

export default function Dashboard() {
  const thisYear = new Date().getFullYear();
  const [preset, setPreset] = useState<string>(String(thisYear));
  const [from, setFrom] = useState(`${thisYear}-01-01`);
  const [to, setTo] = useState(`${thisYear + 1}-01-01`);
  const [q, setQ] = useState("");
  const [qApplied, setQApplied] = useState("");
  const [data, setData] = useState<Stats | null>(null);
  const [loading, setLoading] = useState(true);
  const router = useRouter();
  const [dev] = useDevice();
  const [colorBy, setColorBy] = useState<"score" | "dev">("score");
  const f = useDoneToday(dev);
  const today = todayIso();

  useEffect(() => {
    let alive = true;
    const u = new URLSearchParams({ from, to, q: qApplied, dev });
    (CLOUD ? import("@/lib/cloud").then((m) => m.cloudStats(u) as Promise<Stats>) : fetch(`/api/stats?${u}`).then((r) => r.json()))
      .then((d) => { if (alive) { setData(d); setLoading(false); } });
    return () => { alive = false; };
  }, [from, to, qApplied, dev]);

  const years = useMemo(() => (data?.yearly ?? []).map((y) => Number(y.year)), [data]);

  function choose(p: string) {
    if (!p) return;
    setLoading(true);
    setPreset(p);
    if (p === "all") { setFrom("2000-01-01"); setTo("2100-01-01"); return; }
    if (p === "30d" || p === "90d") {
      const d = new Date(Date.now() - (p === "30d" ? 30 : 90) * 864e5);
      setFrom(d.toLocaleDateString("sv-SE")); setTo("2100-01-01"); return;
    }
    setFrom(`${p}-01-01`); setTo(`${Number(p) + 1}-01-01`);
  }

  // Daily (or weekly, for long ranges) hours stacked by semantic score.
  const daily = useMemo(() => {
    const rows = data?.daily ?? [];
    const days = new Set(rows.map((r) => String(r.day)));
    const weekly = days.size > 200;
    const m = new Map<string, Record<string, number | string>>();
    for (const r of rows) {
      const k = weekly ? weekStart(String(r.day)) : String(r.day);
      const o = m.get(k) ?? { day: k, ...Object.fromEntries(SCORES.map((s) => [`s${s}`, 0])) };
      const s = scoreOf(String(r.category), null);
      o[`s${s}`] = Number(o[`s${s}`]) + Number(r.hours);
      m.set(k, o);
    }
    // Days a bucket counts: 7 for a past week; the current week only counts its elapsed days (today by its share of a typical day).
    const wk = weekStart(today), curWeekDays = (Date.parse(today) - Date.parse(wk)) / 864e5 + f;
    const div = (k: string) => (!weekly ? 1 : k === wk ? curWeekDays : 7);
    for (const o of m.values()) for (const s of SCORES) o[`s${s}`] = Number(o[`s${s}`]) / div(String(o.day));
    for (const o of m.values()) for (const s of SCORES) o[`s${s}`] = Math.round(Number(o[`s${s}`]) * 100) / 100;
    // Today: the rest of the day as a translucent "projection" segment.
    const proj = (o: Record<string, number | string>, keys: string[]) => {
      if (weekly || o.day !== today || f >= 1) return;
      const t = keys.reduce((a, k) => a + Number(o[k] ?? 0), 0);
      o.proj = Math.round(t * (1 / f - 1) * 100) / 100;
    };
    for (const o of m.values()) proj(o, SCORES.map((s) => `s${s}`));
    const dm = new Map<string, { day: string; mac: number; iphone: number }>();
    for (const r of data?.devices ?? []) {
      const k = weekly ? weekStart(String(r.day)) : String(r.day);
      const o = dm.get(k) ?? { day: k, mac: 0, iphone: 0 };
      o[r.dev === "iphone" ? "iphone" : "mac"] += Number(r.hours) / div(k);
      dm.set(k, o);
    }
    const devRows = [...dm.values()].map((o) => ({ ...o, mac: Math.round(o.mac * 100) / 100, iphone: Math.round(o.iphone * 100) / 100 }) as Record<string, number | string>);
    for (const o of devRows) proj(o, ["mac", "iphone"]);
    return { rows: [...m.values()], devRows, weekly };
  }, [data, f, today]);

  // Mac vs iPhone: total hours, days with data and hours per day of each device, plus a daily series.
  const devs = useMemo(() => {
    const rows = data?.devices ?? [];
    const tot = { mac: { h: 0, days: new Set<string>() }, iphone: { h: 0, days: new Set<string>() } };
    const byDay = new Map<string, { day: string; mac: number; iphone: number }>();
    for (const r of rows) {
      const d = r.dev === "iphone" ? "iphone" : "mac";
      tot[d].h += Number(r.hours); tot[d].days.add(String(r.day));
      const o = byDay.get(String(r.day)) ?? { day: String(r.day), mac: 0, iphone: 0 };
      o[d] = Math.round((o[d] + Number(r.hours)) * 100) / 100;
      byDay.set(String(r.day), o);
    }
    // Share of an average day: each device's hours per day over its own days with data (iPhone data is recent only).
    const pdMac = tot.mac.h / Math.max(1, tot.mac.days.size), pdPhone = tot.iphone.h / Math.max(1, tot.iphone.days.size);
    const sum = pdMac + pdPhone || 1;
    const both = [...byDay.values()].filter((o) => o.mac > 0 && o.iphone > 0).length;
    return {
      mac: { h: tot.mac.h, perDay: pdMac, share: pdMac / sum, days: tot.mac.days.size },
      iphone: { h: tot.iphone.h, perDay: pdPhone, share: pdPhone / sum, days: tot.iphone.days.size, since: [...tot.iphone.days].sort()[0] },
      rows: [...byDay.values()], both,
    };
  }, [data]);

  const cats = useMemo(() => {
    const rows = (data?.categories ?? []).map((r) => ({
      category: String(r.category), hours: Number(r.hours), pd: Number(r.per_day ?? 0),
      score: scoreOf(String(r.category), r.productivity == null ? null : Number(r.productivity)),
      color: catColor(String(r.category), r.productivity == null ? null : Number(r.productivity)),
    }));
    // Shares use hours of an average day (per device, then added), so a device with few days weighs what it really weighs.
    const total = rows.reduce((a, r) => a + r.pd, 0) || 1;
    const share = (t: (s: Score) => boolean) => rows.filter((r) => t(r.score)).reduce((a, r) => a + r.pd, 0) / total;
    return { rows, total, good: share((s) => s > 0), neutral: share((s) => s === 0), bad: share((s) => s < 0) };
  }, [data]);

  const yoy = useMemo(() => {
    const rows: Row[] = MONTHS.map((m) => ({ month: m }));
    for (const r of data?.monthly ?? []) rows[Number(r.month) - 1][String(r.year)] = r.hours;
    // Current month: dashed projection to the end of the month, from last month's real value.
    const y = today.slice(0, 4), mi = Number(today.slice(5, 7)) - 1, ms = `${today.slice(0, 7)}-01`;
    const p = progress(ms, bucketEnd(ms, "month"), f), cur = rows[mi][y];
    if (p && cur != null) {
      rows[mi][`${y}p`] = Math.round(projTotal(Number(cur), p) * 10) / 10;
      if (mi > 0 && rows[mi - 1][y] != null) rows[mi - 1][`${y}p`] = rows[mi - 1][y];
    }
    return rows;
  }, [data, f, today]);

  // Current year: the rest of the year, projected, stacked on top of its bar.
  const yearly = useMemo(() => (data?.yearly ?? []).map((r) => {
    const y = String(r.year), p = progress(`${y}-01-01`, `${Number(y) + 1}-01-01`, f);
    return p ? { ...r, proj: Math.round(projTotal(Number(r.hours), p) - Number(r.hours)) } : r;
  }), [data, f]);

  // KPI: projected total for a year preset that is still in progress.
  const projYear = useMemo(() => {
    const p = /^\d{4}$/.test(preset) ? progress(from, to, f) : null;
    return p && data ? projTotal(Number(data.summary.hours ?? 0), p) : null;
  }, [preset, from, to, f, data]);

  const heat = useMemo(() => {
    const m = new Map<string, Row>();
    for (const r of data?.heatmap ?? []) m.set(`${r.dow}-${r.hour}`, r);
    const max = Math.max(1, ...(data?.heatmap ?? []).map((r) => Number(r.minutes)));
    return { m, max };
  }, [data]);

  const label = preset === "all" ? "Todo el histórico" : preset === "30d" ? "Últimos 30 días" : preset === "90d" ? "Últimos 90 días" : `Año ${preset}`;
  const pulse = Number(data?.summary?.pulse ?? 0);

  return (
    <>
      <PageHead kicker={`Resumen · ${DEVICE_LABEL[dev]}`} title={label}
        sub={`${data?.range?.first ?? "…"} → ${data?.range?.last ?? "…"} · ${dev === "mac" ? "RescueTime + tracker local" : dev === "iphone" ? "iPhone vía iCloud" : "Mac (RescueTime + tracker local) + iPhone (iCloud)"}`}>
        <Seg value={preset} onChange={choose} options={[
          { value: "30d", label: "30D" }, { value: "90d", label: "90D" },
          ...years.slice(-4).map((y) => ({ value: String(y), label: String(y) })), { value: "all", label: "TODO" },
        ]} />
        <select className="select select-xs num w-24 border-base-300 bg-base-200" value={years.includes(Number(preset)) ? preset : ""}
          onChange={(e) => choose(e.target.value)}>
          <option value="">Año…</option>
          {years.map((y) => <option key={y} value={y}>{y}</option>)}
        </select>
      </PageHead>

      {loading && <Loading />}

      {data && (
        <div className={`space-y-4 ${loading ? "opacity-60" : ""}`}>
          <div className="grid grid-cols-2 gap-px border border-base-300 bg-base-300 sm:grid-cols-3 lg:grid-cols-6">
            {[
              <Kpi key="h" label="Horas" value={Math.round(Number(data.summary.hours ?? 0)).toLocaleString("es-ES")} unit="h"
                hint={projYear ? `proyección ≈ ${Math.round(projYear).toLocaleString("es-ES")}h` : undefined} />,
              <Kpi key="d" label="Días con datos" value={data.summary.days}
                hint={dev === "all" && data.summary.phone_days ? `Mac ${data.summary.mac_days ?? 0} · iPhone ${data.summary.phone_days}` : undefined} />,
              <Kpi key="m" label="Media / día" value={fmtH(Number(data.summary.per_day ?? 0))}
                hint={dev === "all" && devs.iphone.h > 0 ? `Mac ${fmtH(devs.mac.perDay)} + iPhone ${fmtH(devs.iphone.perDay)}` : undefined} />,
              <Kpi key="p" label="Pulse" value={data.summary.pulse ?? "–"} unit="/100" tone={pulseColor(pulse)} />,
              <Kpi key="g" label="Productivo" value={Math.round(cats.good * 100)} unit="%" tone={SCORE[2].color}
                hint={`${fmtH(cats.good * cats.total)} / día`} />,
              <Kpi key="b" label="Distracción" value={Math.round(cats.bad * 100)} unit="%" tone={SCORE[-2].color}
                hint={`${fmtH(cats.bad * cats.total)} / día`} />,
            ].map((k, i) => <div key={i} className="bg-base-100">{k}</div>)}
          </div>

          {dev === "all" && devs.iphone.h > 0 && (
            <section className="border border-base-300 bg-base-100 px-3 py-2.5">
              <div className="flex h-2.5 w-full overflow-hidden">
                <div style={{ width: `${devs.mac.share * 100}%`, background: DEVICE_COLOR.mac }} />
                <div style={{ width: `${devs.iphone.share * 100}%`, background: DEVICE_COLOR.iphone }} />
              </div>
              <div className="num mt-2 flex flex-wrap gap-x-6 gap-y-1 text-[12px]">
                <span className="flex items-center gap-1.5 whitespace-nowrap" style={{ color: DEVICE_COLOR.mac }}><MacIcon />
                  <span className="text-white">Mac</span> {fmtH(devs.mac.perDay)}/día · {Math.round(devs.mac.share * 100)}%
                  <span className="text-[#8f99a8]">· {Math.round(devs.mac.h).toLocaleString("es-ES")}h en {devs.mac.days} días</span></span>
                <span className="flex items-center gap-1.5 whitespace-nowrap" style={{ color: DEVICE_COLOR.iphone }}><PhoneIcon />
                  <span className="text-white">iPhone</span> {fmtH(devs.iphone.perDay)}/día · {Math.round(devs.iphone.share * 100)}%
                  <span className="text-[#8f99a8]">· {Math.round(devs.iphone.h).toLocaleString("es-ES")}h en {devs.iphone.days} días<span className="hidden sm:inline"> (desde {devs.iphone.since})</span></span></span>
              </div>
            </section>
          )}

          <Panel title={daily.weekly ? "Horas por día · media semanal" : "Horas por día"}
            right={<div className="flex flex-wrap items-center justify-end gap-x-3 gap-y-1">
              {dev === "all" && <Seg value={colorBy} onChange={setColorBy} options={[{ value: "score", label: "PULSE" }, { value: "dev", label: "EQUIPO" }]} />}
              {colorBy === "dev" && dev === "all"
                ? <span className="label-xs flex gap-3"><span className="flex items-center gap-1.5"><Dot color={DEVICE_COLOR.mac} />Mac</span><span className="flex items-center gap-1.5"><Dot color={DEVICE_COLOR.iphone} />iPhone</span></span>
                : <ScoreLegend />}
            </div>}>
            <ResponsiveContainer width="100%" height={240}>
              <BarChart data={colorBy === "dev" && dev === "all" ? daily.devRows : daily.rows} className="cursor-pointer" barCategoryGap={1}
                onClick={(e) => { const d = (e as { activeLabel?: string } | null)?.activeLabel; if (d) router.push(`/day?date=${d}`); }}>
                <CartesianGrid {...GRID} />
                <XAxis dataKey="day" minTickGap={40} {...AXIS} />
                <YAxis unit="h" width={36} {...AXIS} />
                <Tooltip {...TOOLTIP} formatter={(v) => fmtH(Number(v))} />
                {colorBy === "dev" && dev === "all"
                  ? (["mac", "iphone"] as const).map((d) => <Bar key={d} dataKey={d} name={DEVICE_LABEL[d]} stackId="a" fill={DEVICE_COLOR[d]} isAnimationActive={false} />)
                  : [...SCORES].reverse().map((s) => (
                    <Bar key={s} dataKey={`s${s}`} name={SCORE[s].label} stackId="a" fill={SCORE[s].color} isAnimationActive={false} />
                  ))}
                <Bar dataKey="proj" name="Proyección resto del día" stackId="a" fill="#ffffff" fillOpacity={0.12} stroke="#8f99a8" strokeDasharray="2 2" isAnimationActive={false} />
              </BarChart>
            </ResponsiveContainer>
            <p className="label-xs mt-1">Clic en una barra para abrir ese día{daily.weekly ? " · la semana en curso cuenta solo sus días transcurridos" : " · hoy, en gris, la proyección del resto del día"}</p>
          </Panel>

          <div className="grid gap-4 lg:grid-cols-5">
            <Panel title="Categorías" className="lg:col-span-3" right={dev === "all" ? <span className="label-xs">% de un día medio</span> : undefined}>
              <div className="mb-3 flex h-2.5 w-full overflow-hidden">
                <div style={{ width: `${cats.good * 100}%`, background: SCORE[2].color }} />
                <div style={{ width: `${cats.neutral * 100}%`, background: SCORE[0].color }} />
                <div style={{ width: `${cats.bad * 100}%`, background: SCORE[-2].color }} />
              </div>
              <div className="space-y-1">
                {cats.rows.map((c) => (
                  <div key={c.category} className="grid grid-cols-[minmax(0,9rem)_1fr_auto] items-center gap-2 sm:grid-cols-[13rem_1fr_7rem]">
                    <span className="flex min-w-0 items-center gap-2"><Dot color={c.color} />
                      <span className="truncate text-[12px]">{c.category}</span></span>
                    <div className="h-3 bg-base-200">
                      <div className="h-full" style={{ width: `${(100 * c.pd) / (Math.max(...cats.rows.map((x) => x.pd)) || 1)}%`, background: c.color, opacity: 0.85 }} />
                    </div>
                    <span className="num text-right text-[11px] text-[#abb3bf]">
                      {Math.round(c.hours).toLocaleString("es-ES")}h <span className="text-[#5f6b7c]">{Math.round((100 * c.pd) / cats.total)}%</span>
                    </span>
                  </div>
                ))}
              </div>
            </Panel>

            <Panel title="Hora × día de la semana" className="lg:col-span-2"
              right={<span className="label-xs">color = pulse · intensidad = uso</span>}>
              <div className="overflow-x-auto">
                <div className="grid min-w-[300px] grid-cols-[2rem_repeat(24,minmax(0,1fr))] gap-px">
                  <span />
                  {Array.from({ length: 24 }, (_, h) => <span key={h} className="num text-center text-[8px] text-[#5f6b7c]">{h % 3 === 0 ? h : ""}</span>)}
                  {[1, 2, 3, 4, 5, 6, 7].map((d) => [
                    <span key={`l${d}`} className="label-xs !text-[9px] leading-5">{DOW[d]}</span>,
                    ...Array.from({ length: 24 }, (_, h) => {
                      const r = heat.m.get(`${d}-${h}`);
                      const v = r ? Number(r.minutes) : 0;
                      return <span key={`${d}-${h}`} title={`${DOW[d]} ${h}:00 · ${v} min · pulse ${r?.pulse ?? "–"}`}
                        className="h-5 bg-base-200" style={v ? { background: pulseColor(Number(r?.pulse ?? 50)), opacity: 0.15 + (0.85 * v) / heat.max } : undefined} />;
                    }),
                  ])}
                </div>
              </div>
            </Panel>
          </div>

          {dev !== "mac" && <PhonePanels from={from} to={to} />}

          <Panel title="Apps y webs más usadas" bodyClass="p-0">
            <div className="max-h-[420px] overflow-auto">
              <table className="w-full text-[12px]">
                <thead className="sticky top-0 bg-base-100">
                  <tr className="label-xs text-left">
                    <th className="w-8 px-3 py-1.5 font-normal">#</th><th className="py-1.5 font-normal">Actividad</th>
                    <th className="hidden py-1.5 font-normal sm:table-cell">Categoría</th>
                    <th className="px-3 py-1.5 text-right font-normal">Horas</th><th className="hidden w-1/4 pr-3 md:table-cell" />
                  </tr>
                </thead>
                <tbody>
                  {data.top.map((r, i) => {
                    const max = Number(data.top[0]?.hours) || 1;
                    const color = catColor(String(r.category), Number(r.productivity));
                    return (
                      <tr key={String(r.activity)} className="border-t border-[#2f343c] hover:bg-[#252a31]">
                        <td className="num px-3 py-1 text-[#5f6b7c]">{String(i + 1).padStart(2, "0")}</td>
                        <td className="max-w-[12rem] truncate py-1 font-medium text-white sm:max-w-none">
                          <span className="mr-2 inline-block h-2 w-2 sm:hidden" style={{ background: color }} />{r.activity}
                          {dev === "all" && (
                            <span className="ml-2 inline-flex translate-y-0.5 gap-0.5 text-[#5f6b7c]" title={`Mac ${Math.round(Number(r.hours) - Number(r.phone ?? 0))}h · iPhone ${Math.round(Number(r.phone ?? 0))}h`}>
                              {Number(r.hours) - Number(r.phone ?? 0) >= 0.05 && <span style={{ color: DEVICE_COLOR.mac }}><MacIcon size={11} /></span>}
                              {Number(r.phone ?? 0) > 0 && <span style={{ color: DEVICE_COLOR.iphone }}><PhoneIcon size={11} /></span>}
                            </span>
                          )}
                        </td>
                        <td className="hidden py-1 sm:table-cell"><span className="flex items-center gap-1.5 text-[#abb3bf]"><Dot color={color} size={7} />{r.category}</span></td>
                        <td className="num px-3 py-1 text-right">{Math.round(Number(r.hours)).toLocaleString("es-ES")}</td>
                        <td className="hidden pr-3 md:table-cell"><div className="h-1.5" style={{ width: `${(100 * Number(r.hours)) / max}%`, background: color }} /></td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </Panel>

          <div className="grid gap-4 lg:grid-cols-2">
            <Panel title="Año a año · horas por mes">
              <ResponsiveContainer width="100%" height={240}>
                <LineChart data={yoy}>
                  <CartesianGrid {...GRID} />
                  <XAxis dataKey="month" {...AXIS} /><YAxis unit="h" width={40} {...AXIS} />
                  <Tooltip {...TOOLTIP} formatter={(v, n) => [`${Math.round(Number(v))}h`, String(n).endsWith("p") ? `${String(n).slice(0, -1)} proyección` : n]} />
                  {years.map((y, i) => {
                    const last = y === years[years.length - 1], prev = y === years[years.length - 2];
                    return <Line key={y} dataKey={String(y)} dot={false} isAnimationActive={false}
                      strokeWidth={last ? 2.5 : prev ? 1.75 : 1}
                      stroke={last ? "#4c90f0" : prev ? "#ec9a3c" : `rgba(143,153,168,${0.15 + (0.45 * i) / Math.max(1, years.length)})`} />;
                  })}
                  {yoy.some((r) => r[`${today.slice(0, 4)}p`] != null) && <Line dataKey={`${today.slice(0, 4)}p`} dot={{ r: 2.5, fill: "#4c90f0" }} isAnimationActive={false}
                    stroke="#4c90f0" strokeWidth={2} strokeDasharray="4 3" connectNulls />}
                </LineChart>
              </ResponsiveContainer>
              <div className="label-xs mt-1 flex gap-3">
                <span className="flex items-center gap-1.5"><Dot color="#4c90f0" />{years.at(-1)}</span>
                <span className="flex items-center gap-1.5"><Dot color="#ec9a3c" />{years.at(-2)}</span>
                <span className="flex items-center gap-1.5"><Dot color="#5f6b7c" />años anteriores</span>
                <span className="flex items-center gap-1.5"><span className="w-3 border-t-2 border-dashed border-[#4c90f0]" />proyección mes en curso</span>
              </div>
            </Panel>

            <Panel title="Por año · horas y pulse">
              <ResponsiveContainer width="100%" height={240}>
                <ComposedChart data={yearly}>
                  <CartesianGrid {...GRID} />
                  <XAxis dataKey="year" {...AXIS} />
                  <YAxis yAxisId="h" unit="h" width={44} {...AXIS} />
                  <YAxis yAxisId="p" orientation="right" domain={[0, 100]} width={28} {...AXIS} />
                  <Tooltip {...TOOLTIP} />
                  <Bar yAxisId="h" dataKey="hours" name="Horas" stackId="h" fill="#2d72d2" isAnimationActive={false} />
                  <Bar yAxisId="h" dataKey="proj" name="Proyección resto del año" stackId="h" fill="#2d72d2" fillOpacity={0.25} stroke="#4c90f0" strokeDasharray="3 3" isAnimationActive={false} />
                  <Line yAxisId="p" dataKey="pulse" name="Pulse" stroke="#32a467" strokeWidth={2} dot={{ r: 2, fill: "#32a467" }} isAnimationActive={false} />
                </ComposedChart>
              </ResponsiveContainer>
            </Panel>
          </div>

          <Panel title="Buscar en títulos y webs">
            <form className="flex max-w-xl" onSubmit={(e) => { e.preventDefault(); setLoading(true); setQApplied(q); }}>
              <input className="input input-sm flex-1 border-base-300 bg-base-200" placeholder="github, figma, youtube…" value={q} onChange={(e) => setQ(e.target.value)} />
              <button className="btn btn-sm btn-primary">Buscar</button>
            </form>
            {data.search.length > 0 && (
              <div className="mt-3 overflow-x-auto">
                <table className="w-full text-[12px]">
                  <thead><tr className="label-xs text-left"><th className="py-1 font-normal">Actividad</th><th className="font-normal">Documento / título</th>
                    <th className="text-right font-normal">Horas</th><th className="hidden pl-3 font-normal sm:table-cell">Desde</th><th className="hidden pl-3 font-normal sm:table-cell">Hasta</th></tr></thead>
                  <tbody>
                    {data.search.map((r, i) => (
                      <tr key={i} className="border-t border-[#2f343c]"><td className="py-1 pr-3">{r.activity}</td><td className="max-w-xs truncate text-[#abb3bf] sm:max-w-xl">{r.document}</td>
                        <td className="num text-right">{r.hours}</td><td className="num hidden pl-3 text-[#8f99a8] sm:table-cell">{r.first}</td><td className="num hidden pl-3 text-[#8f99a8] sm:table-cell">{r.last}</td></tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Panel>
        </div>
      )}
    </>
  );
}
