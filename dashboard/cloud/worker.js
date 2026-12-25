// Cloudflare Worker for the hosted dashboard.
// - Serves the static Next.js export (assets binding) and the R2 bucket under /data/ (with range
//   requests, so DuckDB-WASM in the browser reads only the Parquet pieces it needs).
// - Login by email link: only the addresses in ALLOWED_EMAILS get one (sent with the Email Routing
//   `send_email` binding MAIL, from MAIL_FROM). The session is a signed cookie (secret SESSION_KEY)
//   with no expiry: it is renewed on use, so it lasts until you change SESSION_KEY.
// - Read-only API token for apps (the Quantified Self iPhone app): `Authorization: Bearer <token>`
//   opens only GET/HEAD /data/daily/daily.json. The Worker keeps just the SHA-256 hex of the token
//   (secret API_TOKEN_SHA256); the token itself lives in 1Password.

import { EmailMessage } from "cloudflare:email";

const COOKIE = "stt_session";
const COOKIE_MAX_AGE = 400 * 86400; // browsers cap cookies at 400 days; renewed while in use
const RENEW_AFTER = 7 * 86400;
const LINK_MINUTES = 30;
const enc = new TextEncoder();

async function hmac(key, msg) {
  const k = await crypto.subtle.importKey("raw", enc.encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", k, enc.encode(msg));
  return btoa(String.fromCharCode(...new Uint8Array(sig))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function same(a, b) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

const b64 = (s) => btoa(unescape(encodeURIComponent(s))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64 = (s) => decodeURIComponent(escape(atob(s.replace(/-/g, "+").replace(/_/g, "/"))));
const allowed = (env) => (env.ALLOWED_EMAILS || "").toLowerCase().split(/[\s,]+/).filter(Boolean);
const now = () => Math.floor(Date.now() / 1000);

/** Signed value `payload.signature`; `kind` keeps login links and sessions apart. */
async function sign(env, kind, payload) {
  const p = b64(JSON.stringify(payload));
  return `${p}.${await hmac(env.SESSION_KEY, `${kind}:${p}`)}`;
}
async function verify(env, kind, value) {
  const [p, sig] = (value || "").split(".");
  if (!p || !sig || !same(sig, await hmac(env.SESSION_KEY, `${kind}:${p}`))) return null;
  try { return JSON.parse(unb64(p)); } catch { return null; }
}

async function session(req, env) {
  const m = (req.headers.get("cookie") || "").match(new RegExp(`(?:^|; )${COOKIE}=([^;]+)`));
  const s = m && (await verify(env, "session", decodeURIComponent(m[1])));
  return s && allowed(env).includes(s.email) ? s : null;
}

async function sessionCookie(env, email) {
  const v = encodeURIComponent(await sign(env, "session", { email, iat: now() }));
  return `${COOKIE}=${v}; Path=/; Max-Age=${COOKIE_MAX_AGE}; HttpOnly; Secure; SameSite=Lax`;
}

// Paths an API token may read (nothing else under /data/).
const API_PATHS = new Set(["/data/daily/daily.json"]);
async function apiToken(req, env) {
  const m = (req.headers.get("authorization") || "").match(/^Bearer\s+(\S+)$/i);
  if (!m || !env.API_TOKEN_SHA256) return false;
  const h = await crypto.subtle.digest("SHA-256", enc.encode(m[1]));
  const hex = [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return same(hex, env.API_TOKEN_SHA256.trim().toLowerCase());
}

const PUBLIC_ICONS =new Set(["/favicon.ico", "/icon.png", "/apple-icon.png", "/logo.png"]);
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
function page(body, status = 200) {
  return new Response(
    `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>Screentime</title>
<meta name="theme-color" content="#111418"><link rel="icon" href="/favicon.ico" sizes="48x48"><link rel="icon" href="/icon.png" type="image/png"><link rel="apple-touch-icon" href="/apple-icon.png">
<style>body{font-family:ui-sans-serif,system-ui,sans-serif;display:grid;place-items:center;min-height:100vh;margin:0;color:#e5e8eb;
background:#111418 radial-gradient(#252a31 1px,transparent 1px) 0 0/22px 22px}
form,.c{background:#1c2127;padding:1.6rem;border:1px solid #383e47;border-top:2px solid #2d72d2;display:grid;gap:.8rem;width:min(340px,90vw)}
h2{margin:0;font:600 .8rem/1 ui-monospace,SFMono-Regular,Menlo,monospace;letter-spacing:.18em;text-transform:uppercase}
h2:before{content:"";display:inline-block;width:1.5rem;height:1.5rem;background:url(/logo.png) center/contain no-repeat;margin-right:.6rem;vertical-align:middle}
input,button{font:inherit;padding:.6rem .8rem;border-radius:2px;border:1px solid #383e47;background:#111418;color:#e5e8eb}
input:focus{outline:2px solid #2d72d2;outline-offset:-1px}
button{background:#2d72d2;color:#fff;border:0;cursor:pointer;font-weight:600;letter-spacing:.04em}button:hover{background:#215db0}
p{margin:0;color:#abb3bf;line-height:1.45;font-size:.92rem}.e{color:#e76a6e;font-size:.9rem}</style></head><body>${body}</body></html>`,
    { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } },
  );
}
const loginPage = (next = "/", error = "") =>
  page(`<form method="post" action="/login"><h2 style="margin:0">Screentime</h2>
<p>Te mando un enlace a tu correo para entrar.</p>
<input type="email" name="email" placeholder="Tu email" autofocus required autocomplete="email">
<input type="hidden" name="next" value="${esc(next)}">${error ? `<div class="e">${esc(error)}</div>` : ""}
<button>Enviar enlace</button></form>`, error ? 400 : 200);

const safeNext = (n) => (typeof n === "string" && n.startsWith("/") && !n.startsWith("//") ? n : "/");

async function sendLink(req, env) {
  const form = await req.formData();
  const email = String(form.get("email") || "").trim().toLowerCase();
  const next = safeNext(String(form.get("next") || "/"));
  if (!/^[^@\s]+@[^@\s]+$/.test(email)) return loginPage(next, "Escribe un email válido");
  // Same answer for any address, so the page does not reveal who has access.
  const done = page(`<div class="c"><h2 style="margin:0">Mira tu correo</h2>
<p>Si ${esc(email)} tiene acceso, te acaba de llegar un enlace para entrar. Caduca en ${LINK_MINUTES} minutos.</p></div>`);
  if (!allowed(env).includes(email)) return done;
  // At most one email a minute per address.
  const throttle = new Request(`https://throttle.invalid/${encodeURIComponent(email)}`);
  if (await caches.default.match(throttle)) return done;
  await caches.default.put(throttle, new Response("1", { headers: { "cache-control": "max-age=60" } }));

  const token = await sign(env, "link", { email, next, exp: now() + LINK_MINUTES * 60 });
  const link = `${new URL(req.url).origin}/auth?t=${encodeURIComponent(token)}`;
  const raw = [
    `From: Screentime <${env.MAIL_FROM}>`,
    `To: ${email}`,
    `Subject: Entrar en Screentime`,
    `Message-ID: <${crypto.randomUUID()}@${env.MAIL_FROM.split("@")[1]}>`,
    `Date: ${new Date().toUTCString()}`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: 8bit",
    "",
    `Abre este enlace para entrar en Screentime (caduca en ${LINK_MINUTES} minutos):`,
    "",
    link,
    "",
    "Si no lo has pedido tú, ignora este correo.",
  ].join("\r\n");
  await env.MAIL.send(new EmailMessage(env.MAIL_FROM, email, raw));
  return done;
}

async function auth(req, env, url) {
  const t = await verify(env, "link", url.searchParams.get("t"));
  if (!t || t.exp < now() || !allowed(env).includes(t.email)) {
    return page(`<div class="c"><h2 style="margin:0">Enlace caducado</h2><p>Pide uno nuevo.</p><a href="/login">Volver</a></div>`, 401);
  }
  return new Response(null, { status: 303, headers: { location: safeNext(t.next), "set-cookie": await sessionCookie(env, t.email) } });
}

async function data(req, env, url) {
  let key = decodeURIComponent(url.pathname.slice("/data/".length));
  if (key === "_list") {
    const prefix = url.searchParams.get("prefix") || "";
    const out = [];
    let cursor;
    do {
      const page = await env.BUCKET.list({ prefix, cursor });
      for (const o of page.objects) out.push({ key: o.key, etag: o.etag, size: o.size });
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
    return Response.json(out, { headers: { "cache-control": "no-store" } });
  }
  // /data/v/<etag>/<key>: the version only busts caches; the object is read by key.
  const versioned = key.match(/^v\/[^/]+\/(.+)$/);
  if (versioned) key = versioned[1];
  // Only what the dashboard needs; raw RescueTime exports stay unreachable from the web.
  if (!/^(parquet\/|entries\/|snap\/|daily\/|config\/labels\.json$)/.test(key)) return new Response("Not found", { status: 404 });

  const headers = new Headers({ "accept-ranges": "bytes" });
  headers.set("cache-control", versioned ? "private, max-age=31536000, immutable" : "private, no-cache");
  if (req.method === "HEAD") {
    const head = await env.BUCKET.head(key);
    if (!head) return new Response(null, { status: 404 });
    head.writeHttpMetadata(headers);
    headers.set("etag", head.httpEtag);
    // DuckDB-WASM probes range support with `HEAD` + `Range: bytes=0-` and only reads lazily on a 206.
    const m = (req.headers.get("range") || "").match(/^bytes=(\d+)-(\d*)$/);
    if (m && head.size > 0) {
      const start = Math.min(Number(m[1]), head.size - 1);
      const end = Math.min(m[2] ? Number(m[2]) : head.size - 1, head.size - 1);
      headers.set("content-range", `bytes ${start}-${end}/${head.size}`);
      headers.set("content-length", String(end - start + 1));
      return new Response(null, { status: 206, headers });
    }
    headers.set("content-length", String(head.size));
    return new Response(null, { headers });
  }
  const obj = await env.BUCKET.get(key, { range: req.headers, onlyIf: req.headers });
  if (!obj) return new Response("Not found", { status: 404 });
  obj.writeHttpMetadata(headers);
  headers.set("etag", obj.httpEtag);
  if (!("body" in obj)) return new Response(null, { status: 304, headers });
  if (obj.range && req.headers.has("range")) {
    const { offset = 0, length = obj.size - offset } = obj.range;
    headers.set("content-range", `bytes ${offset}-${offset + length - 1}/${obj.size}`);
    headers.set("content-length", String(length));
    return new Response(obj.body, { status: 206, headers });
  }
  // JSON (snapshots, entries): no fixed length, so Cloudflare can compress it on the way out (~10x).
  if (key.endsWith(".json")) headers.set("content-type", "application/json; charset=utf-8");
  else headers.set("content-length", String(obj.size));
  return new Response(obj.body, { headers });
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === "/robots.txt") return new Response("User-agent: *\nDisallow: /\n");
    if (url.pathname === "/login" && req.method === "POST") return sendLink(req, env);
    if (url.pathname === "/auth") return auth(req, env, url);
    if (url.pathname === "/logout") {
      return new Response(null, { status: 303, headers: { location: "/login", "set-cookie": `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax` } });
    }
    // The icons are public, so the login page and the browser tab can show them before sign-in.
    if (PUBLIC_ICONS.has(url.pathname)) return env.ASSETS.fetch(req);
    if (API_PATHS.has(url.pathname) && req.headers.has("authorization")) {
      if (!["GET", "HEAD"].includes(req.method)) return new Response("Method not allowed", { status: 405 });
      if (!(await apiToken(req, env))) return new Response("Unauthorized", { status: 401, headers: { "www-authenticate": "Bearer" } });
      const res = await data(req, env, url);
      const out = new Response(res.body, res);
      out.headers.set("x-robots-tag", "noindex");
      return out;
    }
    const s = await session(req, env);
    if (!s) {
      if (url.pathname.startsWith("/data/")) return new Response("Unauthorized", { status: 401 });
      return loginPage(url.pathname === "/login" ? safeNext(url.searchParams.get("next")) : url.pathname + url.search);
    }
    if (url.pathname === "/login") return Response.redirect(new URL("/", url), 303);
    const res = url.pathname.startsWith("/data/") ? await data(req, env, url) : await env.ASSETS.fetch(req);
    const out = new Response(res.body, res);
    out.headers.set("x-robots-tag", "noindex");
    // Sliding session: renew the cookie on page loads, so it never runs out while you use it.
    if (!url.pathname.startsWith("/data/") && now() - s.iat > RENEW_AFTER) out.headers.append("set-cookie", await sessionCookie(env, s.email));
    return out;
  },
};
