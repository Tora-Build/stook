// Devnet only: hands the connected wallet the test USDC and every street
// coin's devnet twin, in one transaction. The mint authority ships in the
// bundle on purpose: the tokens are worthless and handing them out is the
// faucet's job. Each coin comes as about $1,000 at its live price, so a
// tester holds the same stake in every coin, whatever one coin is worth.
// A wallet with no SOL gets a little too, so it can pay the network fee.
import { useState } from "react";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { useQueryClient } from "@tanstack/react-query";
import { Keypair, SystemProgram, type TransactionInstruction } from "@solana/web3.js";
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

const LAMPORTS = 1_000_000_000;
/** Under this, the wallet cannot pay the fee: the faucet adds SOL too. */
const LOW_SOL = 0.01 * LAMPORTS;
/** The faucet pays the fee and sends SOL itself while it holds at least this. */
const AUTHORITY_FLOOR = 0.2 * LAMPORTS;
const GIFT_SOL = 0.05 * LAMPORTS;

/**
 * The faucet, for any button that wants it: the header pill, the phone's More
 * sheet, a ticket or sheet that is short of coins. `ready`: devnet with a
 * faucet key, and a wallet connected. `mint` refreshes every ["balance"] query.
 */
export function useFaucet(): { ready: boolean; busy: boolean; mint: () => Promise<void> } {
  const { connection } = useConnection();
  const wallet = useWallet();
  const qc = useQueryClient();
  const toast = useToast();
  const rates = useUsdRates();
  const [busy, setBusy] = useState(false);
  const owner = wallet.publicKey;
  const ready = !!FAUCET_AUTHORITY_BYTES && !!owner;

  const mint = async () => {
    if (!FAUCET_AUTHORITY_BYTES || !owner || busy) return;
    setBusy(true);
    try {
      const authority = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(FAUCET_AUTHORITY_BYTES)));
      // A fresh wallet has no SOL, so it cannot pay the fee. Then the faucet
      // pays the fee and sends a little SOL, or asks devnet for an airdrop.
      let payer = owner, gift = false;
      if ((await connection.getBalance(owner, "confirmed")) < LOW_SOL) {
        if ((await connection.getBalance(authority.publicKey, "confirmed")) >= AUTHORITY_FLOOR) { payer = authority.publicKey; gift = true; }
        else {
          try {
            const sig = await connection.requestAirdrop(owner, LAMPORTS);
            const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
            const r = await connection.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, "confirmed");
            if (r.value.err) throw new Error("airdrop failed");
            gift = true;
          } catch {
            toast.err("Free devnet SOL is busy. Get some at faucet.solana.com, then tap again.");
            return;
          }
        }
      }
      const ixs: TransactionInstruction[] = [];
      const give = (m: typeof QUOTE_MINT, program: typeof TOKEN_PROGRAM_ID, amount: bigint) => {
        if (!m) return;
        const ata = getAssociatedTokenAddressSync(m, owner, false, program);
        ixs.push(createAssociatedTokenAccountIdempotentInstruction(payer, ata, owner, m, program), createMintToInstruction(m, ata, authority.publicKey, amount, [], program));
      };
      give(QUOTE_MINT, TOKEN_PROGRAM_ID, BigInt(WORTH) * 1_000_000n);
      for (const c of COINS) { const m = mintOf(c); if (m && m.toBase58() !== c.mint) give(m, TOKEN_2022_PROGRAM_ID, BigInt(coinsForWorth(rates.data?.[c.symbol])) * 10n ** BigInt(c.decimals)); }
      if (payer.equals(authority.publicKey)) ixs.push(SystemProgram.transfer({ fromPubkey: authority.publicKey, toPubkey: owner, lamports: GIFT_SOL }));
      // Same sender as every other transaction: sign, broadcast, rebroadcast until confirmed.
      const sig = await send(connection, wallet, ixs, 200_000, [authority], { feePayer: payer });
      toast.ok(gift ? "Test coins and a little SOL for fees are in your wallet"
        : rates.data ? "About $1,000 of each street coin, and 1,000 test USDC, minted" : "10,000 of each street coin, and 1,000 test USDC, minted", sig);
    } catch (e) { toast.err(explain(e)); } finally {
      setBusy(false);
      void qc.invalidateQueries({ queryKey: ["balance"] });
    }
  };
  return { ready, busy, mint };
}

/** `row`: the phone's More sheet, where the header has no room for the faucet. */
export function Faucet({ row = false }: { row?: boolean } = {}) {
  const { ready, busy, mint } = useFaucet();
  if (!ready) return null;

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
    <button type="button" className="u-row u-more-row" onClick={() => void mint()} disabled={busy}>
      <span className="u-row-ic">{coins}</span>
      <span className="u-row-main"><span className="u-row-t">{busy ? "Minting" : "Get test coins"}</span><span className="u-cap">Free on devnet, about $1,000 of each coin</span></span>
    </button>
  );
  // A little pixel tap: devnet coins on demand.
  return (
    <button className="ss-pill ss-faucet" onClick={() => void mint()} disabled={busy} title={`Devnet faucet: about $1,000 each of ${COINS.map((c) => c.symbol).join(" and ")}, and test USDC`}>
      {coins}
      <span>{busy ? "Minting" : "Test coins"}</span>
    </button>
  );
}
