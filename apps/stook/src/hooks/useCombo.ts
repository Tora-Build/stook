// The Cone combo, as a page reads it: today's rules for a series, and the
// combo rows of a wallet matched to its lines by sig. Test coins only: on
// mainnet both stay empty, and so does every combo word on the page.
import { useEffect, useState } from "react";
import { CLUSTER } from "../lib/config";
import { fetchCombo, fetchComboStatus, lineIdOf, type ComboRow, type ComboStatus } from "../lib/combo";

const ON = CLUSTER === "devnet";

/** Today's combo rules for a series, and what is left of the wallet's cap. Null while unknown, when off, or when the server does not answer. */
export function useComboStatus(series: string | null, wallet: string | null = null): ComboStatus | null {
  const [s, setS] = useState<ComboStatus | null>(null);
  useEffect(() => {
    if (!ON || !series) { setS(null); return; }
    const ac = new AbortController();
    const load = () => void fetchComboStatus(series, wallet, ac.signal).then((v) => { if (!ac.signal.aborted) setS(v && v.enabled ? v : null); });
    load();
    const t = setInterval(load, 60_000);
    return () => { ac.abort(); clearInterval(t); };
  }, [series, wallet]);
  return s;
}

/** A wallet's combo rows by the sig of each line given. Empty while unknown or off. */
export function useComboRows(wallet: string | null, sigs: string[]): Map<string, ComboRow> {
  const [rows, setRows] = useState<ComboRow[]>([]);
  const [ids, setIds] = useState<Map<string, string>>(new Map());
  useEffect(() => {
    if (!ON || !wallet) { setRows([]); return; }
    const ac = new AbortController();
    const load = () => void fetchCombo(wallet, ac.signal).then((v) => { if (!ac.signal.aborted && v) setRows(v); });
    load();
    const t = setInterval(load, 30_000);
    return () => { ac.abort(); clearInterval(t); };
  }, [wallet]);
  const key = sigs.join(",");
  useEffect(() => {
    if (!ON || !sigs.length) return;
    let live = true;
    void Promise.all(sigs.map(async (s) => [s, await lineIdOf(s)] as const)).then((pairs) => { if (live) setIds(new Map(pairs)); }).catch(() => {});
    return () => { live = false; };
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
  const byId = new Map(rows.map((r) => [r.lineId, r]));
  const out = new Map<string, ComboRow>();
  for (const [sig, id] of ids) { const r = byId.get(id); if (r) out.set(sig, r); }
  return out;
}
