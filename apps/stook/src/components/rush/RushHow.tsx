// "How Box Rush works": four short points and the credits.
export function RushHow() {
  return (
    <section className="rush-how card" aria-labelledby="rush-how-t">
      <h2 id="rush-how-t">How Box Rush works</h2>
      <ol>
        <li><b>Pick a box.</b> A column is a closing time. A row is a ZEC price range. Tap a box to call that ZEC closes in it.</li>
        <li><b>Closer boxes pay less.</b> Near the price and near the close, a box is more likely, so it pays less. A far box pays more.</li>
        <li><b>Liquidity thins as the close nears.</b> Each round's depth falls with time, like L·√(T−t). This idea comes from the <a href="https://www.paradigm.xyz/2024/11/pm-amm" target="_blank" rel="noreferrer">pm-AMM paper by Paradigm</a>.</li>
        <li><b>Every round settles on chain.</b> It uses the CoinGecko price of ZEC posted on chain at the close. A new round opens every 15 minutes and trades for about an hour.</li>
      </ol>
      <p className="rush-credit"><a href="https://www.coingecko.com/en/api" target="_blank" rel="noreferrer">Data by CoinGecko API</a></p>
    </section>
  );
}
