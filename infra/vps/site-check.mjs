#!/usr/bin/env node
// What judges see on stookstreet.xyz, for the daily report (health.sh).
// Ten requests a run, one after the other, through the Worker (free plan:
// 100k a day for the account). Prints the report lines to stdout.
//   node site-check.mjs           check, print, and alert (alert.sh) once per problem
//   node site-check.mjs --dry     check and print; send nothing (also says what it would send)
// Env: SITE (default https://stookstreet.xyz), GECKO_KEY_ENDS (default
// 2026-12-31, the CoinGecko key's last day; warns from 7 days before).
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const DRY = process.argv.includes("--dry");
const SITE = (process.env.SITE || "https://stookstreet.xyz").replace(/\/$/, "");
const KEY_ENDS = process.env.GECKO_KEY_ENDS || "2026-12-31";
const ALERT = join(dirname(fileURLToPath(import.meta.url)), "alert.sh");
const STATE = "/home/zak/.stook-alerts"; // alert.sh's state: a file per open problem
const COINS = ["ZCAT", "SI", "WIF"];
const FEED = (id) => [...`coingecko:${id}`].map((c) => c.charCodeAt(0).toString(16)).join("").padEnd(64, "0");
const now = () => Date.now() / 1000;
const min = (s) => `${Math.round(s / 60)} min`;

/** GET with one retry after 5 s on a network error or a 5xx (a retry only when it fails). */
async function get(path) {
  for (let i = 0; ; i++) {
    try {
      const r = await fetch(SITE + path, { headers: { "user-agent": "stook-health" }, signal: AbortSignal.timeout(20_000) });
      const body = await r.text();
      if (r.status >= 500 && i === 0) throw new Error(`HTTP ${r.status}`);
      return { status: r.status, body };
    } catch (e) {
      if (i > 0) return { status: 0, body: "", error: String(e.message || e).slice(0, 80) };
      await new Promise((ok) => setTimeout(ok, 5000));
    }
  }
}
const json = (r) => { try { return JSON.parse(r.body); } catch { return null; } };
const bad = (r) => (r.status === 200 ? "not the expected content" : r.error ? r.error : `HTTP ${r.status}`);

