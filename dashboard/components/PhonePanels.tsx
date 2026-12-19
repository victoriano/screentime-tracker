"use client";
// iPhone: time per app, opens and unlocks, from the Biome app-focus events that iCloud syncs to the Mac
// (scripts/iphone_import.py -> scripts/build_db.py -> iphone_sessions.parquet).

import { useEffect, useMemo, useState } from "react";
import { Bar, BarChart, CartesianGrid, ComposedChart, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { runQuery } from "@/lib/client";
import { catColor, fmtH, SCORE } from "@/lib/semantics";
import { AXIS, Dot, GRID, Kpi, Panel, PhoneIcon, TOOLTIP } from "./ui";

type Daily = { day: string; hours: number; opens: number; unlocks: number; pauses: number; good: number | null; bad: number | null; first: string | null; last: string | null };
type AppRow = { app: string; category: string; productivity: number; hours: number; opens: number; secs_per_open: number | null; days: number };
type OpenRow = { day: string; app: string; opens: number; minutes: number };
type HourRow = { hour: number; app: string; opens: number; minutes: number };

const WATCH = ["X", "Instagram", "WhatsApp", "Telegram", "LinkedIn", "YouTube", "Reddit", "Threads"];
const PALETTE = ["#e76a6e", "#d1629b", "#4fb37a", "#4c90f0", "#68c1ee", "#f0b726", "#ec9a3c", "#9d79d6", "#2ec4b6", "#c5cbd3"];
const MES = ["ene", "feb", "mar", "abr", "may", "jun", "jul", "ago", "sep", "oct", "nov", "dic"];
const DOW = ["dom", "lun", "mar", "mié", "jue", "vie", "sáb"];

const iso = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const dayLabel = (s: string) => { const [y, m, d] = s.split("-").map(Number); return `${DOW[new Date(y, m - 1, d).getDay()]} ${d} ${MES[m - 1]}`; };
const short = (s: string) => { const [, m, d] = s.split("-").map(Number); return `${d} ${MES[m - 1]}`; };
const fmtSecs = (s: number | null) => (s == null ? "—" : s < 60 ? `${Math.round(s)} s` : `${Math.floor(s / 60)} min ${String(Math.round(s % 60)).padStart(2, "0")} s`);
const num = (v: unknown) => (v == null ? 0 : Number(v));

/** iPhone-only panels (opens, hours of the day, apps) shown inside the Summary when the device filter includes the iPhone. */
export default function PhonePanels({ from, to }: { from: string; to: string }) {
  const [daily, setDaily] = useState<Daily[] | null>(null);
  const [apps, setApps] = useState<AppRow[]>([]);
  const [picked, setPicked] = useState<string[] | null>(null);
  const [opens, setOpens] = useState<OpenRow[]>([]);
  const [hours, setHours] = useState<HourRow[]>([]);
  const [loading, setLoading] = useState(true);

  const params = useMemo(() => ({ from, to }), [from, to]);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    Promise.all([runQuery<Daily>("phone_daily", params), runQuery<AppRow>("phone_apps", params)]).then(([d, a]) => {
      if (!alive) return;
      setDaily(d.map((r) => ({ ...r, hours: num(r.hours), opens: num(r.opens), unlocks: num(r.unlocks), pauses: num(r.pauses) })));
      setApps(a.map((r) => ({ ...r, hours: num(r.hours), opens: num(r.opens), days: num(r.days), secs_per_open: r.secs_per_open == null ? null : num(r.secs_per_open) })));
      setLoading(false);
    });
    return () => { alive = false; };
  }, [params]);

  // Apps to follow: the usual distractions that appear in the data, unless the user picked others.
  const shown = useMemo(() => picked ?? WATCH.filter((w) => apps.some((a) => a.app === w)).slice(0, 6), [picked, apps]);
  const color = useMemo(() => new Map(shown.map((a, i) => [a, PALETTE[i % PALETTE.length]])), [shown]);

  useEffect(() => {
    let alive = true;
    const p = { ...params, apps: shown.join("|") };
    Promise.all([shown.length ? runQuery<OpenRow>("phone_opens", p) : Promise.resolve([]), runQuery<HourRow>("phone_hours", p)]).then(([o, h]) => {
      if (alive) { setOpens(o); setHours(h); }
    });
    return () => { alive = false; };
  }, [params, shown]);

  const days = daily ?? [];
  const n = Math.max(1, days.length);
  const sum = (k: keyof Daily) => days.reduce((a, d) => a + num(d[k]), 0);
  const totalH = sum("hours");
  const good = totalH ? days.reduce((a, d) => a + num(d.good) * d.hours, 0) / totalH : 0;
  const bad = totalH ? days.reduce((a, d) => a + num(d.bad) * d.hours, 0) / totalH : 0;

  const opensByDay = useMemo(() => {
    const m = new Map<string, Record<string, number | string>>(days.map((d) => [d.day, { day: d.day, label: dayLabel(d.day) }]));
    for (const r of opens) {
      const row = m.get(String(r.day));
      if (row) { row[r.app] = num(r.opens); row[`${r.app}__m`] = num(r.minutes); }
    }
    return [...m.values()].map((row) => { for (const a of shown) row[a] ??= 0; return row; });
  }, [days, opens, shown]);

  const byHour = useMemo(() => {
    const rows = Array.from({ length: 24 }, (_, h) => ({ hour: h, label: `${String(h).padStart(2, "0")}h`, unlocks: 0 } as Record<string, number | string>));
    for (const r of hours) {
      const row = rows[num(r.hour)];
      if (r.app === "__unlock") row.unlocks = num(r.opens);
      else if (shown.includes(r.app)) row[r.app] = num(r.opens);
    }
    return rows;
  }, [hours, shown]);

  const toggle = (a: string) => setPicked((p) => { const cur = p ?? shown; return cur.includes(a) ? cur.filter((x) => x !== a) : [...cur, a].slice(-10); });
  const top = apps.slice(0, 40);
  const since = days[0]?.day;

  return (
    <>
      <div className="flex items-center gap-2 pt-2">
        <PhoneIcon size={15} />
        <h2 className="text-sm font-semibold text-white">iPhone</h2>
        <span className="num text-[11px] text-[#8f99a8]">{since ? `desde ${dayLabel(since)} · aperturas y apps` : loading ? "cargando…" : "sin datos del iPhone en este periodo"}</span>
        <span className="h-px flex-1 bg-base-300" />
      </div>

      <div className={`space-y-4 ${loading ? "opacity-60" : ""}`}>
        <section className="grid grid-cols-2 gap-px border border-base-300 bg-base-300 sm:grid-cols-3 lg:grid-cols-6">
          {[
            <Kpi key="h" label="Horas / día" value={fmtH(totalH / n)} hint={`${fmtH(totalH)} en ${days.length} días`} />,
            <Kpi key="o" label="Aperturas / día" value={Math.round(sum("opens") / n)} tone="#68c1ee" hint="apps abiertas" />,
            <Kpi key="u" label="Pantalla bloqueada / día" value={Math.round(sum("unlocks") / n)} tone="#9d79d6" hint="aprox., veces que se ve" />,
            <Kpi key="p" label="Pausas one sec / día" value={Math.round(sum("pauses") / n)} tone="#f0b726" hint="veces que salta one sec" />,
            <Kpi key="g" label="Productivo" value={Math.round(good)} unit="%" tone={SCORE[2].color} />,
            <Kpi key="b" label="Distracción" value={Math.round(bad)} unit="%" tone={SCORE[-2].color} hint="redes, vídeo, noticias, compras" />,
          ].map((k, i) => <div key={i} className="bg-base-100">{k}</div>)}
        </section>

        <Panel title="Aperturas por app" right={<span className="label-xs">toca una app de la tabla para añadirla</span>}>
          <div className="mb-2 flex flex-wrap gap-1.5">
            {shown.map((a) => (
              <button key={a} onClick={() => toggle(a)} className="num flex items-center gap-1.5 border border-base-300 px-2 py-0.5 text-[11px] hover:border-[#5f6b7c]">
                <Dot color={color.get(a)!} />{a}<span className="text-[#8f99a8]">×</span>
              </button>
            ))}
          </div>
          <ResponsiveContainer width="100%" height={240}>
            <LineChart data={opensByDay}>
              <CartesianGrid {...GRID} />
              <XAxis dataKey="day" tickFormatter={short} minTickGap={20} {...AXIS} />
              <YAxis width={30} allowDecimals={false} {...AXIS} />
              <Tooltip {...TOOLTIP} labelFormatter={(_, p) => String(p?.[0]?.payload?.label ?? "")} itemSorter={(i) => -Number(i.value)}
                formatter={(v, name, item) => `${v} · ${Math.round(Number((item?.payload as Record<string, number>)?.[`${String(name)}__m`] ?? 0))} min`} />
              {shown.map((a) => <Line key={a} dataKey={a} name={a} stroke={color.get(a)} strokeWidth={2} dot={false} type="monotone" isAnimationActive={false} />)}
            </LineChart>
          </ResponsiveContainer>
        </Panel>

        <Panel title="A qué hora · aperturas por día (media)">
          <ResponsiveContainer width="100%" height={220}>
            <ComposedChart data={byHour}>
              <CartesianGrid {...GRID} />
              <XAxis dataKey="label" interval={2} {...AXIS} />
              <YAxis width={30} {...AXIS} />
              <Tooltip {...TOOLTIP} itemSorter={(i) => -Number(i.value)} formatter={(v) => Number(v).toFixed(1)} />
              {shown.map((a) => <Bar key={a} dataKey={a} name={a} stackId="o" fill={color.get(a)} isAnimationActive={false} />)}
              <Line dataKey="unlocks" name="Pantalla bloqueada" stroke="#9d79d6" strokeWidth={1.5} strokeDasharray="3 3" dot={false} isAnimationActive={false} />
            </ComposedChart>
          </ResponsiveContainer>
        </Panel>

        <Panel title="Apps" bodyClass="p-0" right={<span className="label-xs">{apps.length} apps</span>}>
          <div className="overflow-x-auto">
            <table className="num w-full whitespace-nowrap text-[12px]">
              <thead>
                <tr className="label-xs border-b border-base-300 text-left">
                  <th className="px-3 py-2 font-normal">App</th>
                  <th className="px-2 py-2 text-right font-normal">Horas</th>
                  <th className="hidden px-2 py-2 text-right font-normal sm:table-cell">Min/día</th>
                  <th className="px-2 py-2 text-right font-normal">Aperturas</th>
                  <th className="px-2 py-2 text-right font-normal">Al día</th>
                  <th className="hidden px-3 py-2 text-right font-normal sm:table-cell">Por apertura</th>
                </tr>
              </thead>
              <tbody>
                {top.map((a) => {
                  const on = shown.includes(a.app);
                  return (
                    <tr key={a.app} onClick={() => toggle(a.app)} className={`cursor-pointer border-b border-[#2f343c] hover:bg-base-200 ${on ? "bg-base-200" : ""}`}>
                      <td className="px-3 py-1.5">
                        <span className="flex items-center gap-2 font-sans">
                          <Dot color={catColor(a.category, a.productivity)} />
                          <span className="max-w-[9rem] truncate text-white">{a.app}</span>
                          <span className="hidden truncate text-[11px] text-[#8f99a8] md:inline">{a.category}</span>
                          {on && <span className="h-1.5 w-1.5 shrink-0" style={{ background: color.get(a.app) }} />}
                        </span>
                      </td>
                      <td className="px-2 py-1.5 text-right">{fmtH(a.hours)}</td>
                      <td className="hidden px-2 py-1.5 text-right sm:table-cell">{Math.round((a.hours * 60) / n)}</td>
                      <td className="px-2 py-1.5 text-right">{a.opens}</td>
                      <td className="px-2 py-1.5 text-right">{(a.opens / n).toFixed(1)}</td>
                      <td className="hidden px-3 py-1.5 text-right sm:table-cell">{fmtSecs(a.secs_per_open)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </Panel>

        <p className="label-xs !normal-case !tracking-normal">
          Fuente: el registro de apps que el iPhone sincroniza con este Mac por iCloud (Tiempo de uso, compartir entre dispositivos). Apple
          guarda unas 4 semanas; el Mac lo archiva cada día para no perder historia. «Pantalla bloqueada» es aproximado: cuenta las veces que aparece la pantalla de bloqueo.
        </p>
      </div>
    </>
  );
}
