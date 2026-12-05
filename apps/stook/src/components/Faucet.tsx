// Devnet only: hands the connected wallet the test USDC and every street
// coin's devnet twin, in one transaction. The mint authority ships in the
// bundle on purpose: the tokens are worthless and handing them out is the
// faucet's job. Each coin comes as about $1,000 at its live price, so a
// tester holds the same stake in every coin, whatever one coin is worth.
import { useState } from "react";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { useQueryClient } from "@tanstack/react-query";
import { Keypair, type TransactionInstruction } from "@solana/web3.js";
import { TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID, createAssociatedTokenAccountIdempotentInstruction, createMintToInstruction, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { FAUCET_AUTHORITY_BYTES, QUOTE_MINT } from "../lib/config";
import { COINS, mintOf } from "../lib/coins";
import { useToast } from "./Toast";
import { explain, send } from "../lib/chain";
import { useUsdRates } from "../lib/usd";

const WORTH = 1_000;
/** Whole coins worth about `WORTH` dollars, rounded to two significant figures; 10,000 while the price is unknown. */
export function coinsForWorth(usd: number | undefined): number {
  if (!usd || !(usd > 0)) return 10_000;
  const raw = WORTH / usd, scale = 10 ** Math.max(0, Math.floor(Math.log10(raw)) - 1);
  return Math.max(1, Math.round(raw / scale) * scale);
}

/** `row`: the phone's More sheet, where the header has no room for the faucet. */
export function Faucet({ row = false }: { row?: boolean } = {}) {
  const { connection } = useConnection();
  const wallet = useWallet();
  const qc = useQueryClient();
  const toast = useToast();
  const rates = useUsdRates();
  const [busy, setBusy] = useState(false);
  const owner = wallet.publicKey;
  if (!FAUCET_AUTHORITY_BYTES || !owner) return null;

  const mint = async () => {
    setBusy(true);
    try {
      const authority = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(FAUCET_AUTHORITY_BYTES)));
      const ixs: TransactionInstruction[] = [];
      const give = (m: typeof QUOTE_MINT, program: typeof TOKEN_PROGRAM_ID, amount: bigint) => {
        if (!m) return;
        const ata = getAssociatedTokenAddressSync(m, owner, false, program);
        ixs.push(createAssociatedTokenAccountIdempotentInstruction(owner, ata, owner, m, program), createMintToInstruction(m, ata, authority.publicKey, amount, [], program));
      };
      give(QUOTE_MINT, TOKEN_PROGRAM_ID, BigInt(WORTH) * 1_000_000n);
      for (const c of COINS) { const m = mintOf(c); if (m && m.toBase58() !== c.mint) give(m, TOKEN_2022_PROGRAM_ID, BigInt(coinsForWorth(rates.data?.[c.symbol])) * 10n ** BigInt(c.decimals)); }
      // Same sender as every other transaction: sign, broadcast, rebroadcast until confirmed.
      const sig = await send(connection, wallet, ixs, 200_000, [authority]);
      toast.ok(rates.data ? "About $1,000 of each street coin, and 1,000 test USDC, minted" : "10,000 of each street coin, and 1,000 test USDC, minted", sig);
      void qc.invalidateQueries({ queryKey: ["balance"] });
    } catch (e) { toast.err(explain(e)); } finally { setBusy(false); }
  };
  // A stack of gold coins with a plus: free coins, here.
  const coins = (
      <svg viewBox="0 0 12 12" shapeRendering="crispEdges" aria-hidden="true">
        <g fill="#b47416"><rect x="1" y="10" width="7" height="1"/><rect x="1" y="7" width="7" height="1"/><rect x="1" y="4" width="7" height="1"/></g>
        <g fill="#f0a83a"><rect x="1" y="8" width="7" height="2"/><rect x="1" y="5" width="7" height="2"/><rect x="2" y="3" width="5" height="1"/></g>
        <g fill="#ffe3a3"><rect x="2" y="5" width="2" height="1"/><rect x="2" y="8" width="2" height="1"/><rect x="3" y="3" width="2" height="1"/></g>
        <g fill="#5ef0a0"><rect x="9" y="0" width="1" height="3"/><rect x="8" y="1" width="3" height="1"/></g>
      </svg>
  );
  if (row) return (
    <button type="button" className="u-row u-more-row" onClick={mint} disabled={busy}>
      <span className="u-row-ic">{coins}</span>
      <span className="u-row-main"><span className="u-row-t">{busy ? "Minting" : "Get test coins"}</span><span className="u-cap">Free on devnet, about $1,000 of each coin</span></span>
    </button>
  );
  // A little pixel tap: devnet coins on demand.
  return (
    <button className="ss-pill ss-faucet" onClick={mint} disabled={busy} title={`Devnet faucet: about $1,000 each of ${COINS.map((c) => c.symbol).join(" and ")}, and test USDC`}>
      {coins}
      <span>{busy ? "Minting" : "Test coins"}</span>
    </button>
  );
}
