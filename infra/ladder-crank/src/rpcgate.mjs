// One gate per RPC endpoint, shared by every caller of that Connection (the
// keeper's passes, the clear-up and the odds bot). web3.js retries a 429 on
// its own, but each call backs off alone, so many calls in flight keep the
// limit hit. Here a 429 holds back every request to that endpoint until the
// cooldown is over: Retry-After when the server gives one, else 1 s, doubling
// with each 429 in a row up to 30 s. Any other answer clears it.

export function rateGate({ fetchImpl = fetch, now = () => Date.now(), sleep = (ms) => new Promise((r) => setTimeout(r, ms)), log = console.error, name = "rpc", baseMs = 1_000, maxMs = 30_000 } = {}) {
  let until = 0, streak = 0;
  return async function gatedFetch(url, init) {
    for (let wait = until - now(); wait > 0; wait = until - now()) await sleep(wait);
    const res = await fetchImpl(url, init);
    if (res.status === 429) {
      streak++;
      const after = Number(res.headers?.get?.("retry-after"));
      const ms = Math.min(maxMs, after > 0 ? after * 1000 : baseMs * 2 ** (streak - 1));
      // Concurrent 429s extend one cooldown, not stack up.
      if (now() + ms > until) {
        until = now() + ms;
        if (streak === 1 || streak % 10 === 0) log(`${name}: 429, holding requests ${Math.round(ms / 1000)}s (${streak} in a row)`);
      }
    } else if (res.ok) streak = 0;
    return res;
  };
}
