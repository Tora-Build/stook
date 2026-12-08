import { PublicKey } from "@solana/web3.js";

const env = import.meta.env;

/** The cluster: VITE_CLUSTER, else devnet when the build carries devnet mints. */
export const CLUSTER: "devnet" | "mainnet-beta" = env.VITE_CLUSTER === "devnet" || (!env.VITE_CLUSTER && env.VITE_DEVNET_MINTS) ? "devnet" : "mainnet-beta";
const PUBLIC_RPC = `https://api.${CLUSTER}.solana.com`;
// On devnet the default is a keyed proxy (an Alchemy endpoint behind a Worker);
// the public endpoint rate-limits a browser after a few reads. Mainnet sets its own.
export const RPC_URL: string = env.VITE_RPC_URL || (CLUSTER === "devnet" ? "https://soo-rpc.zak-a35.workers.dev" : PUBLIC_RPC);
/**
 * The app's RPC fetch. On devnet, reads go to the public endpoint first: it
 * costs nothing, and its limit is per visitor. When it answers 429, the
 * request goes to the keyed proxy (RPC_URL), and so does every request for
 * the next minute. The proxy is a Worker, and the free plan allows 100k
 * Worker requests a day for the whole site, so it is the reserve, not the road.
 */
let proxyUntil = 0;
export const rpcFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
  if (CLUSTER !== "devnet" || RPC_URL === PUBLIC_RPC || typeof input !== "string" || !input.startsWith(RPC_URL)) return fetch(input, init);
  const pub = PUBLIC_RPC + input.slice(RPC_URL.length);
  if (Date.now() >= proxyUntil) {
    const r = await fetch(pub, init).catch(() => null);
    if (r && r.status !== 429) return r;
    proxyUntil = Date.now() + 60_000;
  }
  return fetch(input, init);
};
/** Confirmations subscribe over a websocket the HTTP proxy cannot carry. */
export const WS_URL: string = env.VITE_WS_URL || `wss://api.${CLUSTER}.solana.com/`;
/** For getProgramAccounts only; see lib/chain. */
export const SCAN_RPC_URL: string = env.VITE_SCAN_RPC_URL || PUBLIC_RPC;
export const QUOTE_MINT: PublicKey | null = env.VITE_QUOTE_MINT ? new PublicKey(env.VITE_QUOTE_MINT) : null;
/** The test-coin faucet's mint authority. Empty (always on mainnet) hides every test-coin hint. */
export const FAUCET_AUTHORITY_BYTES: string = import.meta.env.VITE_CLUSTER === "mainnet-beta" ? "" : CLUSTER === "devnet" ? env.VITE_FAUCET_AUTHORITY_BYTES || "" : "";
export const EXPLORER = (kind: "address" | "tx", id: string) => `https://explorer.solana.com/${kind}/${id}${CLUSTER === "devnet" ? "?cluster=devnet" : ""}`;

/** Pyth's push oracle: one `PriceUpdateV2` per feed, refreshed by Pyth's own keeper. */
export const PYTH_PUSH_ORACLE = new PublicKey("pythWSnswVUd12oZpeFP8e9CVaEqJg25g1Vtc2biRsT");
