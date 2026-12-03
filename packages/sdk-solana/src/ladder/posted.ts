// CoinGecko prices posted on chain (program: `posted_oracle`): one account
// per feed and instant, made once by the poster. Never on mainnet. The feed
// id is the text `coingecko:<coin id>`, zero-padded to 32 bytes.

import { PublicKey, SystemProgram, TransactionInstruction } from "@solana/web3.js";
import { SOOTH_CORE_PROGRAM_ID } from "../program.js";

const enc = new TextEncoder();
const PREFIX = "coingecko:";
export const POSTED_EXPONENT = -8;
export const POSTED_SIZE = 57;
const POSTED_DISCRIMINATOR = Uint8Array.from([166, 228, 85, 4, 196, 17, 224, 145]);
const POST_PRICE = Uint8Array.from([130, 245, 138, 141, 114, 50, 13, 48]);

/** The feed id of a CoinGecko coin, e.g. "zcash". */
export function postedFeedId(coinId: string): Uint8Array {
  const b = enc.encode(PREFIX + coinId);
  if (b.length > 32) throw new Error(`coin id too long: ${coinId}`);
  const out = new Uint8Array(32);
  out.set(b);
  return out;
}

/** The CoinGecko coin id a feed names, or null for a Pyth feed or a pool. */
export function postedCoinId(feedId: Uint8Array): string | null {
  const end = feedId.indexOf(0), text = String.fromCharCode(...feedId.subarray(0, end < 0 ? 32 : end));
  return text.startsWith(PREFIX) ? text.slice(PREFIX.length) : null;
}

const i64 = (v: bigint) => { const b = new Uint8Array(8); new DataView(b.buffer).setBigInt64(0, v, true); return b; };

export const derivePostedPrice = (feedId: Uint8Array, at: bigint, programId = SOOTH_CORE_PROGRAM_ID) =>
  PublicKey.findProgramAddressSync([enc.encode("posted"), feedId, i64(at)], programId)[0];

export interface PostedPriceAccount { feedId: Uint8Array; price: bigint; at: bigint }
export function decodePostedPrice(d: Uint8Array): PostedPriceAccount {
  if (d.length !== POSTED_SIZE || POSTED_DISCRIMINATOR.some((x, i) => d[i] !== x)) throw new Error("not a posted price");
  const v = new DataView(d.buffer, d.byteOffset, d.byteLength);
  return { feedId: d.slice(8, 40), price: v.getBigInt64(40, true), at: v.getBigInt64(48, true) };
}

/** Post a feed's price (exponent -8) for an instant, once. The poster signs and pays. */
export function postPriceIx(a: { poster: PublicKey; feedId: Uint8Array; at: bigint; price: bigint; programId?: PublicKey }): TransactionInstruction {
  const programId = a.programId ?? SOOTH_CORE_PROGRAM_ID;
  return new TransactionInstruction({
    programId,
    data: Buffer.concat([POST_PRICE, a.feedId, i64(a.at), i64(a.price)]),
    keys: [
      { pubkey: a.poster, isSigner: true, isWritable: true },
      { pubkey: derivePostedPrice(a.feedId, a.at, programId), isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
  });
}
