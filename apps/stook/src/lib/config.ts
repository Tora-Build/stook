import { PublicKey } from "@solana/web3.js";

const env = import.meta.env;

/** The cluster: VITE_CLUSTER, else devnet when the build carries devnet mints. */
export const CLUSTER: "devnet" | "mainnet-beta" = env.VITE_CLUSTER === "devnet" || (!env.VITE_CLUSTER && env.VITE_DEVNET_MINTS) ? "devnet" : "mainnet-beta";
const PUBLIC_RPC = `https://api.${CLUSTER}.solana.com`;
// On devnet the default is a keyed proxy (an Alchemy endpoint behind a Worker);
// the public endpoint rate-limits a browser after a few reads. Mainnet sets its own.
export const RPC_URL: string = env.VITE_RPC_URL || (CLUSTER === "devnet" ? "https://soo-rpc.zak-a35.workers.dev" : PUBLIC_RPC);
/**
 * The app's RPC fetch: when the proxy answers 429 (its own per-address limit,
 * or the Workers plan's daily cap), the same request goes to the public
 * endpoint, and so does every request for the next minute.
 */
let publicUntil = 0;
export const rpcFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
  const there = (u: string | URL | Request) => (typeof u === "string" && u.startsWith(RPC_URL) ? PUBLIC_RPC + u.slice(RPC_URL.length) : u);
  if (RPC_URL === PUBLIC_RPC) return fetch(input, init);
  if (Date.now() < publicUntil) return fetch(there(input), init);
  const r = await fetch(input, init);
  if (r.status !== 429) return r;
  publicUntil = Date.now() + 60_000;
  return fetch(there(input), init);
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
