// Are the opening odds right? Every settled round opened with odds on each of
// its 64 floors and closed on one of them. The ledger (infra/ledger,
// calibration.mjs, through the site's /calibration.json) counts, over every
// settled round, how often the close landed where the opening odds said it
// would. This page shows that count: a reliability chart, the headline
// numbers, the sample, and how to read it. Read once; the edge keeps the
// answer ten minutes, so the page never polls.
import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { Title } from "../components/Title";
import { Seg } from "../components/ui";
import { nyWhen } from "../lib/time";
import { COINS, anchorOf, keyOf } from "../lib/coins";

interface Bucket { lo: number; hi: number; bands: number; odds: number | null; hits: number; expected: number; landed: number | null }
interface Central { size: number; held: number | null; hits: number; landed: number | null }
interface Group {
  n: number; from: number | null; to: number | null; thin: boolean;
  brier: number | null; brierEven: number; skill: number | null;
  hitOdds: number | null; hitOddsEven: number;
  buckets: Bucket[]; central: Central[];
}
interface CoinGroup extends Group { game: string; coin: string; symbol: string }
interface Calibration {
  all: Group;
  games: Record<string, Group>;
  coins: CoinGroup[];
  left: { voided: number; waiting: number; unread: number; reasons: Record<string, number> };
  at: number;
}

const GAME_NAME: Record<string, string> = { floors: "Floors", cone: "The Cone", hourly: "Hourly rounds", other: "Other rounds", unknown: "Unknown game" };
const gameName = (g: string) => GAME_NAME[g] ?? g;
/** A game's rounds in a sentence, for a game too small to get its own tab. */
const GAME_ROUND: Record<string, string> = { floors: "Floors round", cone: "Cone round", hourly: "hourly round", other: "other round", unknown: "round of an unknown game" };
const gameRounds = (g: string, n: number) => `${n} ${GAME_ROUND[g] ?? `${g} round`}${n === 1 ? "" : "s"}`;

/** Whether a row's coin and price are one of the street's live tables (lib/coins). */
const isLive = (c: Pick<CoinGroup, "coin" | "symbol">) =>
  COINS.some((x) => keyOf(x) === c.coin && (anchorOf(x).symbol === c.symbol || x.anchor.symbol === c.symbol));

function useCalibration() {
  return useQuery({
    queryKey: ["calibration"],
    queryFn: async (): Promise<Calibration> => {
      const r = await fetch("/calibration.json");
      if (!r.ok) throw new Error(`calibration ${r.status}`);
      const j = (await r.json()) as Calibration;
      if (!j?.all || typeof j.all.n !== "number") throw new Error("calibration: bad answer");
      return j;
    },
    staleTime: 10 * 60_000,
    retry: 1,
  });
}

const pct = (x: number | null, dp = 0) => (x === null ? "–" : `${(x * 100).toFixed(dp)}%`);
const day = (t: number) => nyWhen(t, { month: "short", day: "numeric", year: "numeric" });

/** A rough 95% range for a share `k` of `n` (Wilson). */
function wilson(k: number, n: number): [number, number] {
  if (!n) return [0, 1];
  const z = 1.96, p = k / n, d = 1 + (z * z) / n;
  const mid = (p + (z * z) / (2 * n)) / d, half = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / d;
  return [Math.max(0, mid - half), Math.min(1, mid + half)];
}

