// Local health checks (server only): is the Chrome extension still reporting in every open profile?
// The extension sends a heartbeat every 30 s from each profile where it is loaded. A profile that is open
// in Chrome but has sent nothing for SILENT_MIN minutes is either missing the extension or blocked.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export const SILENT_MIN = Number(process.env.STT_EXTENSION_SILENT_MIN ?? 10);

const TRACKER_DB =
  process.env.SCREENTIME_TRACKER_DB ??
  path.join(os.homedir(), "Library", "Application Support", "screentime-tracker", "tracker.db");
const CHROME_DIR = path.join(os.homedir(), "Library", "Application Support", "Google", "Chrome");

export type ProfileHealth = {
  dir: string; // Chrome profile folder, e.g. "Default", "Profile 1"
  name: string;
  email: string | null;
  open: boolean; // has a window open in Chrome right now
  lastSeen: number | null; // epoch seconds of the last event from this profile
  silentMin: number | null; // minutes since lastSeen (null = never seen)
  silent: boolean; // open, and no event for SILENT_MIN minutes (or never)
};

export type Health = {
  now: number;
  thresholdMin: number;
  chromeRunning: boolean;
  agentListening: boolean; // stt-agent answers on 127.0.0.1:47621
  profiles: ProfileHealth[];
  silent: ProfileHealth[];
};

type InfoCache = Record<string, { name?: string; user_name?: string }>;

function chromeProfiles(): { info: InfoCache; open: string[] } {
  try {
    const st = JSON.parse(fs.readFileSync(/*turbopackIgnore: true*/ path.join(CHROME_DIR, "Local State"), "utf8"));
    return { info: st?.profile?.info_cache ?? {}, open: st?.profile?.last_active_profiles ?? [] };
  } catch {
    return { info: {}, open: [] };
  }
}

function chromeRunning(): boolean {
  try {
    execFileSync("/usr/bin/pgrep", ["-x", "Google Chrome"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/** Last event per profile key (email when signed in, else the extension's random id) over the last 30 days. */
function lastEvents(): Map<string, number> {
  const out = new Map<string, number>();
  if (!fs.existsSync(/*turbopackIgnore: true*/ TRACKER_DB)) return out;
  const db = new DatabaseSync(/*turbopackIgnore: true*/ TRACKER_DB, { readOnly: true });
  try {
    const rows = db.prepare(
      `SELECT coalesce(nullif(profile_email, ''), profile) AS k, max(ts) AS ts FROM browser_events
       WHERE ts > unixepoch() - 30 * 86400 GROUP BY 1`,
    ).all() as { k: string | null; ts: number }[];
    for (const r of rows) if (r.k) out.set(r.k, Number(r.ts));
  } finally {
    db.close();
  }
  return out;
}

async function agentListening(): Promise<boolean> {
  try {
    const r = await fetch("http://127.0.0.1:47621/", { signal: AbortSignal.timeout(1500) });
    return r.status === 204;
  } catch {
    return false;
  }
}

export async function extensionHealth(): Promise<Health> {
  const now = Date.now() / 1000;
  const { info, open } = chromeProfiles();
  const running = chromeRunning();
  const last = lastEvents();
  // Profiles without a signed-in email report a random id: if exactly one such profile exists,
  // the events without email belong to it.
  const anon = Object.entries(info).filter(([, v]) => !v.user_name);
  const anonTimes = [...last.entries()].filter(([k]) => !k.includes("@")).map(([, t]) => t);
  const anonLast = anon.length === 1 && anonTimes.length ? Math.max(...anonTimes) : null;

  const profiles: ProfileHealth[] = Object.entries(info).map(([dir, v]) => {
    const email = v.user_name || null;
    const seen = email ? last.get(email) ?? null : anonLast;
    const isOpen = running && open.includes(dir);
    const silentMin = seen ? Math.round((now - seen) / 60) : null;
    return {
      dir, name: v.name ?? dir, email, open: isOpen, lastSeen: seen, silentMin,
      silent: isOpen && (silentMin === null || silentMin >= SILENT_MIN),
    };
  }).sort((a, b) => Number(b.open) - Number(a.open) || a.dir.localeCompare(b.dir, "en", { numeric: true }));

  return {
    now, thresholdMin: SILENT_MIN, chromeRunning: running, agentListening: await agentListening(),
    profiles, silent: profiles.filter((p) => p.silent),
  };
}
