# Parameter sensitivity pilot (T26)

**Question:** Which sampled settings in the public [Boundary fixture](../fixtures/examples/boundary.yaml)
come closest to growing the `army` pool by **4 units per tick**? Minimize the
absolute final-stock error `|finalArmy − (initialArmy + 4 × steps)|`. The
acceptance tolerance is exactly **0 stock units**. This is a synthetic target,
not a recommended rule for a game.

## Fixed plan

1. Run a [T22 experiment](run-experiments.md) on the unmodified defaults using
   base seed `42`, `runs: 1`, and `12` steps. Bind the comparison to the raw
   YAML SHA-256 and verify the sweep's default result against that receipt.
2. Compare the existing [boundary sweep](search-design.md#boundary-sweep-search-boundary)'s
   seven settings (default, one knob at a time at each bound, and both at min
   or max). Compare them with four interior settings: `recruits ∈ {3, 4}` ×
   `training ∈ {3, 4}`. All candidates share the same derived run seed.
   Select the smallest error within each group; a tie keeps the first tested
   setting. No search uses the held-out data.
3. Replay just those two settings at starting stock `60` instead of `40`,
   for `8` steps instead of `12`, with direct seed `314`. The stock override
   is in memory. There is no randomness in this fixture: changing conditions
   is the useful holdout, not evidence about the distribution over seeds.

Reserve all **14 runs / 160 engine steps** before executing: one T22 run,
seven boundary runs, and four interior runs at 12 steps each, then two runs
at 8 steps. No time or memory guarantee is inferred from that count. This
is a fixed pilot, not a configurable search command. A refusal or failed run
emits no ranking.

## Independent arithmetic and result

The fixture adds `recruits × training` each step. For the sampled settings,
there is always enough old stock for the upkeep debit `2 × (recruits + training) − 4`.
Subtracting gives net change `(recruits − 2) × (training − 2)`. In particular,
changing either knob alone from its default leaves the gain at zero. Changing
both can matter. Integer arithmetic therefore gives these expected results:

| Selected setting (recruits, training) | Net units/tick | Final/error, target 88 | Held-out final/error, target 92 |
| --- | ---: | ---: | ---: |
| Best tested endpoint `(1, 1)` (credit 1, debit 0) | 1 | 52 / 36 | 68 / 24 |
| Best tested interior `(4, 4)` (credit 16, debit 12) | 4 | 88 / 0 | 92 / 0 |

`(5, 5)` maximizes final stock among the tested endpoints but overshoots the
target (148 vs 88). The interior point meets the synthetic target in both
scenarios. The result characterizes neither untested points nor other economy
models. A real pilot must separately agree on the metric, units, parameter
ranges, budget, holdout, and authorized model before recommending changes.

## Replay

From a clean built checkout (Node 22+):

```sh
pnpm -r build
node Tools/boundary-pilot.mjs --engine-commit "$(git rev-parse HEAD)"
pnpm exec vitest run Tools/test/boundary-pilot.test.mjs
```

The command reads only its checkout's `fixtures/examples/boundary.yaml` and
prints a deterministic JSON report to stdout. It does not write models or
start a server. Save stdout outside model roots if keeping evidence. `source`
contains T22 metadata (with `resultRef: null` because this report omits the raw
T22 payload); `calibration.seed` is the actual derived seed, not the base seed.
The full engine SHA is an operator assertion, not a binary attestation.
Exit `0` means completed, `1` means no comparison, and `2` means bad invocation.
