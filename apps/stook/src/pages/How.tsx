// How it works: both games, side by side and on equal terms. The street up
// top with one line on what Stook is, then Floors and the Cone in the same
// shape (three steps, how it pays, when it settles, the fee, a drawing you
// can poke), then Earn, then where the prices and the program live, then a
// short FAQ. The Floors drawing is the round page's own Tower in demo mode on
// a made-up round; the Cone drawing is a sketch. Nothing is read or sent.

import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { SOOTH_CORE_PROGRAM_ID } from "@sooth/sdk-solana";
import { COINS, anchorOf } from "../lib/coins";
import { EXPLORER } from "../lib/config";
import { CONE_TABLES, coneHoursText } from "../lib/rush";
import { SURE_C, type SureName } from "../lib/path";
import { SURE_LABEL } from "../components/cone/Parts";
import { Tower } from "../components/Tower";
import { CallKind } from "../components/TowerDesk";
import { useDesk } from "../hooks/useDesk";
import { aboutMultiple, height, makeGrid, nearAt, type Grid } from "../lib/call";
import { Title } from "../components/Title";
import { City } from "../components/City";
import { Seg } from "../components/ui/Seg";
import { IcBell, IcClock, IcCone, IcEarn, IcExternal, IcFloors, IcHouse, IcInfo, IcTicket } from "../components/ui/icons";

// Old links (?step=house, ?step=line, #cone) land on the section that now holds that part.
const STEP_TO: Record<string, string> = { tables: "floors", tower: "floors", line: "floors", call: "floors", bell: "floors", house: "earn", calendar: "earn", statement: "faq", "fine-print": "fair" };
const JUMPS: [string, string][] = [["floors", "Floors"], ["cone", "Cone"], ["earn", "Earn"], ["fair", "Fair and open"], ["faq", "FAQ"]];
const PROGRAM = SOOTH_CORE_PROGRAM_ID.toBase58();
const short = (k: string) => `${k.slice(0, 4)}…${k.slice(-4)}`;

