// The Durable Object's Limits over Node's own SQLite, one fresh table a call.
import { Limits } from "../src/limits.mjs";
export function memoryLimits() {
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  const db = new DatabaseSync(":memory:");
  const l = new Limits((sql, ...args) => { const s = db.prepare(sql); return /^SELECT/.test(sql) ? s.all(...args) : (s.run(...args), []); });
  // Through JSON, as the real one is.
  return Object.assign(async (method, args) => JSON.parse(JSON.stringify(l[method](args) ?? null)), { l });
}
