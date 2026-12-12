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
import { nyWhen } from "../../lib/time";
import type { Pool } from "./usePools";

/** One collected round of a house, from the ledger (infra/ledger/src/houseRounds.mjs). Amounts are base units. */
interface RoundRow { ladder: string; index: number | null; settlesAt: number | null; time: number | null; void: boolean; sent: string; returned: string; net: string; ratio: number | null; total: string }
/** Every round the house's money came home from: what went in, what came back (fees included), the last few rounds. */
interface HouseRounds {
  count: number; won: number; lost: number; voided: number;
  sent: string; returned: string; net: string; ratio: number | null;
  best: RoundRow | null; worst: RoundRow | null; last: RoundRow[];
  /** False while the ledger still reads rounds it indexed before it read house collects. */
  complete: boolean;
}

/** One house's share value, one row a day, and its collected rounds, from the ledger.
 *  Empty rows (and no rounds) when it can't be read; no rounds from a ledger that does not count them. */
export function useHouseHistory(house: string | null) {
  return useQuery({
    queryKey: ["house-history", house],
    queryFn: async (): Promise<{ rows: ShareRow[]; rounds: HouseRounds | null }> => {
      const r = await fetch(`/houses/history?house=${house}`);
      if (!r.ok) return { rows: [], rounds: null };
      const j = (await r.json()) as { rows?: ShareRow[]; rounds?: HouseRounds };
      const rounds = j.rounds && typeof j.rounds.count === "number" && Array.isArray(j.rounds.last) ? j.rounds : null;
      return { rows: Array.isArray(j.rows) ? j.rows : [], rounds };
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
  const history = useHouseHistory(pool.house).data;
  const past = pastReturn(history?.rows ?? []);
  const floors = pool.kind === "floors";
  // Fees under a dollar a round read as noise: leave the tile out.
  const feeUsd = pool.rate !== null ? (Number(pool.feePerRound) / 10 ** pool.decimals) * pool.rate : null;
  const showEarned = pool.feePerRound > 0n && (feeUsd === null || feeUsd >= 1);
  return (<>
    <div className="u-stats">
      <Stat label="Each round gets" value={pool.money(pool.perRound)} sub={pool.perRoundNote} />
      <Stat label="Largest call now" value={bet === "loading" ? "..." : bet === "none" ? <Word>No calls now</Word> : pool.money(bet.cost)} sub={typeof bet === "object" ? "The most one call can spend" : undefined} />
      {pool.waiting > 0n
        ? <Stat label="Waiting to join" value={pool.money(pool.waiting)} sub={floors ? "Joins after the 4 PM bell" : "Joins at 00:00 UTC"} />
        : showEarned && <Stat label="Earned per round" value={`+${pool.money(pool.feePerRound)}`} tone="up" />}
      <Stat label="Past return, yearly" value={past ? rateText(past.rate) : <Word>Not yet</Word>} tone={past && past.rate > 0.0005 ? "up" : past && past.rate < -0.0005 ? "down" : undefined}
        sub={past ? `Last ${past.days} days. Past return, not a promise` : "Not enough history yet"} />
    </div>
    {history?.rounds && <RoundsRecord r={history.rounds} money={pool.money} daily={floors} played={floors ? pool.rounds : null} />}
    {floors && <Backtest />}
  </>);
}

const pctOf = (x: number) => `${x < 0 ? "−" : x > 0 ? "+" : ""}${Math.abs(x * 100).toFixed(Math.abs(x) < 0.01 ? 2 : 1)}%`;

/** What the house put into each round and got back, from the ledger: totals, best and worst, the last few.
 *  `played`: the house's own round count (the card's "N rounds played"), so the two counts are told apart. */
function RoundsRecord({ r, money, daily, played }: { r: HouseRounds; money: (v: bigint) => string; daily: boolean; played: number | null }) {
  // The sign stays on the same line as its number.
  const signed = (s: string) => { const v = BigInt(s); return <span style={{ whiteSpace: "nowrap" }}>{v < 0n ? `−${money(-v)}` : v > 0n ? `+${money(v)}` : money(0n)}</span>; };
  // Every call pays the house a fee, so a round that hands back exactly what
  // went in took no calls.
  const noCalls = (x: RoundRow) => !x.void && x.sent === x.returned;
  const when = (x: RoundRow) => { const t = x.settlesAt ?? x.time; return t ? nyWhen(t, daily ? { month: "short", day: "numeric" } : { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "Round"; };
  const even = r.count - r.won - r.lost - r.voided;
  const parts = [r.won && `${r.won} up`, r.lost && `${r.lost} down`, even && `${even} with no calls`, r.voided && `${r.voided} voided`].filter(Boolean).join(", ");
  const note = r.complete ? null : "Older rounds are still being read, so this may not count them all yet.";
  const line = { margin: "6px 0 0" };
  if (r.count === 0) return <p className="u-cap" style={line}>No rounds collected yet.{note && ` ${note}`}</p>;
  const spread = r.best && r.worst && r.best.ratio !== r.worst.ratio;
  const shown = [...r.last].reverse().slice(0, 5);
  const ofPlayed = played !== null && played > r.count ? ` ${r.count} of the ${played} rounds played are on record.` : "";
  return (
    <section aria-label="Round by round" style={{ marginTop: 10 }}>
      <p className="u-body" style={{ margin: 0 }}>
        Over {r.count} finished round{r.count === 1 ? "" : "s"} on record, the house put in {money(BigInt(r.sent))} and got back {money(BigInt(r.returned))}, fees included: <b className="u-num">{signed(r.net)}</b>{r.ratio !== null && r.ratio !== 0 && <> ({pctOf(r.ratio)})</>}. {parts}.{ofPlayed}
      </p>
      {spread && <p className="u-cap" style={line}>
        Best round {when(r.best!)}: {signed(r.best!.net)} ({pctOf(r.best!.ratio!)}). Worst round {when(r.worst!)}: {signed(r.worst!.net)} ({pctOf(r.worst!.ratio!)}).
      </p>}
      <div style={{ marginTop: 6 }}>
        {shown.length < r.count && <p className="u-cap" style={{ margin: "0 0 2px" }}>Last {shown.length} rounds</p>}
        {shown.map((x) => (
          <div key={x.ladder} className="u-row">
            <div className="u-row-main"><span className="u-row-t">{when(x)}{x.void ? ", voided" : ""}</span><span className="u-cap u-num">{noCalls(x) ? `No calls this round. All ${money(BigInt(x.sent))} came back.` : `In ${money(BigInt(x.sent))}, back ${money(BigInt(x.returned))}.`} Total so far {signed(x.total)}</span></div>
            {noCalls(x) ? <span className="u-cap">No calls</span> : <span className="u-num">{signed(x.net)}</span>}
          </div>
        ))}
      </div>
      {note && <p className="u-cap" style={line}>{note}</p>}
    </section>
  );
}

/** The backtest's worst case, once, as scripts/backtest/README.md states it (results.txt, the shipped rule). */
function Backtest() {
  return (
    <p className="u-cap" style={{ margin: "8px 0 0" }}>
      Backtest, not live results: 4,493 past daily rounds of BTC, ETH, SOL, DOGE, ZEC, SPY and GLD, with bands sized from on-chain volatility, against a trader who knows the price an hour before the close. Before fees, the house lost 16.6% of what it put in per round on average. One round in 20 lost 35.1% or more. Source: scripts/backtest in the <a href="https://github.com/Tora-Build/stook/tree/main/scripts/backtest" target="_blank" rel="noreferrer">code</a>.
    </p>
  );
}

/** A word where a number would go: plain text, not set like a number. */
const Word = ({ children }: { children: string }) => <span className="house-stat-word">{children}</span>;
