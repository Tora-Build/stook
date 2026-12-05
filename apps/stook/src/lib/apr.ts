// A house's past return, as a yearly rate, from the ledger's daily share
// values (/houses/history). Pure: no React, no fetches, no relative imports,
// so `node src/lib/apr.check.ts` can run it.
//
// The rate compounds: a share worth 1% more after 7 days is about 68% a
// year, (1.01)^(365/7) - 1. It looks back 30 days when there are rows that
// old, else 7 days. With under 7 days of rows there is no rate.

/** One day's row: the day (unix days) and one share's value (any fixed scale). */
export interface ShareRow { day: number; sharePrice: string | number | bigint }

export const MIN_DAYS = 7;
export const LONG_DAYS = 30;

export interface PastReturn {
  /** Yearly rate: 0.68 is 68%. */
  rate: number;
  /** The days the rate is measured over (7 or more). */
  days: number;
  /** The window asked for: 30 when rows that old exist, else 7. */
  window: 7 | 30;
}

const big = (v: ShareRow["sharePrice"]): bigint | null => {
  try { const b = typeof v === "bigint" ? v : BigInt(typeof v === "number" ? Math.round(v) : v); return b > 0n ? b : null; } catch { return null; }
};

/** The yearly rate over the last 30 days (or 7), or null with under 7 days of rows. */
export function pastReturn(rows: readonly ShareRow[]): PastReturn | null {
  const ok = rows.filter((r) => Number.isInteger(r.day) && big(r.sharePrice) !== null).sort((a, b) => a.day - b.day);
  const last = ok[ok.length - 1];
  if (!last) return null;
  const window: 7 | 30 = ok.some((r) => r.day <= last.day - LONG_DAYS) ? LONG_DAYS : MIN_DAYS;
  // The newest row at least `window` days before the last one.
  let base: ShareRow | undefined;
  for (const r of ok) if (r.day <= last.day - window) base = r;
  if (!base) return null;
  const p0 = big(base.sharePrice)!, p1 = big(last.sharePrice)!;
  const days = last.day - base.day;
  // The ratio in bigint first, so large share values keep their precision.
  const ratio = Number((p1 * 1_000_000_000n) / p0) / 1e9;
  const rate = ratio === 1 ? 0 : Math.pow(ratio, 365 / days) - 1;
  return { rate, days, window };
}

/** "+68.0%", "−40.8%", "over 1,000%"; never a raw float. */
export function rateText(rate: number): string {
  if (!Number.isFinite(rate) || rate > 10) return "over 1,000%";
  const pct = rate * 100;
  if (Math.abs(pct) < 0.05) return "0%";
  return `${pct > 0 ? "+" : "−"}${Math.abs(pct).toLocaleString("en-US", { maximumFractionDigits: 1, minimumFractionDigits: 1 })}%`;
}
