#!/bin/bash
# Bundle The Cone's devnet scripts into one file each, beside the source, so
# the box runs them with plain `node <name>.bundle.mjs` and no node_modules
# (the same esbuild flags and banner as infra/vps/bundle.sh).
#   bash scripts/devnet/bundle.sh
# Ship them: scp scripts/devnet/*.bundle.mjs tora:stook/scripts/devnet/
# (deploy.sh also sends them while they exist here: *.bundle.mjs is gitignored,
# not excluded from its rsync.)
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"
pnpm -F @sooth/sdk-solana build >/dev/null
ESBUILD="npx --yes esbuild@0.24.0"
for name in cone-series-setup cone-house-setup rush-series; do
  $ESBUILD "scripts/devnet/$name.mjs" --bundle --platform=node --format=esm --target=node22 --log-level=warning \
    --external:bufferutil --external:utf-8-validate \
    --banner:js="import { createRequire as __cr } from 'node:module'; import { fileURLToPath as __fu } from 'node:url'; import { dirname as __dn } from 'node:path'; const require = __cr(import.meta.url); const __filename = __fu(import.meta.url); const __dirname = __dn(__filename);" \
    --outfile="scripts/devnet/$name.bundle.mjs"
done
ls -la scripts/devnet/*.bundle.mjs | awk '{print $5, $9}'
