// Past days: the calendar of rounds, folded at the foot of the coin page.
// It answers "where did each 4 PM close land", so it stays shut until asked
// for (#days), except on a coin with no house, where it is how you fund a day.
import type { ReactNode } from "react";

interface Props { open: boolean; onToggle: (open: boolean) => void; byHand: boolean; children: ReactNode }

export function PastDays({ open, onToggle, byHand, children }: Props) {
  return (
    <details className="u-card house-fold" id="days" open={open} onToggle={(e) => { const o = (e.currentTarget as HTMLDetailsElement).open; if (o !== open) onToggle(o); }}>
      <summary className="house-fold-sum">
        <span className="house-fold-t"><span className="u-h">{byHand ? "Pick a day" : "Past days"}</span><span className="u-cap">{byHand ? "Fund any day up to 31 days out" : "Where each 4 PM close landed"}</span></span>
        <span className="house-fold-chev" aria-hidden="true" />
      </summary>
      {open && <div className="house-fold-body">{children}</div>}
    </details>
  );
}
