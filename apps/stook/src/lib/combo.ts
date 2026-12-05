// The Cone combo: a bonus on top of a line's own pays, test coins only.
// A line is the 4 calls one Place sends in one transaction. Each call still
// pays on its own. When all 4 hit, the bonus wallet sends 100% of the line's
// profit on top; when 3 of 4 hit, 20% (when there is a profit). The ledger
// (infra/ledger) decides and pays; this file reads what it says and guesses
// the bonus for a draft from the path quote. The numbers come from the server.
//
// Units: every amount from the server (bonus, cap, used, left, walletCap) is a
// string of the coin's base units, as the rest of the ledger sends amounts.
// The ledger (infra/ledger/src/combo.mjs) puts the rule numbers under "rules"
// and names its row states due, sending, paid, cap reached, no bonus and not
// eligible; they are read here as pending, sending, paid, cap and none.

export type ComboState = "pending" | "sending" | "paid" | "cap" | "none";

export interface ComboRow {
  /** 12 hex characters of the line's sig's sha256 (the ledger's line id). */
  lineId: string;
  series: string;
  hits: number;
  of: number;
  /** Base units. */
  bonus: bigint;
  status: ComboState;
  sig?: string;
  /** Why the line is not in the combo, in the ledger's words. */
  reason?: string;
}

export interface ComboStatus {
  enabled: boolean;
  /** The UTC day, as the server names it. */
  day: string;
  /** Base units, for this coin today. Null when the server does not know the coin's size yet (no cap applied here). */
  cap: bigint | null; used: bigint | null; left: bigint | null;
  /** Percent of the line's profit: all 4 hit, 3 of 4 hit. */
  pct4: number; pct3: number;
  /** Each point must cost at least this many dollars. */
  minLegUsd: number;
  /** Each point's chance at entry must be at most this (0 to 1). */
  maxChance: number;
  /** Base units, per wallet per day. Null when not known. */
  walletCap: bigint | null;
  /** Base units: what is left of this wallet's cap today. Null when the server was not asked for a wallet. */
  walletLeft: bigint | null;
}

const STATES: readonly ComboState[] = ["pending", "sending", "paid", "cap", "none"];
/** The ledger's own words for a row's state. */
const LEDGER_STATE: Record<string, ComboState> = { due: "pending", "cap reached": "cap", "no bonus": "none", "not eligible": "none", error: "none" };
const big = (v: unknown): bigint | null => {
  if (typeof v === "bigint") return v;
  if (typeof v === "number" && Number.isFinite(v)) return BigInt(Math.max(0, Math.floor(v)));
  if (typeof v === "string" && /^\d{1,30}$/.test(v)) return BigInt(v);
  return null;
};
const num = (v: unknown, d: number): number => (typeof v === "number" && Number.isFinite(v) ? v : typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v)) ? Number(v) : d);

/** The server's /combo/status answer, or null when it is not one. */
export function parseStatus(o: unknown): ComboStatus | null {
  if (!o || typeof o !== "object") return null;
  const x = o as Record<string, unknown>;
  if (typeof x.enabled !== "boolean") return null;
  // The rule numbers sit under "rules" (the ledger) or at the top.
  const r = x.rules && typeof x.rules === "object" ? { ...x, ...(x.rules as Record<string, unknown>) } : x;
  const cap = big(x.cap), used = big(x.used);
  return {
    enabled: x.enabled, day: typeof x.day === "string" ? x.day : typeof x.day === "number" ? String(x.day) : "",
    cap, used, left: big(x.left) ?? (cap !== null && used !== null ? (cap > used ? cap - used : 0n) : null),
    pct4: num(r.pct4, 100), pct3: num(r.pct3, 20), minLegUsd: num(r.minLegUsd, 1), maxChance: num(r.maxChance, 0.6),
    walletCap: big(x.walletCap), walletLeft: big(x.walletLeft),
  };
}