/** Predicted against observed, one dot per bucket of floors, with the diagonal a right forecast sits on. */
function Reliability({ g }: { g: Group }) {
  // Buckets under 20 floors stay in the table, not the chart: their ranges are too wide to read.
  const pts = g.buckets.filter((b) => b.bands >= 20 && b.odds !== null);
  const top = Math.min(1, Math.max(0.05, ...pts.map((b) => Math.max(b.odds!, b.landed ?? 0))) * 1.3);
  const W = 360, H = 300, L = 48, R = 16, T = 16, B = 44;
  const x = (v: number) => L + (v / top) * (W - L - R);
  const y = (v: number) => H - B - (v / top) * (H - T - B);
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((f) => f * top);
  return (
    <figure className="cal-chart">
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Opening odds against how often the close landed there">
        {ticks.map((t) => (
          <g key={t}>
            <line x1={x(0)} x2={x(top)} y1={y(t)} y2={y(t)} className="cal-grid" />
            <text x={L - 6} y={y(t) + 4} textAnchor="end" className="cal-tick">{pct(t, top < 0.1 ? 1 : 0)}</text>
            <text x={x(t)} y={H - B + 16} textAnchor="middle" className="cal-tick">{pct(t, top < 0.1 ? 1 : 0)}</text>
          </g>
        ))}
        <line x1={x(0)} y1={y(0)} x2={x(top)} y2={y(top)} className="cal-diag" />
        <text x={x(top) - 4} y={y(top) + 14} textAnchor="end" className="cal-tick">right odds</text>
        {pts.map((b) => {
          const [lo, hi] = wilson(b.hits, b.bands);
          return (
            <g key={b.lo}>
              <line x1={x(b.odds!)} x2={x(b.odds!)} y1={y(lo)} y2={y(Math.min(hi, top))} className="cal-err" />
              <circle cx={x(b.odds!)} cy={y(b.landed!)} r={5} className="cal-dot" />
              <title>{`Floors opened at ${pct(b.lo)} to ${pct(b.hi)}: ${b.bands} floors, average odds ${pct(b.odds, 1)}, the close landed in ${b.hits} (${pct(b.landed, 1)})`}</title>
            </g>
          );
        })}
        <text x={(L + W - R) / 2} y={H - 6} textAnchor="middle" className="cal-axis">Opening odds of a floor</text>
        <text x={12} y={(T + H - B) / 2} textAnchor="middle" className="cal-axis" transform={`rotate(-90 12 ${(T + H - B) / 2})`}>How often the close landed there</text>
      </svg>
      <figcaption className="u-cap">Each dot is a group of floors with similar opening odds. The line through a dot is a rough 95% range. Dots on the diagonal mean the odds were right.</figcaption>
    </figure>
  );
}

function Headlines({ g }: { g: Group }) {
  const [c50, c80] = g.central;
  return (
    <ul className="cal-lines">
      {c50 && c50.landed !== null && <li>The close landed in the middle half of the opening odds in <b>{c50.hits} of {g.n}</b> rounds (<b>{pct(c50.landed)}</b>). Right odds would give about <b>{pct(c50.held)}</b>.</li>}
      {c80 && c80.landed !== null && <li>It landed in the middle 80% in <b>{c80.hits} of {g.n}</b> rounds (<b>{pct(c80.landed)}</b>). Right odds would give about <b>{pct(c80.held)}</b>.</li>}
      {g.hitOdds !== null && <li>The floor the close landed on had opened at <b>{pct(g.hitOdds, 1)}</b> odds on average. Even odds on 64 floors give each <b>{pct(g.hitOddsEven, 1)}</b>.</li>}
      {g.brier !== null && g.skill !== null && <li>Brier score <b>{g.brier.toFixed(3)}</b> (0 is perfect). Even odds score <b>{g.brierEven.toFixed(3)}</b>, so the opening odds score <b>{pct(Math.abs(g.skill))}</b> {g.skill >= 0 ? "better" : "worse"} than even odds.</li>}
    </ul>
  );
}

