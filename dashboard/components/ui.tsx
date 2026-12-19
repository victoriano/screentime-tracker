"use client";
import { DEVICE_LABEL, useDevice } from "@/lib/device";

import type { ReactNode } from "react";
import { GROUPS, SCORE, SCORES, type Group } from "@/lib/semantics";

export function Panel({ title, right, children, className = "", bodyClass = "p-3" }: {
  title: ReactNode; right?: ReactNode; children: ReactNode; className?: string; bodyClass?: string;
}) {
  return (
    <section className={`min-w-0 border border-base-300 bg-base-100 ${className}`}>
      <div className="flex min-h-8 flex-wrap items-center justify-between gap-2 border-b border-base-300 px-3 py-1.5">
        <h2 className="label-xs flex items-center gap-2 !text-[#c5cbd3]">
          <span className="h-2 w-0.5 bg-primary" />{title}
        </h2>
        {right}
      </div>
      <div className={bodyClass}>{children}</div>
    </section>
  );
}

export function PageHead({ kicker, title, sub, children }: { kicker: string; title: ReactNode; sub?: ReactNode; children?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-end justify-between gap-3">
      <div className="min-w-0">
        <div className="label-xs">{kicker}</div>
        <h1 className="truncate text-lg font-semibold leading-tight text-white sm:text-xl">{title}</h1>
        {sub && <p className="num mt-0.5 text-[11px] text-[#8f99a8]">{sub}</p>}
      </div>
      {children && <div className="flex max-w-full flex-wrap items-center gap-2">{children}</div>}
    </div>
  );
}

/** Segmented control (horizontally scrollable on small screens). */
export function Seg<T extends string | number>({ value, options, onChange }: {
  value: T; options: { value: T; label: ReactNode }[]; onChange: (v: T) => void;
}) {
  return (
    <div className="no-scrollbar flex max-w-full overflow-x-auto border border-base-300 bg-base-200">
      {options.map((o) => (
        <button key={String(o.value)} onClick={() => onChange(o.value)}
          className={`num shrink-0 px-2.5 py-1 text-[11px] transition-colors ${
            o.value === value ? "bg-primary text-white" : "text-[#abb3bf] hover:bg-base-100 hover:text-white"}`}>
          {o.label}
        </button>
      ))}
    </div>
  );
}

export function Kpi({ label, value, unit, tone, hint }: { label: string; value: ReactNode; unit?: string; tone?: string; hint?: ReactNode }) {
  return (
    <div className="min-w-0 border-l-2 px-3 py-2" style={{ borderColor: tone ?? "#2d72d2" }}>
      <div className="label-xs truncate">{label}</div>
      <div className="num truncate text-xl font-semibold leading-tight text-white sm:text-2xl">
        {value}{unit && <span className="ml-0.5 text-xs font-normal text-[#8f99a8]">{unit}</span>}
      </div>
      {hint && <div className="num truncate text-[10px] text-[#8f99a8]">{hint}</div>}
    </div>
  );
}

export function Dot({ color, size = 8 }: { color: string; size?: number }) {
  return <span className="inline-block shrink-0" style={{ width: size, height: size, background: color }} />;
}

export function ScoreLegend() {
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
      {SCORES.map((s) => (
        <span key={s} className="label-xs flex items-center gap-1.5"><Dot color={SCORE[s].color} />{SCORE[s].label}</span>
      ))}
    </div>
  );
}