/** The server's /combo rows; a bad row is skipped. */
export function parseRows(o: unknown): ComboRow[] {
  const list = Array.isArray(o) ? o : o && typeof o === "object" && Array.isArray((o as { rows?: unknown }).rows) ? (o as { rows: unknown[] }).rows : [];
  const out: ComboRow[] = [];
  for (const r of list) {
    if (!r || typeof r !== "object") continue;
    const x = r as Record<string, unknown>;
    if (typeof x.lineId !== "string" || !/^[0-9a-f]{12}$/.test(x.lineId)) continue;
    const status = STATES.includes(x.status as ComboState) ? (x.status as ComboState) : LEDGER_STATE[String(x.status)] ?? "none";
    out.push({
      lineId: x.lineId, series: typeof x.series === "string" ? x.series : "",
      hits: num(x.hits, 0), of: num(x.of, 4), bonus: big(x.bonus) ?? 0n, status,
      ...(typeof x.sig === "string" && /^[1-9A-HJ-NP-Za-km-z]{64,90}$/.test(x.sig) ? { sig: x.sig } : {}),
      ...(typeof x.reason === "string" && x.reason.trim() ? { reason: x.reason.trim().slice(0, 120) } : {}),
    });
  }
  return out;
}

const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

/** Today's combo rules and what is left of the cap, for one series (and one wallet, when given). Null when the server has no combo or does not answer. */
export async function fetchComboStatus(series: string, wallet: string | null, signal?: AbortSignal): Promise<ComboStatus | null> {
  if (!B58.test(series)) return null;
  try {
    const r = await fetch(`/combo/status?series=${series}${wallet && B58.test(wallet) ? `&wallet=${wallet}` : ""}`, { signal });
    if (!r.ok) return null;
    return parseStatus(await r.json());
  } catch { return null; }
}

/** A wallet's combo rows. Null when the server does not answer. */
export async function fetchCombo(wallet: string, signal?: AbortSignal): Promise<ComboRow[] | null> {
  if (!B58.test(wallet)) return null;
  try {
    const r = await fetch(`/combo?wallet=${wallet}`, { signal });
    if (!r.ok) return null;
    return parseRows(await r.json());
  } catch { return null; }
}

/** The ledger's line id for a sig: 12 hex characters of its sha256. */
export async function lineIdOf(sig: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(sig));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 12);
}

// ── the draft ────────────────────────────────────────────────────────────────

/** What a quote leg must carry for the combo check (lib/path's LegQuote has it all). */
export interface ComboLeg { included: boolean; why?: string | null; cost: bigint; pays: bigint; chance: number }

export type ComboWhy = "count" | "safe" | "small";
export const COMBO_WHY: Record<ComboWhy, string> = {
  count: "Combo needs all 4 points",
  safe: "A point is too safe for the combo",
  small: "Each point needs at least $1",
};
/** The ledger checks each point's spend against the minimum with no slack: only rounding noise is let through here. */
export const MIN_SLACK = 0.999;
/** The ledger checks the chance from the price paid, slippage in. The draft sees the pool's price, so it keeps 2 points of room. */
export const CHANCE_ROOM = 0.02;

/** Whether a draft counts for the combo, and the first reason when it does not. */
export function comboCheck(legs: ComboLeg[], usdOf: (u: bigint) => number | null, rules: Pick<ComboStatus, "minLegUsd" | "maxChance">): { ok: true } | { ok: false; why: ComboWhy; text: string } {
  const no = (why: ComboWhy) => ({ ok: false as const, why, text: why === "small" ? `Each point needs at least ${usdText(rules.minLegUsd)}` : COMBO_WHY[why] });
  const inc = legs.filter((l) => l.included);
  // A dropped, locked or too-small point leaves fewer than 4 in the transaction.
  if (inc.length !== 4 || legs.some((l) => !l.included)) return no("count");
  if (inc.some((l) => l.chance > rules.maxChance - CHANCE_ROOM)) return no("safe");
  if (inc.some((l) => { const v = usdOf(l.cost); return v === null || v < rules.minLegUsd * MIN_SLACK; })) return no("small");
  return { ok: true };
}

