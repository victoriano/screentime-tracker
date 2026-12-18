"use client";

import { useEffect, useMemo, useState } from "react";
import {
  Bar, BarChart, CartesianGrid, Cell, Legend, Line, LineChart, Pie, PieChart, ResponsiveContainer, Tooltip, XAxis, YAxis,
} from "recharts";

type Row = Record<string, number | string | null>;
type Stats = {
  summary: Row; daily: Row[]; categories: Row[]; top: Row[]; heatmap: Row[];
  yearly: Row[]; monthly: Row[]; range: Row; search: Row[];
};

const PROD = [
  { key: "very_productive", label: "Muy productivo", color: "#0055c4" },
  { key: "productive", label: "Productivo", color: "#3e8fe8" },
  { key: "neutral", label: "Neutral", color: "#b7b7b7" },
  { key: "distracting", label: "Distrae", color: "#e8705e" },
  { key: "very_distracting", label: "Distrae mucho", color: "#d61800" },
];
const PALETTE = ["#0055c4", "#3e8fe8", "#7c5cff", "#00a389", "#f2a900", "#e8705e", "#d61800", "#8d6e63", "#607d8b", "#9c27b0", "#b7b7b7", "#2e7d32", "#ff7043"];
const DOW = ["", "Lun", "Mar", "Mié", "Jue", "Vie", "Sáb", "Dom"];
const MONTHS = ["Ene", "Feb", "Mar", "Abr", "May", "Jun", "Jul", "Ago", "Sep", "Oct", "Nov", "Dic"];

function prodColor(p: number) {
  return p >= 1.5 ? PROD[0].color : p >= 0.5 ? PROD[1].color : p > -0.5 ? PROD[2].color : p > -1.5 ? PROD[3].color : PROD[4].color;
}

