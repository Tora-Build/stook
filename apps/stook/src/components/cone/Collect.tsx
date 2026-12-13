// "Collect $X" for a finished line: every finished round the line used,
// packed together and signed once, as the statement's Collect does.
import { useState } from "react";
import { PublicKey } from "@solana/web3.js";
import { useWallet } from "@solana/wallet-adapter-react";
import { useCollect, useHoldings } from "../../hooks/useChain";
import { collectPlan } from "../../lib/collect";
import { money } from "./model";

export function CollectButton(p: { mint: PublicKey | null; keys: string[]; payUsd: number; practice: boolean; done: boolean; onDone(): void; empty?: string; label?: string }) {
  const [busy, setBusy] = useState(false);
  const { publicKey } = useWallet();
  const holdings = useHoldings(p.practice ? null : publicKey ?? null);
  const collect = useCollect();
  const text = p.done ? "Collected" : busy ? "Collecting…" : p.payUsd > 0 ? `${p.label ?? "Collect"} ${money(p.payUsd)}` : p.empty ?? "Close the line";
  const go = async () => {
    setBusy(true);
    try {
      if (p.practice) { await new Promise((r) => setTimeout(r, 600)); p.onDone(); return; }
      if (!publicKey || !holdings.data) return;
      const want = new Set(p.keys);
      const plan = collectPlan(holdings.data).filter((h) => want.has(h.pubkey.toBase58()));
      // Nothing left on chain (collected elsewhere): the line is done all the same.
      if (!plan.length || (await collect(plan))) p.onDone();
    } finally { setBusy(false); }
  };
  return <button type="button" className="btn btn-sm cone-collect" disabled={busy || p.done || (!p.practice && !holdings.data)} onClick={go}>{text}</button>;
}
