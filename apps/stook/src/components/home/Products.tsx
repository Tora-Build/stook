// The home page's two products, side by side as equals: the Floors (the
// daily game on the tower) and The Cone (the next hour of a price, a result every
// 15 minutes). Each card has a small live picture, one line, its timing and
// one button.
import { useMemo } from "react";
import { Link } from "react-router-dom";
import { useRush } from "../../hooks/useRush";
import { buildCone } from "../../lib/cone";
import { mockPrice, mockRound } from "../../lib/rushGrid";
import { CONE_TABLES, RUSH, conePath } from "../../lib/rush";
import { fmtAnchor, phaseOf, useFeedQuote, type Quote, type StreetRound } from "./useStreet";

export function Products({ round, now }: { round: StreetRound | undefined; now: number }) {
  const phase = phaseOf(round, now);
  const roundTo = phase === "live" && round?.round ? `/m/${round.round.pubkey.toBase58()}` : "#floor";
  // One price for both cards: the same quote the hero shows. The Cone card uses it when the round follows the same price as the Cone's first table.
  const q = useFeedQuote(round);
  const cone = CONE_TABLES[0]!;
  const zec = round?.anchor.symbol === cone.anchor && q ? q.price : null;
  return (
    <section className="hp" aria-labelledby="hp-h">
      <div className="sec"><h2 id="hp-h">Two ways to play</h2></div>
      <div className="hp-grid">
        <article className="card hp-card hp-floors">
          <FloorsArt round={round} q={q} />
          <div className="hp-copy">
            <span className="kicker taxi">ONCE A DAY</span>
            <h3>Floors</h3>
            <p>Each floor of the tower is a price. Pick the one where today's close lands.</p>
            <span className="hp-when"><i aria-hidden="true" />One call a day. Settles at 4 PM New York.</span>
            {roundTo.startsWith("#")
              ? <a className="btn btn-sm" href={roundTo}>See today's floors <span aria-hidden="true">→</span></a>
              : <Link className="btn btn-sm" to={roundTo}>Pick a floor <span aria-hidden="true">→</span></Link>}
          </div>
        </article>
        <article className="card hp-card hp-cone">
          <ConeArt now={now} zec={zec} />
          <div className="hp-copy">
            <span className="kicker now">EVERY 15 MINUTES</span>
            <h3>The Cone</h3>
            <p>Draw where {CONE_TABLES.length > 1 ? "the price" : cone.anchor} goes in the next hour. One swipe makes four calls.</p>
            <span className="hp-when hp-when-fast"><i aria-hidden="true" />A result every 15 minutes.</span>
            <Link className="btn btn-sm" to={conePath(cone)}>Draw your line <span aria-hidden="true">→</span></Link>
          </div>
        </article>
      </div>
    </section>
  );
}

/** A small tower: nine floors, the lit middle one is the price now. */
function FloorsArt({ round, q }: { round: StreetRound | undefined; q: Quote | null }) {
  const a = round?.anchor;
  const floors = 9, mid = 4;
  return (
    <div className="hp-art hp-art-floors" aria-hidden="true">
      <svg viewBox="0 0 120 132" shapeRendering="crispEdges" className="hp-tower">
        <rect x="52" y="0" width="16" height="10" fill="#2a3758" />
        <rect x="58" y="0" width="4" height="4" fill="#ffc629" />
        <rect x="34" y="10" width="52" height="118" fill="#141f3a" />
        <rect x="34" y="10" width="52" height="2" fill="#2c3d61" />
        {Array.from({ length: floors }, (_, f) => {
          const y = 16 + f * 12, lit = f === mid, near = Math.abs(f - mid) === 1;
          return (
            <g key={f}>
              <rect x="38" y={y} width="44" height="9" fill={lit ? "#ffc629" : near ? "#4a3d14" : "#1d2d50"} />
              {!lit && [42, 52, 62, 72].map((x) => <rect key={x} x={x} y={y + 2} width="6" height="5" fill={near ? "#c88a14" : "#2a3d66"} />)}
            </g>
          );
        })}
        <rect x="26" y="68" width="68" height="2" fill="#62d0ff" />
        <rect x="0" y="128" width="120" height="4" fill="#0a1020" />
      </svg>
      <div className="hp-art-k">
        <span className="hp-now">{q && a ? fmtAnchor(q.price, a.dp) : "…"}</span>
        <span className="hp-art-sub">{a ? `${a.symbol} now` : "price now"}</span>
      </div>
    </div>
  );
}

