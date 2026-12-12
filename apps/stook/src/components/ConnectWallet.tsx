import { useEffect, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { WalletReadyState } from "@solana/wallet-adapter-base";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { WalletMultiButton, useWalletModal } from "@solana/wallet-adapter-react-ui";
import { TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import type { PublicKey } from "@solana/web3.js";
import { EVERY_COIN, isDevnet, mintOf } from "../lib/coins";
import { QUOTE_MINT } from "../lib/config";
import { useUsdRates } from "../lib/usd";
import { short } from "../lib/format";
import { Sheet } from "./ui/Sheet";

const MOBILE = typeof navigator !== "undefined" && /iPhone|iPad|iPod|Android/i.test(navigator.userAgent);
const NO_WALLET = "stook:nowallet";
/** Said on the home page, in the Connect popups and in the Devnet pill's note. */
export const DEVNET_LINE = "Free test coins on Solana devnet. No real money.";

/** A wallet the browser has: an extension that is in, or one that can load. */
function useFound() {
  const { wallets } = useWallet();
  return wallets.some((w) => w.readyState === WalletReadyState.Installed || w.readyState === WalletReadyState.Loadable);
}

/** This page, opened inside Phantom's own browser (for a phone with no wallet). */
function phantomBrowse(): string {
  return `https://phantom.app/ul/browse/${encodeURIComponent(location.href)}?ref=${encodeURIComponent(location.origin)}`;
}

/**
 * Open the way to connect. Every Connect button uses this.
 * A phone with no wallet opens this page in Phantom. A desktop with no wallet
 * gets our own sheet, which says where to get one. Any other browser gets the
 * usual wallet list.
 */
export function useConnect(): () => void {
  const found = useFound();
  const { setVisible } = useWalletModal();
  return () => {
    if (found) setVisible(true);
    else if (MOBILE) location.href = phantomBrowse();
    else window.dispatchEvent(new Event(NO_WALLET));
  };
}

/** The no-wallet sheet. Mount it once; useConnect() opens it. */
export function NoWalletSheet() {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const show = () => setOpen(true);
    window.addEventListener(NO_WALLET, show);
    return () => window.removeEventListener(NO_WALLET, show);
  }, []);
  const close = () => setOpen(false);
  return (
    <Sheet open={open} title="Get a wallet" onClose={close}>
      <div style={{ display: "grid", gap: "var(--s3)" }}>
        <p className="u-body">You need a Solana wallet to place a call.</p>
        {isDevnet && <p className="u-body">{DEVNET_LINE}</p>}
        <a className="u-btn" href="https://phantom.com/download" target="_blank" rel="noopener noreferrer" onClick={close}>Get Phantom</a>
        <Link className="u-btn2" to="/cone?practice=1" onClick={close}>Try the Cone first, no wallet</Link>
        {isDevnet && <p className="u-cap">After you connect, tap Devnet at the top or open Yours to get them.</p>}
        <p className="u-cap">In Phantom, turn on Testnet mode (Settings, Developer settings) to see your test coins.</p>
      </div>
    </Sheet>
  );
}

/** Whole coins the wallet holds, by street coin symbol (and USDC on devnet). */
function useHeld(owner: PublicKey | null) {
  const { connection } = useConnection();
  return useQuery({
    // Under "balance", so a trade or the faucet refreshes it too.
    queryKey: ["balance", "wallet", owner?.toBase58()],
    enabled: !!owner,
    refetchInterval: 30_000,
    queryFn: async () => {
      const bySymbol = new Map<string, string>();
      for (const c of EVERY_COIN) { const m = mintOf(c); if (m) bySymbol.set(m.toBase58(), c.symbol); }
      if (QUOTE_MINT) bySymbol.set(QUOTE_MINT.toBase58(), "USDC");
      const held: Record<string, number> = {};
      for (const programId of [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID]) {
        const r = await connection.getParsedTokenAccountsByOwner(owner!, { programId });
        for (const a of r.value) {
          const info = a.account.data.parsed?.info, sym = info && bySymbol.get(info.mint);
          if (sym) held[sym] = (held[sym] ?? 0) + Number(info.tokenAmount?.uiAmount ?? 0);
        }
      }
      return held;
    },
  });
}

/** The wallet's street coins in dollars, or null while any held coin has no price. */
function useWalletUsd(owner: PublicKey | null): number | null {
  const held = useHeld(owner), rates = useUsdRates();
  if (!held.data || !rates.data) return null;
  let sum = 0;
  for (const [sym, n] of Object.entries(held.data)) {
    if (!n) continue;
    const r = sym === "USDC" ? 1 : rates.data[sym];
    if (r === undefined) return null;
    sum += n * r;
  }
  return sum;
}

const usd = (n: number) => `$${n.toLocaleString("en-US", { minimumFractionDigits: n < 1000 ? 2 : 0, maximumFractionDigits: n < 1000 ? 2 : 0 })}`;

// A phone browser such as Safari has no wallet in it: Phantom's app can't reach
// the page there. So with no wallet found on a phone, the button opens this page
// inside Phantom's own browser, where it connects as usual.
//
// `nav` is the header's button: yellow "Connect" while no wallet is connected,
// then a quiet pill with the wallet's dollars and its short address.
export function ConnectWallet({ children, nav = false }: { children?: ReactNode; nav?: boolean }) {
  const { connected, connecting, publicKey } = useWallet();
  const found = useFound();
  const connect = useConnect();
  const total = useWalletUsd(nav && connected ? publicKey : null);
  if (MOBILE && !found && !connected) {
    return <a className={`wallet-adapter-button wallet-adapter-button-trigger ${nav ? "ss-wallet" : ""}`} href={phantomBrowse()}>Open in Phantom</a>;
  }
  // A desktop with no wallet: our sheet says where to get one.
  if (!found && !MOBILE && !connected) return (
    <button type="button" className={`wallet-adapter-button wallet-adapter-button-trigger ${nav ? "ss-wallet" : ""}`} onClick={connect}>
      {nav ? "Connect" : children ?? "Connect wallet"}
    </button>
  );
  if (!nav) return <WalletMultiButton>{children}</WalletMultiButton>;
  const label = connected && publicKey
    ? <span className="ss-wallet-in"><i className="ss-dot" aria-hidden="true" />{total !== null && <b>{usd(total)}</b>}<span className="ss-addr">{short(publicKey)}</span></span>
    : connecting ? "Connecting" : "Connect";
  return <WalletMultiButton className={`ss-wallet ${connected ? "ss-wallet-on" : ""}`}>{label}</WalletMultiButton>;
}
