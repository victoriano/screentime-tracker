"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";
import { DeviceSeg } from "./ui";

const CLOUD = process.env.NEXT_PUBLIC_STT_CLOUD === "1";

const NAV = [
  { href: "/", label: "Resumen" },
  { href: "/day", label: "Día" },
  { href: "/calendar", label: "Calendario" },
  { href: "/trends", label: "Tendencias" },
];

export default function Shell({ children }: { children: React.ReactNode }) {
  const path = usePathname();
  const active = (h: string) => (h === "/" ? path === "/" : path.startsWith(h));
  return (
    <>
      <header className="sticky top-0 z-30 border-b border-base-300 bg-[#1c2127]/95 backdrop-blur">
        <div className="mx-auto flex h-11 max-w-7xl items-center gap-3 px-3 sm:px-5">
          <Link href="/" className="flex shrink-0 items-center gap-2">
            <span className="grid h-5 w-5 place-items-center bg-primary">
              <span className="h-2 w-2 border-2 border-white" />
            </span>
            <span className="num hidden text-[11px] font-semibold tracking-[0.2em] sm:inline">SCREENTIME</span>
          </Link>
          <span className="hidden h-5 w-px bg-base-300 sm:block" />
          <nav className="no-scrollbar flex min-w-0 flex-1 items-stretch gap-0.5 self-stretch overflow-x-auto">
            {NAV.map((n) => (
              <Link key={n.href} href={n.href}
                className={`flex shrink-0 items-center border-b-2 px-2.5 text-[12px] font-medium tracking-wide transition-colors ${
                  active(n.href) ? "border-primary text-white" : "border-transparent text-[#abb3bf] hover:text-white"}`}>
                {n.label}
              </Link>
            ))}
          </nav>
          <DeviceSeg />
          <span className="label-xs hidden shrink-0 items-center gap-1.5 lg:flex">
            <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-success" />
            {CLOUD ? <Freshness /> : "local · en vivo"}
          </span>
          {CLOUD && <a href="/logout" className="label-xs shrink-0 hover:text-white">Salir</a>}
        </div>
      </header>
      <main className="flex-1 px-3 py-4 sm:px-5 sm:py-5">
        <div className="mx-auto max-w-7xl space-y-4">{children}</div>
      </main>
    </>
  );
}

/** Hosted mode: how old the data is (time of the last rebuild that produced the snapshots). */
function Freshness() {
  const [at, setAt] = useState<string | null>(null);
  const [, tick] = useState(0);
  useEffect(() => {
    import("@/lib/cloud").then((m) => m.snapManifest()).then((x) => setAt(x?.generated ?? null));
    const t = setInterval(() => tick((n) => n + 1), 60_000);
    return () => clearInterval(t);
  }, []);
  if (!at) return <>R2</>;
  const min = Math.max(0, Math.round((Date.now() - new Date(at).getTime()) / 60_000));
  return <>R2 · {min < 1 ? "ahora" : min < 60 ? `hace ${min} min` : `hace ${Math.round(min / 60)} h`}</>;
}
