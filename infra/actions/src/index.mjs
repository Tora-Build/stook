// stook-actions: the call-link Worker. For now one route, /api/health, which
// resolves one coin's round through the same devnet RPC proxy the app uses.
// It proves the SDK bundles and runs here before the call routes are built.

import { NotFound, connectionFor, resolveRound, roundSummary } from "./round.mjs";

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  // A round changes with every trade, so no answer is cached.
  headers: { "content-type": "application/json", "cache-control": "no-store" },
});

export async function health(url, env, conn = connectionFor(env)) {
  const sym = url.searchParams.get("coin") || env.HEALTH_COIN || "KNOTS";
  try {
    return json({ ok: true, ...roundSummary(await resolveRound(conn, sym, env)) });
  } catch (e) {
    if (e instanceof NotFound) return json({ ok: false, error: e.message }, 404);
    // RPC errors can carry the upstream's text; say only what failed.
    console.error("health", e);
    return json({ ok: false, error: "chain read failed" }, 502);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/api/health") return health(url, env);
    return json({ ok: false, error: "not found" }, 404);
  },
};
