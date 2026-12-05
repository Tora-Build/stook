// One number with its caption on top.
import type { ReactNode } from "react";
import type { Tone } from "./Pill";

export function Stat({ label, value, sub, tone }: { label: ReactNode; value: ReactNode; sub?: ReactNode; tone?: Tone }) {
  const cls = tone === "up" ? "u-up" : tone === "down" ? "u-down" : "";
  return (
    <div className="u-stat">
      <span className="u-cap">{label}</span>
      <span className={`u-h ${cls}`}>{value}</span>
      {sub && <span className="u-cap">{sub}</span>}
    </div>
  );
}