/** The bonus for a finished line: legs with what each cost and paid. 0 when it does not earn one. */
export function comboBonus(legs: { cost: bigint; pays: bigint; hit: boolean }[], rules: Pick<ComboStatus, "pct4" | "pct3">): bigint {
  if (legs.length !== 4) return 0n;
  const hits = legs.filter((l) => l.hit).length;
  const pct = hits === 4 ? rules.pct4 : hits === 3 ? rules.pct3 : 0;
  const profit = legs.reduce((a, l) => a + (l.hit ? l.pays : 0n) - l.cost, 0n);
  if (pct <= 0 || profit <= 0n) return 0n;
  return (profit * BigInt(Math.round(pct * 100))) / 10_000n;
}

/**
 * What the combo would add to a draft: all 4 hit, and 3 of 4 (the smallest
 * of the four ways to miss one, so "about" never promises too much). Both
 * held to what is left today of the coin's cap and of the wallet's cap
 * (the whole wallet cap when the server did not say what is left). Base units.
 */
export function comboEstimate(legs: ComboLeg[], rules: Pick<ComboStatus, "pct4" | "pct3" | "left" | "walletCap" | "walletLeft">): { all: bigint; three: bigint } {
  const inc = legs.filter((l) => l.included);
  if (inc.length !== 4) return { all: 0n, three: 0n };
  const mine = rules.walletLeft ?? (rules.walletCap !== null && rules.walletCap > 0n ? rules.walletCap : null);
  const cap = (v: bigint) => { let x = rules.left !== null && rules.left < v ? rules.left : v; if (mine !== null && x > mine) x = mine; return x < 0n ? 0n : x; };
  const all = comboBonus(inc.map((l) => ({ ...l, hit: true })), rules);
  const threes = inc.map((_, k) => comboBonus(inc.map((l, j) => ({ ...l, hit: j !== k })), rules));
  return { all: cap(all), three: cap(threes.reduce((a, b) => (b < a ? b : a))) };
}

const usdText = (v: number) => (Number.isInteger(v) ? `$${v}` : `$${v.toFixed(2)}`);
const centsText = (v: number) => `$${v.toFixed(2)}`;

/** The sheet's line: "Hit all 4: +$X bonus. 3 of 4: +$Y." Null when no dollar value is known. */
export function comboLine(est: { all: bigint; three: bigint }, usdOf: (u: bigint) => number | null): string | null {
  const a = usdOf(est.all), t = usdOf(est.three);
  if (a === null || a < 0.005) return null;
  return t !== null && t >= 0.005 ? `Hit all 4: +${centsText(a)} bonus. 3 of 4: +${centsText(t)}.` : `Hit all 4: +${centsText(a)} bonus.`;
}

/** What a placed line shows once the ledger has looked at it. Null: nothing to show. */
export function comboTag(row: ComboRow | null | undefined, usdOf: (u: bigint) => number | null): { text: string; state: ComboState; sig?: string } | null {
  if (!row) return null;
  if (row.status === "paid") { const v = usdOf(row.bonus); return { text: v !== null ? `Combo +${centsText(v)} paid` : "Combo paid", state: "paid", ...(row.sig ? { sig: row.sig } : {}) }; }
  if (row.status === "pending" || row.status === "sending") return { text: "Combo pending", state: row.status };
  if (row.status === "cap") return { text: "Combo cap reached today", state: "cap" };
  // Not in the combo: say why, in the app's words (a leg is a point).
  if (row.reason) return { text: `No combo: ${row.reason.replace(/\blegs\b/g, "points").replace(/\bleg\b/g, "point")}`, state: "none" };
  return null;
}

/** "Combo bonus today: $12.40 left". */
export function comboLeftText(s: Pick<ComboStatus, "left">, usdOf: (u: bigint) => number | null): string | null {
  const v = s.left === null ? null : usdOf(s.left);
  return v === null ? null : `Combo bonus today: ${centsText(v)} left`;
}
