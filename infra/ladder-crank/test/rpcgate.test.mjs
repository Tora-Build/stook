import test from "node:test";
import assert from "node:assert/strict";
import { rateGate } from "../src/rpcgate.mjs";

/** A fake clock and an RPC that answers from `statuses` in order. */
function setup(statuses, retryAfter = null) {
  let t = 0;
  const slept = [], sent = [], logs = [];
  const fetchImpl = async (url) => {
    sent.push(t);
    const status = statuses.shift() ?? 200;
    return { status, ok: status === 200, headers: { get: (h) => (h === "retry-after" ? retryAfter : null) } };
  };
  const gate = rateGate({ fetchImpl, now: () => t, sleep: async (ms) => { slept.push(ms); t += ms; }, log: (m) => logs.push(m), name: "rpc" });
  return { gate, slept, sent, logs, advance: (ms) => { t += ms; } };
}

test("after a 429 the next request waits; the wait doubles while 429s go on", async () => {
  const s = setup([429, 429, 200, 200]);
  await s.gate("u");
  await s.gate("u");
  await s.gate("u");
  await s.gate("u");
  assert.deepEqual(s.sent, [0, 1_000, 3_000, 3_000]);
  assert.deepEqual(s.slept, [1_000, 2_000]);
  assert.equal(s.logs.length, 1);
  assert.ok(!s.logs[0].includes("http"), "the endpoint's address (it may hold a key) is never logged");
});

test("Retry-After sets the wait, capped at 30 s", async () => {
  const s = setup([429, 200], "120");
  await s.gate("u");
  await s.gate("u");
  assert.deepEqual(s.slept, [30_000]);
});

test("callers in flight together all wait out the one cooldown", async () => {
  const s = setup([429]);
  await s.gate("u");
  await Promise.all([s.gate("u"), s.gate("u"), s.gate("u")]);
  assert.ok(s.sent.slice(1).every((at) => at >= 1_000));
});

test("no 429, no wait", async () => {
  const s = setup([200, 200, 500]);
  for (let i = 0; i < 3; i++) await s.gate("u");
  assert.deepEqual(s.slept, []);
});
