// Snapshot keys shared by the browser (lib/cloud.ts) and scripts/snapshots.py:
// "<kind>?<k=v sorted by key, joined by &>" hashed with 32-bit FNV-1a over UTF-8, as 8 hex chars.
// Keep both implementations identical.

export function canonical(kind: string, params: Record<string, string>): string {
  return `${kind}?${Object.keys(params).sort().map((k) => `${k}=${params[k]}`).join("&")}`;
}

export function snapKey(kind: string, params: Record<string, string>): string {
  let h = 0x811c9dc5;
  for (const b of new TextEncoder().encode(canonical(kind, params))) {
    h ^= b;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}
