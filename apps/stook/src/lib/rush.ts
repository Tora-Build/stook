// The Cone's tables: one 15-minute series per table. Each series settles on
// its anchor's CoinGecko price, posted on chain. A round trades for about an
// hour, and a new one opens every 15 minutes, so four rounds take calls at
// once. The daily tables (lib/coins) are not touched: a Cone series is a
// second series on the same coin, period 900 s, found by its own address.
//
// The build lists the tables in VITE_CONE_SERIES as [{sym, series, anchor, hours}].
// `hours` ("09:30-16:00", New York, trading days) matches the keeper's
// RUSH_HOURS_<COIN>: outside it the table is closed. Missing: always open.
// Unset, there is one table: ZCAT on ZEC, its series derived from the ZCAT
// mint (so no devnet address lives in the repo).
import { PublicKey } from "@solana/web3.js";
import { stook } from "@sooth/sdk-solana";
import { anchorOf, coinBySymbol, mintOf, type Coin } from "./coins";
import { drainUntil, hoursText, nextCallsStart, nyLabel, parseConeSeries, parseHours, type ConeTableSpec, type Hours } from "./rushGrid";

export { inHours, newYorkTime, nextHoursStart, roundInHours, tradingDay, type Hours } from "./rushGrid";

export const RUSH = {
  periodSecs: 900,
  /** Rounds taking calls at once. */
  columns: 4,
} as const;

/** One Cone table: a coin, the price it follows, and its 15-minute series. */
export interface ConeTable {
  /** The coin calls are paid in, as the page's address names it (?t=ZCAT). */
  sym: string;
  /** The price the rounds follow (ZEC, NVDAx). */
  anchor: string;
  coin: Coin | undefined;
  /** The series' address on this cluster, or null when it is not known here. */
  series: PublicKey | null;
  /** New York hours the table runs in, or null for always. */
  hours: Hours | null;
}

/** The ZCAT table's series, derived: ZEC's posted CoinGecko feed, the ZCAT mint, 900 s. */
function zcatSeries(c: Coin | undefined): PublicKey | null {
  const m = c ? mintOf(c) : null;
  return m ? stook.deriveSeries(stook.postedFeedId("zcash"), m, RUSH.periodSecs) : null;
}

const key = (s: string | null): PublicKey | null => { try { return s ? new PublicKey(s) : null; } catch { return null; } };

function tableOf(spec: ConeTableSpec): ConeTable {
  const coin = coinBySymbol(spec.sym);
  const series = key(spec.series) ?? (spec.sym === "ZCAT" ? zcatSeries(coin) : null);
  return { sym: coin?.symbol ?? spec.sym, anchor: spec.anchor ?? (coin ? anchorOf(coin).symbol : spec.sym), coin, series, hours: parseHours(spec.hours) };
}

const DEFAULT: ConeTableSpec[] = [{ sym: "ZCAT", series: null, anchor: "ZEC", hours: null }];

/** The Cone's tables in this build, in the picker's order. Never empty. */
export const CONE_TABLES: ConeTable[] = parseConeSeries(import.meta.env.VITE_CONE_SERIES, DEFAULT).map(tableOf);

/** The table `sym` names, or the first one. */
export const coneTable = (sym: string | null | undefined): ConeTable =>
  CONE_TABLES.find((t) => !!sym && t.sym.toUpperCase() === sym.toUpperCase()) ?? CONE_TABLES[0]!;

/** Every Cone series on this cluster: calls in these rounds are Cone calls. */
export const coneSeriesKeys = (): PublicKey[] => CONE_TABLES.flatMap((t) => (t.series ? [t.series] : []));

/** The table a series belongs to. */
export const tableOfSeries = (s: PublicKey): ConeTable | undefined => CONE_TABLES.find((t) => t.series?.equals(s));

/** The Cone page for a table. The first table keeps the plain /cone. */
export const conePath = (t: ConeTable, extra?: Record<string, string>): string => {
  const q = new URLSearchParams(t === CONE_TABLES[0] ? {} : { t: t.sym });
  for (const [k, v] of Object.entries(extra ?? {})) q.set(k, v);
  const s = q.toString();
  return s ? `/cone?${s}` : "/cone";
};

/**
 * Is the table taking calls at `now` (unix seconds)? Closed outside its hours,
 * and also after the day's last round locks. Closed: when it opens, and that
 * time as "Mon 9:30 AM" (New York).
 */
export function coneOpen(t: ConeTable, now: number): { open: true } | { open: false; opensAt: number; label: string } {
  const at = nextCallsStart(t.hours, now, RUSH.periodSecs, Number(stook.roundSpan(RUSH.periodSecs)));
  return at === null ? { open: true } : { open: false, opensAt: at, label: nyLabel(at, now) };
}

/** "9:30 AM to 4 PM New York, trading days", or null for a table that is always open. */
export const coneHoursText = (t: ConeTable): string | null => (t.hours ? hoursText(t.hours) : null);

/** The daily reset of the Cone pots: while it cuts the next four closes short, when the full cone is back. */
export function coneDrain(now: number): { until: number } | null {
  const until = drainUntil(now, RUSH.periodSecs, RUSH.columns);
  return until === null ? null : { until };
}

/** The indices to read at `now`: the last close (for its result) and the next four. */
export function rushIndices(s: Pick<stook.SeriesAccount, "periodSecs" | "closeSecs" | "clock">, now: number): { past: number; next: number[] } {
  const past = stook.indexAtOrBefore(s, BigInt(now));
  return { past, next: Array.from({ length: RUSH.columns }, (_, k) => past + 1 + k) };
}

/** `?mock=1` (or 2, which also keeps the last result on screen). Dev builds only. */
export function rushMock(search: string): 0 | 1 | 2 {
  if (!import.meta.env.DEV) return 0;
  const v = new URLSearchParams(search).get("mock");
  return v === "2" ? 2 : v ? 1 : 0;
}

/** The first table's series. Kept for older callers; new code takes a table. */
export const rushSeries = (): PublicKey | null => CONE_TABLES[0]!.series;
