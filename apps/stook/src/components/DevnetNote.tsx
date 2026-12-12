// The header's Devnet pill. A tap opens a short note: the coins are free test
// coins, there is no real money, and here is the faucet (or Connect first).
import { useEffect, useRef, useState } from "react";
import { useWallet } from "@solana/wallet-adapter-react";
import { useFaucet } from "./Faucet";
import { DEVNET_LINE, useConnect } from "./ConnectWallet";
import { FAUCET_AUTHORITY_BYTES } from "../lib/config";

export function DevnetPill() {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLSpanElement>(null);
  const faucet = useFaucet();
  const connect = useConnect();
  const connected = !!useWallet().publicKey;
  // Lets CSS add the same line to the wallet kit's own Connect popup.
  useEffect(() => {
    document.documentElement.dataset.net = "devnet";
    return () => { delete document.documentElement.dataset.net; };
  }, []);
  useEffect(() => {
    if (!open) return;
    const out = (e: PointerEvent) => { if (box.current && !box.current.contains(e.target as Node)) setOpen(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("pointerdown", out);
    document.addEventListener("keydown", esc);
    return () => { document.removeEventListener("pointerdown", out); document.removeEventListener("keydown", esc); };
  }, [open]);
  return (
    <span className="ss-devnet" ref={box}>
      <button type="button" className="ss-chip" aria-expanded={open} aria-controls="ss-devnet-note" onClick={() => setOpen((v) => !v)}>
        <i className="ss-dot" aria-hidden="true" />Devnet
      </button>
      {open && (
        <div id="ss-devnet-note" className="ss-devnet-note" role="dialog" aria-label="About devnet">
          <p className="ss-devnet-t">{DEVNET_LINE}</p>
          {FAUCET_AUTHORITY_BYTES && (faucet.ready
            ? <button type="button" className="u-btn ss-devnet-go" disabled={faucet.busy} onClick={() => void faucet.mint()}>{faucet.busy ? "Minting" : "Get test coins"}</button>
            : !connected && <>
                <p className="u-cap">Connect a wallet, then get them here.</p>
                <button type="button" className="u-btn ss-devnet-go" onClick={() => { setOpen(false); connect(); }}>Connect</button>
              </>)}
          <p className="u-cap">In Phantom, turn on Testnet mode to see them.</p>
        </div>
      )}
    </span>
  );
}
