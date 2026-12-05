// Your combos on this pot, in the "Your lines" panel: each leg's result, the
// combo's status, and a Settle button when a result is in and the keeper is late.
import { hm } from "./model";

export type ComboRowStatus = "waiting" | "won" | "lost" | "refunded";
export interface ComboRowView {
  key: string;
  /** "Combo from 8:15 PM" */
  title: string;
  status: ComboRowStatus;
  /** One per leg, in order. */
  legs: { t: number; state: "hit" | "miss" | "void" | "waiting"; range: string }[];
  /** "Stake $5.00 · pays $13.10" */
  money: string;
  /** Shown when a settle is due and the keeper is late. */
  settle: { busy: boolean; onClick(): void } | null;
}

const STATUS: Record<ComboRowStatus, string> = { waiting: "Waiting", won: "Won", lost: "Lost", refunded: "Refunded" };
const LEG: Record<ComboRowView["legs"][number]["state"], string> = { hit: "Hit", miss: "Missed", void: "Called off", waiting: "Waiting" };
const MARK: Record<ComboRowView["legs"][number]["state"], string> = { hit: "✓", miss: "✕", void: "–", waiting: "" };

export function ComboRows({ rows }: { rows: ComboRowView[] }) {
  if (!rows.length) return null;
  return (
    <ul className="cone-cbl" aria-label="Your combos">
      {rows.map((c) => (
        <li key={c.key} className={`cone-cbl-row s-${c.status}`}>
          <div className="cone-cbl-top">
            <b>{c.title}</b>
            <span className={`cone-cbl-st s-${c.status}`}>{STATUS[c.status]}</span>
          </div>
          <ol className="cone-cbl-legs">
            {c.legs.map((g) => (
              <li key={g.t} className={`s-${g.state}`} aria-label={`${hm(g.t)} close, ${g.range}: ${LEG[g.state]}`}>
                <i aria-hidden="true">{MARK[g.state]}</i><span>{hm(g.t)}</span>
              </li>
            ))}
          </ol>
          <div className="cone-cbl-foot">
            <small>{c.money}</small>
            {c.settle && <button type="button" className="btn btn-sm" disabled={c.settle.busy} onClick={c.settle.onClick}>{c.settle.busy ? "Settling…" : "Settle now"}</button>}
          </div>
          {c.settle && <p className="u-cap cone-cbl-late">The result is in, but the keeper is late. Anyone can settle it.</p>}
        </li>
      ))}
    </ul>
  );
}
