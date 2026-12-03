// The bell in Telegram: opens the street's bot (infra/sim/src/userbot.mjs) with
// this wallet to follow, so it says when a round closes and what it pays. It
// reads the test ledger, so only the test build offers it.
import { isDevnet } from "../lib/coins";
import "./TelegramBell.css";

export const BELL_BOT = "stookstreet_bot";

export function TelegramBell({ wallet }: { wallet: string }) {
  if (!isDevnet) return null;
  return (
    <aside className="tg-bell" aria-label="Bell in Telegram">
      <p><b>Get the bell in Telegram</b><span>One note when your round closes, with what your call pays.</span></p>
      <a className="btn btn-sm btn-ghost" href={`https://t.me/${BELL_BOT}?start=${wallet}`} target="_blank" rel="noreferrer">Open Telegram</a>
    </aside>
  );
}
