// The desk before there is anything on it: no wallet yet, a wallet with no
// rounds, the chain still reading, or the chain out of reach. These use the
// kit (components/ui). The old `Empty` stays for List and NotFound.
import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import { Faucet } from "../Faucet";
import { FAUCET_AUTHORITY_BYTES } from "../../lib/config";
import { ConnectEmpty, Empty as UEmpty, Loading } from "../ui";
import { PixelDesk, PixelVault } from "./art";

/** No wallet: one card, one line, the one way in, and quiet links for a look around. */
export function Invite() {
  return (
    <div className="u-card yours-u-empty">
      <ConnectEmpty title="Connect to open your desk" line="Your calls, Cone lines, house money and payouts, in one place. Nothing to sign to look." />
      <p className="yours-u-links"><Link className="u-link" to="/floors">Pick a floor</Link><Link className="u-link" to="/cone">Draw a line</Link><Link className="u-link" to="/how">How it works</Link></p>
    </div>
  );
}

/** Connected, nothing on the books yet: the ways in, as rows. */
export function FirstSteps() {
  return (
    <div className="u-list">
      <div className="u-card yours-u-empty">
        <UEmpty art={<PixelDesk className="yours-u-art" />} title="Nothing on the books yet" line="Pick a floor for today's close, or draw a line through the next hour. Your play shows here, with what it is worth now and what it pays."
          action={<div className="yours-u-acts yours-u-two"><Link className="u-btn" to="/floors">Pick a floor</Link><Link className="u-btn" to="/cone">Draw a line</Link></div>} />
      </div>
      <div className="u-card yours-u-rows">
        {FAUCET_AUTHORITY_BYTES && <div className="u-row"><span className="u-row-main"><span className="u-row-t">Get test coins</span><span className="u-cap">Free on devnet, enough for a few calls.</span><span className="u-cap">In Phantom, turn on Testnet mode (Settings, Developer settings) to see your test coins.</span></span><Faucet /></div>}
        <Link className="u-row" to="/how"><span className="u-row-main"><span className="u-row-t">How the two games work</span><span className="u-cap">Floors: pick where today's price closes. Cone: draw where it goes in the next hour.</span></span><span className="u-row-go" aria-hidden="true">›</span></Link>
        <Link className="u-row" to="/earn"><span className="u-row-main"><span className="u-row-t">Back a house</span><span className="u-cap">It takes the other side of every call and keeps 90% of the fees.</span></span><span className="u-row-go" aria-hidden="true">›</span></Link>
      </div>
    </div>
  );
}

/** An empty tab: the kit's empty state, with one secondary action and an optional link. */
export function TabEmpty({ art, title, line, go, alt }: { art: ReactNode; title: string; line: string; go: EmptyGo; alt?: EmptyGo }) {
  const btn = go.onGo || !go.to ? <button type="button" className="u-btn2" onClick={go.onGo}>{go.label}</button> : <Link className="u-btn2" to={go.to}>{go.label}</Link>;
  return (
    <div className="u-card yours-u-empty">
      <UEmpty art={art} title={title} line={line} action={<div className="yours-u-acts">{btn}{alt?.to && <Link className="u-link" to={alt.to}>{alt.label.replace(/^or /, "Or ")}</Link>}</div>} />
    </div>
  );
}

/** A way forward from an empty card: a link, or a button when `onGo` is set. */
export interface EmptyGo { label: string; to?: string; onGo?: () => void }

function GoBtn({ go, ghost }: { go: EmptyGo; ghost?: boolean }) {
  const cls = `btn btn-sm${ghost ? " btn-ghost" : ""}`, inner = <>{go.label} <span aria-hidden="true">→</span></>;
  return go.onGo || !go.to ? <button className={cls} onClick={go.onGo}>{inner}</button> : <Link className={cls} to={go.to}>{inner}</Link>;
}

/**
 * The street's one empty card: a picture, a heading, one line, up to two ways
 * forward. Used for an empty tab on Yours, the list page while it is closed,
 * and the page that does not exist. `page` makes the heading the page's h1.
 */
export function Empty({ art, kicker, title, line, go, alt, page }: { art: ReactNode; kicker?: string; title: string; line: ReactNode; go: EmptyGo; alt?: EmptyGo; page?: boolean }) {
  const H = page ? "h1" : "h3";
  return (
    <div className={`card yours-empty${page ? " yours-empty-page" : ""}`}>
      <span className="yours-empty-ico">{art}</span>
      <div>
        {kicker && <span className="kicker taxi yours-empty-kick">{kicker}</span>}
        <H>{title}</H><p className="dim">{line}</p>
        <div className="yours-empty-acts"><GoBtn go={go} />{alt && <GoBtn go={alt} ghost />}</div>
      </div>
    </div>
  );
}

export function Skeleton({ n = 2 }: { n?: number }) {
  return <div className="yours-grid">{Array.from({ length: n }, (_, i) => <div key={i} className="u-card"><Loading rows={3} /></div>)}</div>;
}

export function Trouble({ onRetry }: { onRetry: () => void }) {
  return (
    <div className="u-card yours-u-empty">
      <UEmpty art={<PixelVault className="yours-u-art yours-dim-art" />} title="Can't read this account" line="Nothing has moved. Try again in a moment."
        action={<button type="button" className="u-btn2" onClick={onRetry}>Try again</button>} />
    </div>
  );
}
