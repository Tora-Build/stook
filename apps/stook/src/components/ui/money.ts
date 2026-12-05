// Small money said plainly: "under $0.01", never the subscript-zero style.
import { fmtUsd } from "../../lib/usd";

export function tinyUsd(v: number): string {
  if (v !== 0 && Math.abs(v) < 0.01) return v < 0 ? "under −$0.01" : "under $0.01";
  return fmtUsd(v);
}
