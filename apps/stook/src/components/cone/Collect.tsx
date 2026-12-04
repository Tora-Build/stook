// "Collect $X" for a finished line: every finished round the line used,
// collected with the same transactions as the statement's Collect.
import { useState } from "react";
import { PublicKey } from "@solana/web3.js";
import { useWallet } from "@solana/wallet-adapter-react";
import { useHoldings, useMint, useSend } from "../../hooks/useChain";
import { collectPlan, collectTxs } from "../../lib/collect";
import { mintOf } from "../../lib/coins";
import { rushCoin } from "../../lib/rush";
import { money } from "./model";

export function CollectButton(p: { keys: string[]; payUsd: number; practice: boolean; done: boolean; onDone(): void; empty?: string }) {
  const [busy, setBusy] = useState(false);
  const { publicKey } = useWallet();
  const holdings = useHoldings(p.practice ? null : publicKey ?? null);
  const mint = useMint(p.practice ? null : mintOf(rushCoin));
  const send = useSend("Collected");
  const text = p.done ? "Collected" : busy ? "Collecting…" : p.payUsd > 0 ? `Collect ${money(p.payUsd)}` : p.empty ?? "Close the line";
  const go = async () => {
    if (p.practice) { setBusy(true); await new Promise((r) => setTimeout(r, 600)); setBusy(false); p.onDone(); return; }
    const tp = mint.data?.tokenProgram;
    if (!publicKey || !tp || !holdings.data) return;
    const want = new Set(p.keys);
    const plan = collectPlan(holdings.data).filter((h) => want.has(h.pubkey.toBase58()));
    setBusy(true);
    try {
      for (const h of plan) for (const tx of collectTxs(h, publicKey, tp as PublicKey)) await send.mutateAsync(tx);
      p.onDone();
    } catch { /* the toast says why */ } finally { setBusy(false); }
  };
  return <button type="button" className="btn btn-sm cone-collect" disabled={busy || p.done || (!p.practice && !holdings.data)} onClick={go}>{text}</button>;
}
