// The program's own LiteSVM tests (combo.program.test.ts). They run against
// the built .so with the SDK's packages, so the modules resolve from
// packages/sdk-solana. Run from there:
//
//   cd packages/sdk-solana && STOOK_SO=<file> npx vitest run --config ../programs-core/tests/vitest.config.mts
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const sdk = resolve(here, "../../sdk-solana/node_modules");

export default {
  root: here,
  resolve: {
    alias: {
      litesvm: resolve(sdk, "litesvm"),
      "@solana/web3.js": resolve(sdk, "@solana/web3.js"),
      "@solana/spl-token": resolve(sdk, "@solana/spl-token"),
      vitest: resolve(sdk, "vitest"),
    },
  },
  server: { fs: { allow: [resolve(here, "../..")] } },
  test: {
    include: ["*.test.ts"],
    testTimeout: 120_000,
    hookTimeout: 60_000,
    pool: "forks",
    poolOptions: { forks: { singleFork: true } },
  },
};
