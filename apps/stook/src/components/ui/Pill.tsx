// A small status tag with a colored dot. The word carries the meaning; the dot only helps.
import type { ReactNode } from "react";

export type Tone = "up" | "down" | "taxi" | "now" | "live" | "mute";
export function Pill({ tone = "mute", children }: { tone?: Tone; children: ReactNode }) {
  return <span className="u-pill u-micro" data-tone={tone}>{children}</span>;
}