function BucketTable({ g }: { g: Group }) {
  return (
    <table className="cal-table">
      <thead><tr><th>Opening odds</th><th>Floors</th><th>Average odds</th><th>Landings expected</th><th>Landed</th></tr></thead>
      <tbody>
        {g.buckets.map((b) => (
          <tr key={b.lo}>
            <td>{pct(b.lo)} to {b.hi >= 1 ? "100%" : pct(b.hi)}</td>
            <td>{b.bands}</td>
            <td>{pct(b.odds, 1)}</td>
            <td>{b.expected.toFixed(1)}</td>
            <td>{b.hits}{b.landed !== null && <> ({pct(b.landed, 1)})</>}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function Calibration() {
  const q = useCalibration();
  const d = q.data;
  const games = useMemo(() => (d ? Object.entries(d.games).filter(([, g]) => g.n >= 10) : []), [d]);
  // A game under 10 rounds gets no tab, but the sample line still names it, so the counts add up to the total.
  const small = useMemo(() => (d ? Object.entries(d.games).filter(([, g]) => g.n > 0 && g.n < 10) : []), [d]);
  const [pick, setPick] = useState("all");
  const g = !d ? null : pick === "all" ? d.all : d.games[pick] ?? d.all;
  // Live tables first; each part keeps the ledger's order (most rounds first).
  const coins = useMemo(() => {
    const rows = d ? d.coins.filter((c) => pick === "all" || c.game === pick).map((c) => ({ ...c, live: isLive(c) })) : [];
    return [...rows.filter((c) => c.live), ...rows.filter((c) => !c.live)];
  }, [d, pick]);
  const leftOut = d ? Object.entries(d.left.reasons) : [];

  return (
    <div className="wrap cal-page">
      <Title text="Are the odds right?" />
      <h1 className="u-display">Are the odds right?</h1>
      <p className="u-body cal-lead">
        Every round opens with odds on each of its 64 floors. If the odds are right, floors opened at about 5% should catch the close about 5% of the time.
        This page counts how every settled round landed.
      </p>

      {q.isLoading && <p className="u-body">Counting past rounds…</p>}
      {q.isError && <p className="u-body">The count is not available just now. Try again in a few minutes.</p>}

      {d && g && (
        <>
          {games.length > 1 && (
            <Seg label="Game" value={pick} onChange={setPick} options={[{ id: "all", label: "All games" }, ...games.map(([k]) => ({ id: k, label: gameName(k) }))]} />
          )}

          {g.n === 0 ? (
            <p className="u-body cal-thin">No settled round has its opening odds read yet. The ledger reads them a few at a time; check back soon.</p>
          ) : (
            <>
              <p className="u-body cal-sample">
                <b>{g.n}</b> settled round{g.n === 1 ? "" : "s"}{g.from && g.to ? <>, {day(g.from)} to {day(g.to)}</> : null}.
                {pick === "all" && games.length > 1 && <> {[...games.map(([k, x]) => `${gameName(k)}: ${x.n}`), ...small.map(([k, x]) => gameRounds(k, x.n))].join(", ")}.</>}
              </p>
              {g.thin && <p className="u-body cal-thin">Only {g.n} round{g.n === 1 ? "" : "s"} so far. That is too few to judge the odds; these numbers will move as more rounds settle.</p>}

              <Headlines g={g} />
              <Reliability g={g} />
              <BucketTable g={g} />

              {coins.length > 0 && (
                <>
                  <h2 className="u-title cal-h2">By game and coin</h2>
                  <table className="cal-table">
                    <thead><tr><th>Game</th><th>Price</th><th>Rounds</th><th>Middle half</th><th>Middle 80%</th><th>Odds of the landing floor</th></tr></thead>
                    <tbody>
                      {coins.map((c) => (
                        <tr key={`${c.game}:${c.coin}:${c.symbol}`} className={c.thin ? "cal-thin-row" : ""}>
                          <td>{gameName(c.game)}</td>
                          <td>{c.symbol}{!c.live && c.symbol !== "earlier feed" && <> <span className="u-cap">earlier table</span></>}</td>
                          <td>{c.n}{c.thin && " (few)"}</td>
                          <td>{pct(c.central[0]?.landed ?? null)} <span className="u-cap">of {pct(c.central[0]?.held ?? null)}</span></td>
                          <td>{pct(c.central[1]?.landed ?? null)} <span className="u-cap">of {pct(c.central[1]?.held ?? null)}</span></td>
                          <td>{pct(c.hitOdds, 1)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  <p className="u-cap">"(few)" marks fewer than 30 rounds: too few to judge on their own.</p>
                  {coins.some((c) => !c.live) && <p className="u-cap">Rows marked earlier are tables that are no longer live.</p>}
                </>
              )}
            </>
          )}

          <h2 className="u-title cal-h2">How to read this</h2>
          <ul className="cal-lines">
            <li>The odds here are the ones each round opened with, read from the chain: before anyone traded.</li>
            <li>The middle half is the run of floors around the center that held at least half of the opening odds. If the odds are right, the close lands there about half the time. Much less means the odds were too narrow; much more means too wide.</li>
            <li>On the chart, a dot above the diagonal means those floors caught the close more often than their odds said. A dot below means less often.</li>
            <li>Floors in one round are not independent, and a short sample swings. Read the ranges, not just the dots.</li>
            <li>Voided rounds count for nothing. A past result is not a promise for the next round.</li>
          </ul>

          <p className="u-cap cal-foot">
            {d.left.voided > 0 && <>{d.left.voided} voided round{d.left.voided === 1 ? "" : "s"} left out. </>}
            {d.left.unread > 0 && <>{d.left.unread} settled round{d.left.unread === 1 ? "" : "s"} left out because their opening odds could not be read exactly ({leftOut.map(([why, n]) => `${why}: ${n}`).join(", ")}). </>}
            {d.left.waiting > 0 && <>{d.left.waiting} more still to be read. </>}
            Counted {nyWhen(d.at, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })} New York time. <Link to="/how">How the game works ›</Link>
          </p>
        </>
      )}
    </div>
  );
}
