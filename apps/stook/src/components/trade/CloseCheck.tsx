// "Check the close": on a settled round whose price came from CoinGecko, the
// price written on chain for the close, beside CoinGecko's own answer for the
// same instant, asked again now (the site's /gecko/at, the keeper's rule).
// The posted account can be written once and never changed (posted_oracle.rs),
// so anyone can see which number the round settled on and where it came from.
import { useConnection } from "@solana/wallet-adapter-react";
import { useQuery } from "@tanstack/react-query";
import { stook } from "@sooth/sdk-solana";
import { EXPLORER } from "../../lib/config";
import { feedHex } from "../../lib/feeds";
import { nyWhen } from "../../lib/time";
import { PoweredByCoinGecko } from "../CoinGeckoCredit";

const usd = (raw: bigint | string, dp: number) =>
  `$${(Number(raw) / 1e8).toLocaleString("en-US", { minimumFractionDigits: dp, maximumFractionDigits: dp })}`;
/** The keeper's checks on a CoinGecko price, by name (infra/ladder-crank/src/gecko.mjs GATES). */
const GATES_DOC = "https://github.com/Tora-Build/stook/blob/main/docs/keeper-gates.md";
const hm = (t: number | bigint) => nyWhen(t, { hour: "numeric", minute: "2-digit" });

export function CloseCheck({ feedId, settlesAt, dp }: { feedId: Uint8Array; settlesAt: bigint; dp: number }) {
  const { connection } = useConnection();
  const coin = stook.postedCoinId(feedId);
  const account = coin ? stook.derivePostedPrice(feedId, settlesAt) : null;
  const posted = useQuery({
    queryKey: ["posted", account?.toBase58()],
    enabled: !!account,
    staleTime: Infinity,
    queryFn: async () => {
      const a = await connection.getAccountInfo(account!);
      return a ? stook.decodePostedPrice(a.data) : null;
    },
  });
  const again = useQuery({
    queryKey: ["gecko-at", coin, String(settlesAt)],
    enabled: !!coin,
    staleTime: Infinity,
    queryFn: async () => {
      const r = await fetch(`/gecko/at?id=${feedHex(feedId)}&t=${settlesAt}`);
      if (!r.ok) throw new Error("unavailable");
      return (await r.json()) as { price: string | null; pointAt?: number };
    },
  });
  if (!coin || !account) return null;
  const p = posted.data;
  const g = again.data;
  const same = p && g?.price ? BigInt(g.price) === p.price : null;
  return (
    <section className="close-check" aria-label="Check the close" style={{ margin: "12px 0", padding: "12px 14px", border: "1px solid rgba(255,255,255,0.12)", borderRadius: 12, fontSize: 14, lineHeight: 1.5 }}>
      <h3 style={{ margin: "0 0 6px", fontSize: 15 }}>Check the close</h3>
      {posted.isLoading ? <p style={{ margin: 0 }}>Reading the price on chain…</p>
        : !p ? <p style={{ margin: 0 }}>The price for this close is no longer on chain. Its account was closed after the posting window, which returns its rent.</p>
        : <p style={{ margin: 0 }}>
            On chain: <b>{usd(p.price, dp)}</b>, CoinGecko's {coin} price for {hm(settlesAt)} New York.{" "}
            <a href={EXPLORER("address", account.toBase58())} target="_blank" rel="noreferrer">See the account ›</a>
          </p>}
      <p style={{ margin: "4px 0 0" }}>
        {again.isLoading ? "Asking CoinGecko again…"
          : again.isError ? "CoinGecko did not answer just now. Try again later."
          : !g?.price ? "CoinGecko no longer gives five-minute points for this close, so it cannot be asked again."
          : <>CoinGecko now: <b>{usd(g.price, dp)}</b>{g.pointAt ? ` (its point at ${hm(g.pointAt)})` : ""}.{" "}
              {same === true ? <b>They match.</b> : same === false ? <b>They differ.</b> : null}</>}
      </p>
      {/* The keeper keeps only its refusals (/gecko/gates), not the numbers of a check that passed: this names the rule, not a result. */}
      <p style={{ margin: "4px 0 0" }}>
        The keeper posts a CoinGecko price only after its named checks. One of them: the price must be within 3% of the coin's deepest Solana pool, when that pool has data.{" "}
        <a href={GATES_DOC} target="_blank" rel="noreferrer">See the checks ›</a>
      </p>
      <p style={{ margin: "6px 0 0" }}><PoweredByCoinGecko /></p>
    </section>
  );
}
