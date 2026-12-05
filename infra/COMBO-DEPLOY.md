# Combo keeper: deploy note

The devnet keeper (`stook-keeper` on the box) settles on-chain combos and
passes each pot's ComboBook to `house_collect_round`. Ship it BEFORE the
program upgrade. The old program ignores the extra account.

## What changed

- `infra/ladder-crank/src/combo.mjs` (new): layouts, `combo_settle` builder,
  outcome rules, the devnet check.
- `infra/ladder-crank/src/index.mjs`: the combo crank, and the ComboBook on
  every `house_collect_round`.
- `infra/ladder-crank/test/combo.test.mjs` (new): 15 tests.

## Steps (the user runs these)

1. On the box, set `COMBO=0` in `~/stook.env` and restart `stook-ledger`.
   This turns off the old off-chain combo bonus, so no line is paid twice.
2. On the box, check that `~/stook.env` has no `COMBO_CRANK=0`. The crank is
   on by default, and it runs only when the RPC is devnet.
3. From the Mac: `infra/ladder-crank/deploy/deploy.sh`. It builds
   `infra/ladder-crank/src/index.bundle.mjs` (with `infra/vps/bundle.sh`),
   copies the repo to `~/stook` on the box and restarts `stook-keeper`.
   Build the SDK only after its combo change is finished, because the bundle
   includes it.
4. Check `~/ladder-crank.log`. There is no "combo crank off" line on devnet.
5. Upgrade the devnet program (see the spec's build_deploy steps).

## Env

| Flag | Where | Value |
|---|---|---|
| `COMBO_CRANK` | `~/stook.env` (stook-keeper) | unset or `1`: on (devnet only). `0`: off. |
| `COMBO` | `~/stook.env` (stook-ledger) | `0` before the upgrade. |

The mainnet keeper (`stook-keeper-mainnet`) needs nothing. Its genesis is not
devnet, so the crank stays off. It still adds the ComboBook account to
`house_collect_round`, and the program ignores it there.

## Check before you go

```
cd infra/ladder-crank && npm test           # 97 tests
KEYPAIR=<any keypair> node src/index.mjs --plan   # read only
```

## Logs

- `<combo> combo lost|won|refund <sig>`: a combo was settled.
- `<round> finish waiting on combos`: the pot waits to drain. This is normal
  while combos are open.
- `<combo> combo settle failed: ...`: it backs off and tries again later.
