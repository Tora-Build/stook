// A test series: a fixed period that lands a round exactly on the settlement
// second the test needs, so tests keep their prices. A day by default: a
// series' rounds trade four periods at most (`roundSpan`) and thin below a
// day (`thinsFor`), so a day-long period gives the hour-long, constant-depth
// round most tests are about. Pass a shorter period for a short series.
import type { PublicKey } from "@solana/web3.js";
import * as L from "../../src/ladder/index";

export const PERIOD = 86_400;
/** Closes that teach a test series about 5% a day, ending 80 minutes
 *  before `before`: the warm-up a series needs to take rounds. Each close
 *  moves ±0.13% per minute of period, so the daily volatility is the same
 *  whatever the period. */
export function warmCloses(indexOf: (at: bigint) => number, closeOf: (i: number) => bigint, before: bigint, p0: bigint) {
  const last = indexOf(before - 80n * 60n);
  const period = Number(closeOf(last + 1) - closeOf(last));
  const up = BigInt(Math.round(Math.exp(0.0013 * Math.sqrt(period / 60)) * 10_000));
  const out: { index: number; at: bigint; price: bigint }[] = [];
  let p = p0;
  for (let i = last - L.WARMUP_OBSERVATIONS; i <= last; i++) {
    out.push({ index: i, at: closeOf(i), price: p });
    p = i % 2 ? (p * up) / 10000n : (p * 10000n) / up;
  }
  return out;
}

export function testSeries(feedId: Uint8Array, quoteMint: PublicKey, settlesAt: bigint, authority: PublicKey, programId: PublicKey, period = PERIOD) {
  const closeSecs = Number(settlesAt % BigInt(period));
  const series = L.deriveSeries(feedId, quoteMint, period, programId);
  const indexOf = (at: bigint) => Number((at - BigInt(closeSecs)) / BigInt(period));
  return {
    series,
    index: indexOf(settlesAt),
    indexOf,
    closeOf: (i: number) => BigInt(i) * BigInt(period) + BigInt(closeSecs),
    createIx: () => L.createSeriesIx({ authority, feedId, quoteMint, periodSecs: period, closeSecs, clock: L.CLOCK_UTC, programId }),
  };
}