/** Category picker: semantic groups plus single categories. Empty = all. */
export function CategoryFilter({ categories, value, onChange }: {
  categories: { category: string; color: string }[]; value: string[]; onChange: (v: string[]) => void;
}) {
  return (
    <div className="no-scrollbar flex flex-wrap gap-1">
      <Chip on={value.length === 0} color="#2d72d2" onClick={() => onChange([])}>Todas</Chip>
      {(Object.keys(GROUPS) as Group[]).map((g) => (
        <Chip key={g} on={value.length === 1 && value[0] === `@${g}`} color={GROUPS[g].color} onClick={() => onChange([`@${g}`])}>
          {GROUPS[g].label}
        </Chip>
      ))}
      <span className="mx-1 w-px self-stretch bg-base-300" />
      {categories.map((c) => {
        const on = value.includes(c.category);
        return (
          <Chip key={c.category} on={on} color={c.color}
            onClick={() => onChange(on ? value.filter((x) => x !== c.category) : [...value.filter((x) => !x.startsWith("@")), c.category])}>
            {c.category}
          </Chip>
        );
      })}
    </div>
  );
}

function Chip({ on, color, onClick, children }: { on: boolean; color: string; onClick: () => void; children: ReactNode }) {
  return (
    <button onClick={onClick}
      className={`flex items-center gap-1.5 border px-2 py-0.5 text-[11px] transition-colors ${
        on ? "border-transparent text-white" : "border-base-300 text-[#abb3bf] hover:text-white"}`}
      style={on ? { background: `${color}33`, borderColor: color } : undefined}>
      <Dot color={color} size={7} />{children}
    </button>
  );
}

export const Loading = () => (
  <div className="h-0.5 w-full overflow-hidden bg-base-300"><div className="h-full w-1/3 animate-[pulse_1s_ease-in-out_infinite] bg-primary" /></div>
);

// Recharts styling shared by every chart.
export const AXIS = {
  tick: { fill: "#8f99a8", fontSize: 10, fontFamily: "var(--font-geist-mono)" },
  stroke: "#383e47",
  tickLine: false,
} as const;
export const GRID = { stroke: "#2f343c", strokeDasharray: "2 3", vertical: false } as const;
export const TOOLTIP = {
  contentStyle: { background: "#111418", border: "1px solid #383e47", borderRadius: 2, fontSize: 11, fontFamily: "var(--font-geist-mono)", padding: "6px 8px" },
  labelStyle: { color: "#fff", marginBottom: 4 },
  itemStyle: { padding: 0 },
  cursor: { fill: "#ffffff0d", stroke: "#2d72d2" },
} as const;

/** Mac / iPhone / both switch, shared by every page (lib/device.ts). */
export const MacIcon = ({ size = 13 }: { size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden>
    <rect x="2.5" y="3" width="11" height="7.5" rx="0.8" /><path d="M1 13h14" strokeLinecap="round" />
  </svg>
);
export const PhoneIcon = ({ size = 13 }: { size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden>
    <rect x="4.5" y="1.5" width="7" height="13" rx="1.5" /><path d="M7 12.5h2" strokeLinecap="round" />
  </svg>
);

/** Global device filter (header): Mac + iPhone together by default, or one of them. */
export function DeviceSeg() {
  const [dev, setDev] = useDevice();
  const opts = [
    { value: "all" as const, icon: <span className="flex -space-x-0.5"><MacIcon /><PhoneIcon size={11} /></span>, label: "Todo" },
    { value: "mac" as const, icon: <MacIcon />, label: "Mac" },
    { value: "iphone" as const, icon: <PhoneIcon />, label: "iPhone" },
  ];
  return (
    <div className="flex shrink-0 border border-base-300 bg-base-200" role="radiogroup" aria-label="Dispositivo">
      {opts.map((o) => (
        <button key={o.value} role="radio" aria-checked={dev === o.value} title={DEVICE_LABEL[o.value]} onClick={() => setDev(o.value)}
          className={`flex items-center gap-1.5 px-2 py-1 text-[11px] font-medium transition-colors ${
            dev === o.value ? "bg-primary text-white" : "text-[#abb3bf] hover:bg-base-100 hover:text-white"}`}>
          {o.icon}<span className={o.value === "all" ? "" : "hidden sm:inline"}>{o.label}</span>
        </button>
      ))}
    </div>
  );
}
