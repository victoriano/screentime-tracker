// Semantic colours: every category gets a score from -2 (bad for me) to +2 (good for me).
// Green family = productive, gray = neutral, orange/red = distracting. Shades inside a family keep
// categories apart. Edit CATEGORY to change how a category counts; unknown ones fall back to the
// RescueTime productivity of the data.

export type Score = -2 | -1 | 0 | 1 | 2;

export const SCORE: Record<Score, { label: string; short: string; color: string }> = {
  2: { label: "Muy productivo", short: "++", color: "#32a467" },
  1: { label: "Productivo", short: "+", color: "#00a396" },
  0: { label: "Neutral", short: "0", color: "#5f6b7c" },
  [-1]: { label: "Distrae", short: "−", color: "#ec9a3c" },
  [-2]: { label: "Distrae mucho", short: "−−", color: "#cd4246" },
} as Record<Score, { label: string; short: string; color: string }>;

export const SCORES: Score[] = [2, 1, 0, -1, -2];

export const CATEGORY: Record<string, { score: Score; color: string }> = {
  "Software Development": { score: 2, color: "#32a467" },
  "Side Projects": { score: 2, color: "#3fa6da" },
  "Design & Composition": { score: 2, color: "#62d96b" },
  "Reference & Learning": { score: 2, color: "#9bbf30" },
  "AI Workflow": { score: 2, color: "#72ca9b" },
  Business: { score: 1, color: "#00a396" },
  "AI Assistants": { score: 1, color: "#7ae1d8" },
  "Communication & Scheduling": { score: 0, color: "#8a7cf0" },
  Utilities: { score: 0, color: "#c47ed6" },
  Uncategorized: { score: 0, color: "#b9a77a" },
  "Sin categoría": { score: 0, color: "#b9a77a" },
  Unknown: { score: 0, color: "#404854" },
  Shopping: { score: -1, color: "#ec9a3c" },
  "Social Networking": { score: -2, color: "#e76a6e" },
  Entertainment: { score: -2, color: "#cd4246" },
  "News & Opinion": { score: -2, color: "#fa999c" },
};

const clampScore = (p: number): Score => Math.max(-2, Math.min(2, Math.round(p))) as Score;

export function scoreOf(category: string | null | undefined, productivity?: number | null): Score {
  const c = category ? CATEGORY[category] : undefined;
  if (c) return c.score;
  return productivity == null || Number.isNaN(Number(productivity)) ? 0 : clampScore(Number(productivity));
}

export function catColor(category: string | null | undefined, productivity?: number | null) {
  const c = category ? CATEGORY[category] : undefined;
  return c?.color ?? SCORE[scoreOf(category, productivity)].color;
}

export const scoreColor = (s: Score) => SCORE[s].color;

/** Category groups used by the filters. */
export const GROUPS = {
  good: { label: "Productivo", color: SCORE[2].color, test: (s: Score) => s > 0 },
  neutral: { label: "Neutral", color: SCORE[0].color, test: (s: Score) => s === 0 },
  bad: { label: "Distracción", color: SCORE[-2].color, test: (s: Score) => s < 0 },
} as const;
export type Group = keyof typeof GROUPS;

/** Sort helper: good first, then by hours. */
export const bySemantic = <T extends { category: string; hours: number }>(a: T, b: T) =>
  scoreOf(b.category) - scoreOf(a.category) || b.hours - a.hours;

export const fmtH = (h: number) => {
  if (!Number.isFinite(h) || h <= 0) return "0m";
  if (h < 1) return `${Math.round(h * 60)}m`;
  const hh = Math.floor(h), mm = Math.round((h - hh) * 60);
  return mm === 60 ? `${hh + 1}h` : mm ? `${hh}h ${String(mm).padStart(2, "0")}m` : `${hh}h`;
};

/** Diverging colour for a 0-100 productivity pulse. */
export const pulseColor = (p: number) =>
  p >= 75 ? SCORE[2].color : p >= 60 ? SCORE[1].color : p >= 45 ? SCORE[0].color : p >= 30 ? SCORE[-1].color : SCORE[-2].color;
