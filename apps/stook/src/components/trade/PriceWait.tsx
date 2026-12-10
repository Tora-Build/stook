// "Why the price waits": on a round past its bell with no price yet, the
// keeper's latest refusal of a CoinGecko price for this close, by gate
// (infra/ladder-crank gecko.mjs GATES). The keeper keeps it per series in a
// file on its box; the ledger serves it and the site's /gecko/gates passes it
// on. Asked once a minute, and only while the round waits.
import type { PublicKey } from "@solana/web3.js";
import { useQuery } from "@tanstack/react-query";
import { stook } from "@sooth/sdk-solana";
import { nyWhen } from "../../lib/time";
import { PoweredByCoinGecko } from "../CoinGeckoCredit";

/** One refusal, as the keeper wrote it. */
export interface GateRefusal {
  instant: number;
  step: "open" | "settle" | "learn";
  gate: "minute" | "point" | "fresh" | "pool" | "chain" | string;
  says: string;
  detail: string;
  numbers: Record<string, number | undefined>;
  first: number;
  last: number;
}

/** How long a refusal stays news: the keeper asks again every few seconds. */
const FRESH_MS = 15 * 60_000;

const hm = (t: number) => nyWhen(t, { hour: "numeric", minute: "2-digit" });
const usd = (v: number, dp: number) => `$${v.toLocaleString("en-US", { minimumFractionDigits: dp, maximumFractionDigits: dp })}`;

/** The latest refusal for this close, if it is recent. */
export function latestFor(list: GateRefusal[] | undefined, settlesAt: number, now = Date.now()): GateRefusal | null {
  const mine = (list ?? []).filter((r) => r.instant === settlesAt && now - r.last < FRESH_MS);
  return mine.sort((a, b) => b.last - a.last)[0] ?? null;
}

/** The refusal in one or two plain sentences, with its numbers. */
export function gateText(r: GateRefusal, dp: number): string {
  const n = r.numbers;
  switch (r.gate) {
    case "point":
      return n.gapSecs ? `CoinGecko has no price yet from ${hm(r.instant)} to ${hm(r.instant + n.gapSecs)} New York.` : "CoinGecko has no price for this close yet.";
    case "pool":
      return n.offPct !== undefined && n.maxPct !== undefined
        ? `CoinGecko's price${n.price ? ` (${usd(n.price, dp)})` : ""} is ${n.offPct.toFixed(2)}% from the coin's deepest Solana pool${n.pool ? ` (${usd(n.pool, dp)})` : ""}. The limit is ${n.maxPct}%.`
        : "CoinGecko's price is too far from the coin's deepest Solana pool.";
    case "fresh":
      return "CoinGecko has no recent price for a late open.";
    case "minute":
      return "The time asked for is not a whole minute.";
    case "chain":
      return "The program did not accept the price.";
    default:
      return r.detail;
  }
}

/** The rule behind each gate, in the app's words (keeper text: gecko.mjs GATES). */
const RULE: Record<string, string> = {
  fresh: "A round that opens late takes a CoinGecko price under 5 minutes old.",
  minute: "A price is for a whole minute.",
  point: "The price is CoinGecko's first price at the close or up to 5 minutes after it.",
  pool: "The price must be within 3% of the coin's deepest Solana pool.",
  chain: "The program must accept the price.",
};

export function PriceWait({ feedId, series, settlesAt, dp }: { feedId: Uint8Array; series: PublicKey; settlesAt: bigint; dp: number }) {
  const coin = stook.postedCoinId(feedId);
  const key = series.toBase58();
  const q = useQuery({
    queryKey: ["gecko-gates", key],
    enabled: !!coin,
    refetchInterval: 120_000,
    retry: false,
    queryFn: async () => {
      const r = await fetch(`/gecko/gates?series=${key}`);
      if (!r.ok) throw new Error("unavailable");
      return (await r.json()) as { refusals: GateRefusal[] };
    },
  });
  const r = coin ? latestFor(q.data?.refusals, Number(settlesAt)) : null;
  if (!r) return null;
  return (
    <section className="price-wait" aria-label="Why the price waits" style={{ margin: "12px 0", padding: "12px 14px", border: "1px solid rgba(255,255,255,0.12)", borderRadius: 12, fontSize: 14, lineHeight: 1.5 }}>
      <h3 style={{ margin: "0 0 6px", fontSize: 15 }}>Why the price waits</h3>
      <p style={{ margin: 0 }}>{gateText(r, dp)} The keeper did not post it.</p>
      <p style={{ margin: "4px 0 0" }} className="dim">Rule: {RULE[r.gate] ?? "The keeper posts a price only after it passes every check."}</p>
      <p style={{ margin: "4px 0 0" }}>Last check {hm(Math.floor(r.last / 1000))} New York. The keeper tries again.</p>
      <p style={{ margin: "6px 0 0" }}><PoweredByCoinGecko /></p>
    </section>
  );
}
