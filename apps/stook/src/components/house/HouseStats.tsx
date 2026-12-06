// The house card's four tiles: what each round gets, the biggest bet one
// call can make now, deposits waiting to join (or what it earns a round), and
// the past yearly return from the ledger's daily share values.
import { useQuery } from "@tanstack/react-query";
import { stook } from "@sooth/sdk-solana";
import { Stat } from "../ui";
import { useNow } from "../../hooks/useNow";
import { useRush } from "../../hooks/useRush";
import { bandFor, biggestBet, legState, type Terms } from "../../lib/path";
import { pastReturn, rateText, type ShareRow } from "../../lib/apr";
import type { ConeTable } from "../../lib/rush";
import type { Pool } from "./usePools";

/** One house's share value, one row a day, from the ledger. Empty when it can't be read. */
export function useHouseHistory(house: string | null) {
  return useQuery({
    queryKey: ["house-history", house],
    queryFn: async (): Promise<ShareRow[]> => {
      const r = await fetch(`/houses/history?house=${house}`);
      if (!r.ok) return [];
      const j = (await r.json()) as { rows?: ShareRow[] };
      return Array.isArray(j.rows) ? j.rows : [];
    },
    enabled: !!house,
    staleTime: 5 * 60_000,
    refetchInterval: 30 * 60_000,
    retry: 1,
  });
}

/** Floors' usual call: "near" the likeliest floor, ±3 floors (tent of height 4), as the tower starts. */
function floorsShape(l: stook.LadderAccount): stook.Shape {
  let top = 32, w = -1n;
  for (let i = 0; i < stook.BINS; i++) { const v = l.curve.w[i]!; if (v > w) { w = v; top = i; } }
  const c = Math.max(3, Math.min(stook.BINS - 4, top));
  return stook.tent(c, 4);
}

type Bet = { cost: bigint } | "none" | "loading";

/** The biggest Floors call now on today's round, or "none" when it takes no calls. */
function floorsBet(l: stook.LadderAccount | null | undefined, now: number, fee: Pool["fee"]): Bet {
  if (l === undefined) return "loading";
  if (!l || l.status !== "open" || now >= Number(l.locksAt) || now < Number(l.opensAt)) return "none";
  return biggestBet(l as Terms, floorsShape(l), now, fee ?? undefined) ?? "none";
}

interface Props {
  pool: Pool;
  /** Today's Floors round: null when there is none, undefined while it loads. */
  floorsRound?: stook.LadderAccount | null;
}

export function HouseStats({ pool, floorsRound }: Props) {
  const now = useNow();
  if (pool.kind === "cone" && pool.table) return <ConeStats pool={pool} table={pool.table} />;
  return <Tiles pool={pool} bet={pool.kind === "floors" ? floorsBet(floorsRound, now, pool.fee) : "none"} />;
}

/** The Cone pot: the biggest "pretty sure" band in the next open round, from the rounds the Cone page reads. */
function ConeStats({ pool, table }: { pool: Pool; table: ConeTable }) {
  const d = useRush(table);
  let bet: Bet = d.state === "loading" ? "loading" : "none";
  const col = d.cols.find((c) => !c.past && legState(c.round, d.now) === "open");
  const terms = col ? col.ladder ?? col.mock ?? null : null;
  if (col && terms) {
    const shape = bandFor(col.round, d.price ?? col.round.p0, "pretty").shape;
    bet = biggestBet(terms, shape, d.now, d.transferFee) ?? "none";
  }
  return <Tiles pool={pool} bet={bet} />;
}

function Tiles({ pool, bet }: { pool: Pool; bet: Bet }) {
  const rows = useHouseHistory(pool.house).data ?? [];
  const past = pastReturn(rows);
  const floors = pool.kind === "floors";
  // Fees under a dollar a round read as noise: leave the tile out.
  const feeUsd = pool.rate !== null ? (Number(pool.feePerRound) / 10 ** pool.decimals) * pool.rate : null;
  const showEarned = pool.feePerRound > 0n && (feeUsd === null || feeUsd >= 1);
  return (
    <div className="u-stats">
      <Stat label="Each round gets" value={pool.money(pool.perRound)} sub={pool.perRoundNote} />
      <Stat label="Biggest bet now" value={bet === "loading" ? "..." : bet === "none" ? <Word>No calls now</Word> : pool.money(bet.cost)} sub={typeof bet === "object" ? "One call, this round" : undefined} />
      {pool.waiting > 0n
        ? <Stat label="Waiting to join" value={pool.money(pool.waiting)} sub={floors ? "Joins after the 4 PM bell" : "Joins at 00:00 UTC"} />
        : showEarned && <Stat label="Earned per round" value={`+${pool.money(pool.feePerRound)}`} tone="up" />}
      <Stat label="Past return, yearly" value={past ? rateText(past.rate) : <Word>Not yet</Word>} tone={past && past.rate > 0.0005 ? "up" : past && past.rate < -0.0005 ? "down" : undefined}
        sub={past ? `Last ${past.days} days. Past return, not a promise` : "Not enough history yet"} />
    </div>
  );
}

/** A word where a number would go: plain text, not set like a number. */
const Word = ({ children }: { children: string }) => <span className="house-stat-word">{children}</span>;
