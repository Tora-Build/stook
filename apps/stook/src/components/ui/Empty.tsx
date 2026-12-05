// An empty state: a small picture, what is missing, why, and one way forward.
import type { ReactNode } from "react";

export function Empty({ art, title, line, action }: { art?: ReactNode; title: ReactNode; line?: ReactNode; action?: ReactNode }) {
  return (
    <div className="u-empty">
      {art && <div className="u-empty-art" aria-hidden="true">{art}</div>}
      <p className="u-h">{title}</p>
      {line && <p className="u-cap">{line}</p>}
      {action}
    </div>
  );
}