const W = 300, H = 112, PAD = 8;

/** The crowd's cone for the first table's next hour, from the four open 15-minute rounds. A sample while they warm up. */
function ConeArt({ now, zec }: { now: number; zec: number | null }) {
  const table = CONE_TABLES[0]!;
  const data = useRush(table);
  const live = data.state === "ready" && !!data.price;
  const t15 = Math.floor(now / 15);
  const cone = useMemo(() => {
    const t = now;
    if (live) {
      const rounds = data.cols.filter((c) => !c.past).slice(0, RUSH.columns).map((c) => c.round);
      const c = buildCone(data.price!, t, rounds, 48);
      if (c.knots.length) return c;
    }
    const p = data.price ?? 420, f = p / mockPrice(t);
    const rounds = [1, 2, 3, 4].map((k) => { const r = mockRound(Math.floor(t / RUSH.periodSecs) + k, t); return { ...r, p0: r.p0 * f }; });
    return buildCone(p, t, rounds, 48);
  }, [live, t15, data.price === null]); // eslint-disable-line react-hooks/exhaustive-deps

  const shown = zec ?? data.price;
  const s = cone.samples;
  let lo = Infinity, hi = -Infinity;
  for (const x of s) { lo = Math.min(lo, x.q[0]!); hi = Math.max(hi, x.q[6]!); }
  const span = hi - lo || 1;
  const t0 = s[0]!.t, t1 = s[s.length - 1]!.t || t0 + 1;
  const X = (t: number) => PAD + ((t - t0) / (t1 - t0 || 1)) * (W - 2 * PAD);
  const Y = (p: number) => PAD + (1 - (p - lo) / span) * (H - 2 * PAD);
  const band = (a: number, b: number) => `M${s.map((x) => `${X(x.t).toFixed(1)},${Y(x.q[a]!).toFixed(1)}`).join("L")}L${[...s].reverse().map((x) => `${X(x.t).toFixed(1)},${Y(x.q[b]!).toFixed(1)}`).join("L")}Z`;
  const mid = `M${s.map((x) => `${X(x.t).toFixed(1)},${Y(x.q[3]!).toFixed(1)}`).join("L")}`;
  // A sample hand line through the four closes, a little above, then below the middle: it shows the swipe.
  const k = cone.knots;
  const pts: [number, number][] = [[X(t0), Y(s[0]!.q[3]!)], ...k.map((kn, i): [number, number] => {
    const q = kn.q, p = i % 2 ? q[3]! - (q[3]! - q[2]!) * 0.5 : q[3]! + (q[4]! - q[3]!) * 0.6;
    return [X(kn.t), Y(p)];
  })];
  // A smooth curve through the points (Catmull-Rom as cubic Béziers), like a finger's stroke.
  const f = (n: number) => n.toFixed(1);
  const hand = pts.reduce((d, p, i) => {
    if (i === 0) return `M${f(p[0])},${f(p[1])}`;
    const a = pts[i - 2] ?? pts[i - 1]!, b = pts[i - 1]!, c = pts[i + 1] ?? p;
    return `${d}C${f(b[0] + (p[0] - a[0]) / 6)},${f(b[1] + (p[1] - a[1]) / 6)} ${f(p[0] - (c[0] - b[0]) / 6)},${f(p[1] - (c[1] - b[1]) / 6)} ${f(p[0])},${f(p[1])}`;
  }, "");

  return (
    <div className="hp-art hp-art-cone" aria-hidden="true">
      <svg viewBox={`0 0 ${W} ${H}`} className="hp-conesvg" preserveAspectRatio="none">
        <path d={band(0, 6)} className="hp-c90" />
        <path d={band(1, 5)} className="hp-c80" />
        <path d={band(2, 4)} className="hp-c50" />
        <path d={mid} className="hp-cmid" />
        <path d={hand} className="hp-chand" pathLength={1} />
        {k.map((kn) => { const d = `M${f(X(kn.t))},${f(Y(kn.q[3]!))}h0`; return <g key={kn.key}><path d={d} className="hp-cknot" /><path d={d} className="hp-cknot-in" /></g>; })}
        <path d={`M${f(X(t0))},${f(Y(s[0]!.q[3]!))}h0`} className="hp-cnow" />
      </svg>
      <div className="hp-art-k">
        <span className="hp-now">{shown !== null ? `$${shown.toFixed(2)}` : "…"}</span>
        <span className="hp-art-sub">{table.anchor} now{live ? "" : " · sample cone"}</span>
      </div>
    </div>
  );
}