// Each check: [alert key, label, async () => detail on success; throw Error(why) on failure].
let assetPath = null;
const checks = [
  ["site-home", "Home page", async () => {
    const r = await get("/");
    if (r.status !== 200 || !/<title>[^<]*Stook Street/.test(r.body) || !r.body.includes('id="root"')) throw new Error(bad(r));
    assetPath = /<script[^>]+src="(\/assets\/[^"]+\.js)"/.exec(r.body)?.[1] ?? null;
    return "200";
  }],
  ["site-app", "App script", async () => {
    if (!assetPath) throw new Error("home page names no /assets/*.js");
    const r = await get(assetPath);
    if (r.status !== 200 || r.body.length < 50_000) throw new Error(r.status === 200 ? `only ${r.body.length} bytes` : bad(r));
    return `${Math.round(r.body.length / 1024)} KB`;
  }],
  ["site-calibration", "Calibration page", async () => {
    const r = await get("/calibration");
    if (r.status !== 200 || !r.body.includes('id="root"')) throw new Error(bad(r));
    return "200";
  }],
  ["site-calibration-json", "Calibration data", async () => {
    const r = await get("/calibration.json"), d = json(r);
    const n = d?.all?.n;
    if (r.status !== 200 || typeof n !== "number") throw new Error(d?.error ?? bad(r));
    if (!(n > 0)) throw new Error("0 settled rounds");
    return `${n.toLocaleString("en-US")} settled rounds`;
  }],
  // /coins takes CoinGecko's price only with the paid key (worker.js geckoCoins).
  ["site-gecko-key", "CoinGecko key", async () => {
    const r = await get("/coins"), d = json(r) ?? {};
    const by = COINS.filter((c) => d[c]?.source === "coingecko" && d[c].usd > 0);
    if (r.status !== 200) throw new Error(bad(r));
    if (by.length < COINS.length) throw new Error(`/coins has CoinGecko prices for ${by.length} of ${COINS.length} coins (key refused or out of credits?)`);
    return `answering for all ${COINS.length} coins`;
  }],
  ["site-gecko-history", "CoinGecko history (zcash)", async () => {
    const r = await get(`/gecko/history?id=${FEED("zcash")}`), d = json(r);
    const p = d?.points ?? [], last = p[p.length - 1]?.[0];
    if (r.status !== 200 || !last) throw new Error(d?.error ?? bad(r));
    const age = now() - last;
    if (age > 3 * 3600) throw new Error(`newest point ${min(age)} old`);
    return `${p.length} points, newest ${min(age)} old`;
  }],
  ["site-prices", "Prices", async () => {
    const r = await get("/prices"), d = json(r) ?? {};
    if (r.status !== 200) throw new Error(bad(r));
    const ages = COINS.map((c) => [c, d[c]?.price > 0 && d[c].at ? now() - d[c].at : null, d[c]?.stale]);
    const off = ages.filter(([, a, stale]) => a == null || a > 1800 || stale);
    if (off.length) throw new Error(off.map(([c, a]) => `${c} ${a == null ? "missing" : `${min(a)} old`}`).join(", "));
    return ages.map(([c, a]) => `${c} ${min(a)}`).join(", ");
  }],
  ...COINS.map((c) => [`site-chart-${c}`, `Chart ${c}`, async () => {
    const r = await get(`/chart?coin=${c}`), d = json(r);
    const p = d?.points ?? [], last = p[p.length - 1]?.[0];
    if (r.status !== 200 || !last) throw new Error(d?.error ?? bad(r));
    const age = now() - last;
    if (age > 1800) throw new Error(`newest point ${min(age)} old`);
    return `newest ${min(age)} old`;
  }]),
];

const lines = [], sent = [];
/** Alert once per problem: alert.sh would repeat it every hour, so skip a key that is already open. */
function alert(key, msg) {
  if (DRY) { sent.push(`would alert [${key}]: ${msg}`); return; }
  if (existsSync(join(STATE, key))) return;
  try { execFileSync("bash", [ALERT, key, msg], { stdio: "ignore", timeout: 30_000 }); } catch { /* the report still goes */ }
}
function ok(key, msg) {
  if (DRY) { if (existsSync(join(STATE, key))) sent.push(`would send all-clear [${key}]: ${msg}`); return; }
  try { execFileSync("bash", [ALERT, "--ok", key, msg], { stdio: "ignore", timeout: 30_000 }); } catch { /* no matter */ }
}

for (const [key, label, run] of checks) {
  try {
    const detail = await run();
    lines.push(`✅ ${label}: ${detail}`);
    ok(key, `${label} on ${SITE} is fine again: ${detail}.`);
  } catch (e) {
    lines.push(`❌ ${label}: ${e.message}`);
    alert(key, `Judges' view: ${label} on ${SITE} is wrong: ${e.message}.`);
  }
}

// The CoinGecko key's end date: a warning from 7 days before (Dec 24 for Dec 31).
const ends = new Date(`${KEY_ENDS}T23:59:59Z`), left = Math.floor((ends - Date.now()) / 86_400_000);
const endsText = ends.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
if (left <= 7) {
  const msg = left < 0 ? `CoinGecko key ended ${endsText}. Prices, history and settlement checks fall back or stop. Renew it or set a new key.` : `CoinGecko key ends ${endsText} (${left === 0 ? "today" : `${left} day${left === 1 ? "" : "s"} left`}). Renew it before then.`;
  lines.push(`⚠️ ${msg}`);
  alert("gecko-key-end", msg);
} else lines.push(`✅ CoinGecko key ends ${endsText} (${left} days)`);

console.log(`Judges' view (${SITE.replace(/^https?:\/\//, "")}):\n${lines.join("\n")}`);
if (sent.length) console.log(`\n[dry] ${sent.join("\n[dry] ")}`);