export function How() {
  const [params] = useSearchParams();
  useEffect(() => {
    const step = params.get("step");
    const id = (step && STEP_TO[step]) || (typeof location !== "undefined" ? location.hash.slice(1) : "");
    if (id) setTimeout(() => document.getElementById(id)?.scrollIntoView({ block: "start" }), 60);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const jump = (id: string) => (e: React.MouseEvent) => { e.preventDefault(); document.getElementById(id)?.scrollIntoView({ block: "start", behavior: "smooth" }); history.replaceState(null, "", `#${id}`); };
  const pooled = COINS.some((c) => !!c.anchor.pool);

  return (
    <div className="how">
      <Title text="How it works" />
      <section className="how-hero">
        <City className="how-hero-city" fade="left" px={4} place={{ exchange: 0.86, bull: 0.5, cart: 0.96, sign: 0.42 }} />
        <div className="wrap how-hero-in">
          <span className="kicker taxi how-kick">HOW IT WORKS</span>
          <h1 className="how-h1">Where will it <em>close?</em></h1>
          <p className="how-hero-line">Stook is a prediction market on Solana. You call where a price will be. If you are right, you get paid in the coin.</p>
          <dl className="how-hero-facts">
            <div><dt>Floors</dt><dd>4 PM NY</dd></div>
            <div><dt>Cone</dt><dd>15 MIN</dd></div>
            <div><dt>Fee</dt><dd>2% TO 5%</dd></div>
            <div><dt>Paid in</dt><dd>THE COIN</dd></div>
          </dl>
        </div>
      </section>

      <div className="wrap how-body">
        <nav className="how-jump" aria-label="On this page">
          {JUMPS.map(([id, t]) => <a key={id} href={`#${id}`} onClick={jump(id)}>{t}</a>)}
        </nav>

        <p className="u-body how-intro">There are two games. Both use the same coins: <b>{COINS.map((c) => `${c.symbol} tracks ${anchorOf(c).symbol}`).join(", ")}</b>. You pay in the coin and you win in the coin.</p>

        {/* ── Floors ───────────────────────────────────────────────── */}
        <section className="how-game" id="floors" aria-labelledby="how-floors-h">
          <div className="how-game-text">
            <div className="how-game-head">
              <span className="how-game-ic" aria-hidden="true"><IcFloors size={22} /></span>
              <div><h2 className="u-title" id="how-floors-h">Floors</h2><p className="u-cap">Once a day. Pick where the price closes at 4 PM New York.</p></div>
            </div>
            <ol className="how-steps">
              <Step n={1} icon={<IcFloors size={20} />} t="Pick a floor">Each day is a tower. Every floor is a small price range. Tap the floor where you think the price will close.</Step>
              <Step n={2} icon={<IcTicket size={20} />} t="Pick how sure you are">Tight pays the most, on few floors. Wide pays less, on more floors. You can also pick a range between two prices.</Step>
              <Step n={3} icon={<IcBell size={20} />} t="Wait for the bell">At 4 PM New York the close lands on one floor. If your call covers that floor, you win.</Step>
            </ol>
            <dl className="how-facts">
              <div><dt>How it pays</dt><dd>A call near a price pays most on its own floor and less on each floor away. A range pays the same on every floor in it. Fewer floors pay more.</dd></div>
              <div><dt>When it settles</dt><dd>Every day at 4 PM New York. Trading locks 1 hour before. You can sell your call back until the lock.</dd></div>
              <div><dt>Fee</dt><dd>2% of each trade. It rises to 5% over the last 6 hours.</dd></div>
            </dl>
            <Link className="u-btn how-game-go" to="/floors">Pick a floor</Link>
          </div>
          <figure className="how-pic"><FloorsScene /></figure>
        </section>

        {/* ── Cone ─────────────────────────────────────────────────── */}
        <section className="how-game" id="cone" aria-labelledby="how-cone-h">
          <div className="how-game-text">
            <div className="how-game-head">
              <span className="how-game-ic" aria-hidden="true"><IcCone size={22} /></span>
              <div><h2 className="u-title" id="how-cone-h">Cone</h2><p className="u-cap">Every 15 minutes. Draw where the price goes in the next hour.</p></div>
            </div>
            <ol className="how-steps">
              <Step n={1} icon={<IcCone size={20} />} t="Draw a line">Swipe through the next 4 fifteen-minute closes. Each point on your line is its own call. One signature places them all.</Step>
              <Step n={2} icon={<IcTicket size={20} />} t="Pick how sure you are">This sets the band around each point. A narrow band pays more. A wide band hits more often.</Step>
              <Step n={3} icon={<IcClock size={20} />} t="Watch each point land">Every 15 minutes one point settles. If the price closes inside its band, that point pays.</Step>
            </ol>
            <dl className="how-facts">
              <div><dt>How it pays</dt><dd>Each point pays on its own. Hit 2 of 4 and you collect for 2. Only the points pay, not the line between them.</dd></div>
              <div><dt>When it settles</dt><dd>Every 15 minutes, on the CoinGecko price posted on chain. Add points until 4 minutes before a close. Sell an open point until 2.5 minutes before.</dd></div>
              <div><dt>Fee</dt><dd>2% of each trade. It rises to 5% over the last 15 minutes of a round.</dd></div>
            </dl>
            <p className="u-cap how-tables">{CONE_TABLES.map((t) => `${t.sym} tracks ${t.anchor}${coneHoursText(t) ? `, ${coneHoursText(t)}` : ", all day"}`).join(". ")}.</p>
            <Link className="u-btn how-game-go" to="/cone">Draw a line</Link>
          </div>
          <figure className="how-pic"><ConeScene /></figure>
        </section>

        {/* ── Earn ─────────────────────────────────────────────────── */}
        <section className="how-sec" id="earn" aria-labelledby="how-earn-h">
          <h2 className="u-title" id="how-earn-h">Earn</h2>
          <p className="u-body how-sec-sub">Do not want to call? Be the other side. Your money backs the calls and earns the fees.</p>
          <div className="how-two">
            <div className="u-card how-card">
              <span className="how-card-ic" aria-hidden="true"><IcHouse size={20} /></span>
              <h3 className="u-h">The house, for Floors</h3>
              <p className="u-body">Each coin has one house. It takes the other side of every Floors call and keeps 90% of the fees. Your share of the house is your share of its gains and losses.</p>
            </div>
            <div className="u-card how-card">
              <span className="how-card-ic" aria-hidden="true"><IcEarn size={20} /></span>
              <h3 className="u-h">The pot, for the Cone</h3>
              <p className="u-body">Each Cone coin has one pot. It backs the four open rounds at once, a small part of the pot in each, and keeps 90% of the fees.</p>
            </div>
          </div>
          <p className="u-cap how-risk"><IcInfo size={16} /> Risk: when callers win, the house or pot pays them, so you can lose part of what you put in, but never more. Money moves in or out between rounds.</p>
          <Link className="u-link" to="/earn">Be the house</Link>
        </section>

        {/* ── Fair and open ────────────────────────────────────────── */}
        <section className="how-sec" id="fair" aria-labelledby="how-fair-h">
          <h2 className="u-title" id="how-fair-h">Fair and open</h2>
          <div className="u-card how-list">
            <div className="how-li"><b>Where the prices come from</b><p>Every round settles on the CoinGecko price of its coin's anchor. The price is posted on chain once and never changes.{pooled ? " A coin priced from a Raydium pool uses the pool's average over the last ten minutes." : ""}</p></div>
            <div className="how-li"><b>Who picks the result</b><p>Nobody. The program pays from the posted price alone. Every quote on the site is the program's own math.</p></div>
            <div className="how-li"><b>If a price never comes</b><p>A Floors round can be void a week after its close. The house gets its money back first, and open calls share the rest.</p></div>
            <a className="u-row how-prog" href={EXPLORER("address", PROGRAM)} target="_blank" rel="noreferrer">
              <span className="u-row-main"><span className="u-row-t">The program on Solana Explorer</span><span className="u-cap u-num">{short(PROGRAM)}</span></span>
              <IcExternal size={18} />
            </a>
          </div>
        </section>

        {/* ── FAQ ──────────────────────────────────────────────────── */}
        <section className="how-sec" id="faq" aria-labelledby="how-faq-h">
          <h2 className="u-title" id="how-faq-h">FAQ</h2>
          <div className="u-card how-faq">
            <Q q="Is this real money?">No. The site runs on Solana devnet, a test network. The coins here are test coins and have no value.</Q>
            <Q q="How do I get test coins?">Connect a wallet, then tap <b>Test coins</b> at the top of the page (on a phone, under More). You get about $1,000 of each coin for free. If your wallet has no SOL, you also get a little SOL for network fees.</Q>
            <Q q="My wallet does not show the coins">In Phantom, turn on Testnet mode: Settings, then Developer settings. Your test coins then show up.</Q>
            <Q q="Can I try it without a wallet?">Yes. <Link className="u-link u-nochev" to="/cone?practice=1">Practice the Cone</Link> with made-up money. Nothing is sent.</Q>
            <Q q="What are the fees?">Each trade pays 2%, rising to 5% near the lock. 90% goes to the house or pot, 5% to whoever settles the round, and 5% to the protocol. Solana also takes a tiny network fee in SOL. Some coins take their own fee on every transfer; the site shows it before you sign.</Q>
            <Q q="How do I collect what I won?">Open <Link className="u-link u-nochev" to="/yours">Yours</Link> after the round settles and tap Collect. Thirty days after a close, anyone may send what you are owed to your wallet, so the round can close.</Q>
          </div>
        </section>

        <section className="how-sec" aria-label="Where to go next">
          <div className="how-door">
            <div><h2 className="u-title">Make your call</h2><p className="u-cap">Pick a floor for today's close, or draw the next hour.</p></div>
            <div className="how-door-ctas"><Link className="u-btn" to="/floors">Pick a floor</Link><Link className="u-btn" to="/cone">Draw a line</Link></div>
          </div>
        </section>
      </div>
    </div>
  );
}

function Step({ n, icon, t, children }: { n: number; icon: ReactNode; t: string; children: ReactNode }) {
  return (
    <li className="how-step">
      <span className="how-step-ic" aria-hidden="true">{icon}</span>
      <div><b><span className="how-step-n">{n}.</span> {t}</b><p>{children}</p></div>
    </li>
  );
}

function Q({ q, children }: { q: string; children: ReactNode }) {
  return (
    <details className="how-q">
      <summary><span>{q}</span><span className="how-q-caret" aria-hidden="true">›</span></summary>
      <p>{children}</p>
    </details>
  );
}

// ── the Floors drawing: the round page's Tower on a made-up round ───────────

const DEMO_NOW = 1_790_000_000;
const NO_SIGN = { symbol: "", name: "", paidIn: "", date: "", closes: "" };
const HISTORY: [number, number][] = (() => { let s = 5; const r = () => ((s = (s * 9301 + 49297) % 233280) / 233280 - 0.5); const out: [number, number][] = []; let v = 100; for (let k = 0; k <= 60; k++) { out.push([DEMO_NOW - 3 * 3600 + k * 180, v]); v *= 1 + r() * 0.004; } out.push([DEMO_NOW, 100.6]); return out; })();
const dollars = (u: bigint) => `$${(Number(u) / 100).toFixed(2)}`;

function useDemoGrid(): Grid {
  return useMemo(() => {
    const raw = Array.from({ length: 64 }, (_, i) => { const x = i - 32.4; return Math.exp(-(x * x) / (2 * 2.4 * 2.4)) + 0.02 * Math.exp(-Math.abs(x) / 6) + 1e-4; });
    const tot = raw.reduce((a, b) => a + b, 0), w = raw.map((v) => BigInt(Math.round((v / tot) * 1e18)));
    return makeGrid({ curve: { w, sum: w.reduce((a, b) => a + b, 0n) }, p0: 10_000n, expo: -2, stepBps: 100, dp: 2, keep: [32], all: false });
  }, []);
}
const curves = new WeakMap<Grid, { w: bigint[]; sum: bigint }>();
function curveOf(g: Grid) {
  let c = curves.get(g);
  if (!c) { const w = g.probs.map((p) => BigInt(Math.round(p * 1e18))); c = { w, sum: w.reduce((a, b) => a + b, 0n) }; curves.set(g, c); }
  return c;
}

function FloorsScene() {
  const grid = useDemoGrid(), desk = useDesk(grid);
  useMemo(() => desk.load(nearAt(grid, 32, 3)), []); // eslint-disable-line react-hooks/exhaustive-deps
  const c = desk.pending ? null : desk.call;
  // What 10 dollars wins, from the made-up odds and a 2% fee: a sketch, not a quote.
  const mult = c ? aboutMultiple(curveOf(grid), c, 200) : null;
  const toWin = c && mult ? BigInt(Math.round(10 * mult * 100)) : null;
  const win = useMemo(() => ({ toWin, mult, stale: false, at: (lv: number) => (toWin && c ? (toWin * BigInt(lv)) / BigInt(height(c)) : 0n) }), [toWin, mult, c]);
  return (
    <div className="scene scene-tower">
      <CallKind desk={desk} grid={grid} curve={curveOf(grid)} feeBps={200} at={32} coarse={false} onSure={() => {}} />
      <Tower grid={grid} desk={desk} phase="open" live={100.6} history={HISTORY} now={DEMO_NOW} opened opensAt={DEMO_NOW - 3 * 3600} locksAt={DEMO_NOW + 3600} settlesAt={DEMO_NOW + 2 * 3600}
        settledBin={null} win={win} money={dollars} short={(u) => (Number(u) / 100).toFixed(2)} symbol="$" held={[]} onHeld={() => {}}
        wonText={null} headline={null} all={false} onPicked={() => {}} sign={NO_SIGN} ticker={[]} status="" demo={{ floors: 9 }} />
      <figcaption className="how-pic-cap">Try it: switch Tight, Medium and Wide, or tap a floor. A made-up round, $10 in.</figcaption>
    </div>
  );
}

// ── the Cone drawing: a line through four closes, its bands, and how it went ─

const SURES: SureName[] = ["sure", "pretty", "unsure"];
const GX = [118, 186, 254, 322], NOW_X = 42, MID = 112;
const LINE = [102, 92, 100, 82];      // your points (y, smaller is higher)
const REAL = [107, 80, 122, 52];      // where the price really closed
const SPREAD = [14, 19.8, 24.2, 28];  // each round's usual move, wider further out
const GATE_T = ["+15m", "+30m", "+45m", "+60m"];
const path = (ys: number[]) => `M${NOW_X} ${MID} ` + ys.map((y, i) => `L${GX[i]} ${y}`).join(" ");

function ConeScene() {
  const [sure, setSure] = useState<SureName>("pretty");
  const [ran, setRan] = useState(false);
  const k = SURE_C[sure] / SURE_C.pretty;
  const half = SPREAD.map((s) => s * k);
  const hit = LINE.map((y, i) => Math.abs(REAL[i]! - y) <= half[i]!);
  const hits = hit.filter(Boolean).length;
  const fan = `M${NOW_X} ${MID} ` + GX.map((x, i) => `L${x} ${MID - SPREAD[i]! * 2}`).join(" ") + " " + [...GX].reverse().map((x, j) => `L${x} ${MID + SPREAD[3 - j]! * 2}`).join(" ") + " Z";
  return (
    <div className="scene how-cone-scene">
      <Seg label="How sure" value={sure} onChange={(v) => setSure(v)} options={SURES.map((s) => ({ id: s, label: SURE_LABEL[s] }))} />
      <svg className="how-cone-svg" viewBox="0 0 360 224" role="img" aria-label={`A line through four closes. ${ran ? `${hits} of 4 points hit.` : "Not run yet."}`}>
        <path className="hc-fan" d={fan} />
        {GX.map((x, i) => <g key={x}><line className="hc-gate" x1={x} x2={x} y1={14} y2={204} /><text className="hc-t" x={x} y={220} textAnchor="middle">{GATE_T[i]}</text></g>)}
        {GX.map((x, i) => <rect key={x} className={`hc-band ${ran ? (hit[i] ? "hit" : "miss") : ""}`} x={x - 9} y={LINE[i]! - half[i]!} width={18} height={half[i]! * 2} rx={4} />)}
        <path className="hc-line" d={path(LINE)} />
        {ran && <path className="hc-real" d={path(REAL)} />}
        <circle className="hc-now" cx={NOW_X} cy={MID} r={5} />
        <text className="hc-t" x={NOW_X} y={220} textAnchor="middle">now</text>
        {GX.map((x, i) => <circle key={x} className="hc-pt" cx={x} cy={LINE[i]} r={4.5} />)}
        {ran && GX.map((x, i) => <text key={x} className={`hc-mark ${hit[i] ? "hit" : "miss"}`} x={x} y={Math.min(LINE[i]! - half[i]!, REAL[i]!) - 7} textAnchor="middle">{hit[i] ? "✓" : "✕"}</text>)}
      </svg>
      <div className="how-cone-row">
        <span className="u-body">{ran ? <><b>{hits} of 4 hit.</b> {hits ? `You collect for ${hits}.` : "Nothing to collect."}</> : sure === "sure" ? "Narrow bands. Each hit pays the most." : sure === "unsure" ? "Wide bands. Each hit pays the least." : "Medium bands."}</span>
        <button type="button" className="u-btn2 how-cone-run" onClick={() => setRan(!ran)}>{ran ? "Again" : "Run the hour"}</button>
      </div>
      <figcaption className="how-pic-cap">Try it: pick how sure, then run the hour. A sketch, not real prices.</figcaption>
    </div>
  );
}