export default function Dashboard() {
  const thisYear = new Date().getFullYear();
  const [preset, setPreset] = useState<string>(String(thisYear));
  const [from, setFrom] = useState(`${thisYear}-01-01`);
  const [to, setTo] = useState(`${thisYear + 1}-01-01`);
  const [q, setQ] = useState("");
  const [qApplied, setQApplied] = useState("");
  const [data, setData] = useState<Stats | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let alive = true;
    const u = new URLSearchParams({ from, to, q: qApplied });
    fetch(`/api/stats?${u}`).then((r) => r.json()).then((d) => { if (alive) { setData(d); setLoading(false); } });
    return () => { alive = false; };
  }, [from, to, qApplied]);

  const years = useMemo(() => (data?.yearly ?? []).map((y) => Number(y.year)), [data]);

  function choose(p: string) {
    if (!p) return;
    setLoading(true);
    setPreset(p);
    if (p === "all") { setFrom("2000-01-01"); setTo("2100-01-01"); return; }
    if (p === "30d") {
      const d = new Date(Date.now() - 30 * 864e5);
      setFrom(d.toISOString().slice(0, 10)); setTo("2100-01-01"); return;
    }
    setFrom(`${p}-01-01`); setTo(`${Number(p) + 1}-01-01`);
  }

  const yoy = useMemo(() => {
    const rows: Row[] = MONTHS.map((m) => ({ month: m }));
    for (const r of data?.monthly ?? []) rows[Number(r.month) - 1][String(r.year)] = r.hours;
    return rows;
  }, [data]);

  const heat = useMemo(() => {
    const m = new Map<string, Row>();
    for (const r of data?.heatmap ?? []) m.set(`${r.dow}-${r.hour}`, r);
    const max = Math.max(1, ...(data?.heatmap ?? []).map((r) => Number(r.minutes)));
    return { m, max };
  }, [data]);

  return (
    <main className="min-h-screen bg-base-200 p-6">
      <div className="mx-auto max-w-7xl space-y-6">
        <header className="flex flex-wrap items-end justify-between gap-4">
          <div>
            <h1 className="text-3xl font-bold">Mi tiempo frente al ordenador</h1>
            <p className="text-sm opacity-70">
              Datos de {data?.range?.first ?? "…"} a {data?.range?.last ?? "…"} · RescueTime + tracker local · todo en este Mac
            </p>
          </div>
          <div className="join">
            {["30d", ...years.slice(-5).map(String), "all"].map((p) => (
              <button key={p} className={`btn join-item btn-sm ${preset === p ? "btn-primary" : ""}`} onClick={() => choose(p)}>
                {p === "30d" ? "30 días" : p === "all" ? "Todo" : p}
              </button>
            ))}
            <select className="select select-sm join-item" value={years.includes(Number(preset)) ? preset : ""}
              onChange={(e) => choose(e.target.value)}>
              <option value="">Año…</option>
              {years.map((y) => <option key={y} value={y}>{y}</option>)}
            </select>
          </div>
        </header>

        {loading && <progress className="progress progress-primary w-full" />}

        {data && (
          <>
            <div className="stats w-full bg-base-100 shadow">
              <div className="stat"><div className="stat-title">Horas</div><div className="stat-value">{data.summary.hours ?? 0}</div></div>
              <div className="stat"><div className="stat-title">Días con datos</div><div className="stat-value">{data.summary.days}</div></div>
              <div className="stat"><div className="stat-title">Media por día</div><div className="stat-value">{data.summary.per_day ?? 0} h</div></div>
              <div className="stat"><div className="stat-title">Productivity pulse</div><div className="stat-value text-primary">{data.summary.pulse ?? "–"}</div></div>
            </div>

            <section className="card bg-base-100 shadow"><div className="card-body">
              <h2 className="card-title">Horas por día y productividad</h2>
              <ResponsiveContainer width="100%" height={280}>
                <BarChart data={data.daily}>
                  <CartesianGrid strokeDasharray="3 3" vertical={false} />
                  <XAxis dataKey="day" minTickGap={30} fontSize={11} />
                  <YAxis fontSize={11} unit="h" />
                  <Tooltip />
                  <Legend />
                  {[...PROD].reverse().map((p) => <Bar key={p.key} dataKey={p.key} name={p.label} stackId="a" fill={p.color} />)}
                </BarChart>
              </ResponsiveContainer>
            </div></section>

            <div className="grid gap-6 lg:grid-cols-2">
              <section className="card bg-base-100 shadow"><div className="card-body">
                <h2 className="card-title">Categorías</h2>
                <ResponsiveContainer width="100%" height={300}>
                  <PieChart>
                    <Pie data={data.categories} dataKey="hours" nameKey="category" innerRadius={60} outerRadius={110} paddingAngle={1}>
                      {data.categories.map((_, i) => <Cell key={i} fill={PALETTE[i % PALETTE.length]} />)}
                    </Pie>
                    <Tooltip /><Legend layout="vertical" align="right" verticalAlign="middle" />
                  </PieChart>
                </ResponsiveContainer>
              </div></section>

              <section className="card bg-base-100 shadow"><div className="card-body">
                <h2 className="card-title">Hora del día × día de la semana</h2>
                <p className="text-xs opacity-60">Minutos medios por hora (más oscuro = más uso)</p>
                <div className="overflow-x-auto">
                  <table className="text-[10px]">
                    <thead><tr><th />{Array.from({ length: 24 }, (_, h) => <th key={h} className="px-0.5 font-normal">{h}</th>)}</tr></thead>
                    <tbody>
                      {[1, 2, 3, 4, 5, 6, 7].map((d) => (
                        <tr key={d}><td className="pr-1">{DOW[d]}</td>
                          {Array.from({ length: 24 }, (_, h) => {
                            const r = heat.m.get(`${d}-${h}`);
                            const v = r ? Number(r.minutes) : 0;
                            return <td key={h} title={`${DOW[d]} ${h}:00 · ${v} min · pulse ${r?.pulse ?? "–"}`}
                              style={{ background: `rgba(0,85,196,${v / heat.max})` }} className="h-6 w-6 rounded-sm" />;
                          })}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div></section>
            </div>

            <section className="card bg-base-100 shadow"><div className="card-body">
              <h2 className="card-title">Apps y webs más usadas</h2>
              <div className="overflow-x-auto">
                <table className="table table-sm">
                  <thead><tr><th>#</th><th>Actividad</th><th>Categoría</th><th className="text-right">Horas</th><th /></tr></thead>
                  <tbody>
                    {data.top.map((r, i) => {
                      const max = Number(data.top[0]?.hours) || 1;
                      return (
                        <tr key={String(r.activity)}>
                          <td>{i + 1}</td>
                          <td className="font-medium">{r.activity}</td>
                          <td className="opacity-70">{r.category}</td>
                          <td className="text-right">{r.hours}</td>
                          <td className="w-1/3"><div className="h-2 rounded" style={{ width: `${(100 * Number(r.hours)) / max}%`, background: prodColor(Number(r.productivity)) }} /></td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div></section>

            <div className="grid gap-6 lg:grid-cols-2">
              <section className="card bg-base-100 shadow"><div className="card-body">
                <h2 className="card-title">Año a año: horas por mes</h2>
                <ResponsiveContainer width="100%" height={300}>
                  <LineChart data={yoy}>
                    <CartesianGrid strokeDasharray="3 3" vertical={false} />
                    <XAxis dataKey="month" fontSize={11} /><YAxis fontSize={11} unit="h" /><Tooltip /><Legend />
                    {years.map((y, i) => (
                      <Line key={y} dataKey={String(y)} dot={false} strokeWidth={y === thisYear ? 3 : 1.5}
                        stroke={PALETTE[i % PALETTE.length]} />
                    ))}
                  </LineChart>
                </ResponsiveContainer>
              </div></section>

              <section className="card bg-base-100 shadow"><div className="card-body">
                <h2 className="card-title">Por año: horas y pulse</h2>
                <ResponsiveContainer width="100%" height={300}>
                  <BarChart data={data.yearly}>
                    <CartesianGrid strokeDasharray="3 3" vertical={false} />
                    <XAxis dataKey="year" fontSize={11} />
                    <YAxis yAxisId="h" fontSize={11} unit="h" />
                    <YAxis yAxisId="p" orientation="right" domain={[0, 100]} fontSize={11} />
                    <Tooltip /><Legend />
                    <Bar yAxisId="h" dataKey="hours" name="Horas" fill="#3e8fe8" />
                    <Bar yAxisId="p" dataKey="pulse" name="Pulse" fill="#00a389" />
                  </BarChart>
                </ResponsiveContainer>
              </div></section>
            </div>

            <section className="card bg-base-100 shadow"><div className="card-body">
              <h2 className="card-title">Buscar en títulos y webs</h2>
              <form className="join" onSubmit={(e) => { e.preventDefault(); setLoading(true); setQApplied(q); }}>
                <input className="input input-sm join-item w-80" placeholder="ej. github, figma, youtube…" value={q} onChange={(e) => setQ(e.target.value)} />
                <button className="btn btn-sm btn-primary join-item">Buscar</button>
              </form>
              {data.search.length > 0 && (
                <div className="overflow-x-auto">
                  <table className="table table-sm">
                    <thead><tr><th>Actividad</th><th>Documento / título</th><th className="text-right">Horas</th><th>Desde</th><th>Hasta</th></tr></thead>
                    <tbody>
                      {data.search.map((r, i) => (
                        <tr key={i}><td>{r.activity}</td><td className="max-w-xl truncate">{r.document}</td>
                          <td className="text-right">{r.hours}</td><td>{r.first}</td><td>{r.last}</td></tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div></section>
          </>
        )}
      </div>
    </main>
  );
}
