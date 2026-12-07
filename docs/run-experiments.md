# Reproduce an experiment (v1)

After `pnpm -r build`, run against an authorized directory. Use a clean engine
checkout for provenance, and keep output **outside** the model tree. `fixtures/examples/`
contains public inputs for trying the commands without touching user models.

```sh
node Tools/run-experiment.mjs --models fixtures/examples --path starvation.yaml --seed=42 --steps 12
node Tools/run-experiment.mjs --models fixtures/examples --path starvation.yaml --seed=42 --steps 12 --runs 3 --format csv
```

JSON is one envelope, `{ manifest, result }`. `manifest` records:

| Field | Meaning |
| --- | --- |
| `formatVersion`, `semanticsVersion` | Both `1`; output shape and simulation rule versions are independent. |
| `engineCommit` | Full Git commit of the **built** engine, if supplied via `--engine-commit <sha>` or process-local `MECHFLOW_ENGINE_COMMIT`. `null` means unrecorded; a supplied value is an operator assertion, not a build attestation. |
| `path`, `inputBytes`, `inputDigest` | Root-relative `/` model ID, byte count, and `sha256:<hex>` of the exact file bytes, including CRLF, BOM and comments. No source root or raw YAML is copied into the receipt. Inaccessible input has no path/digest. |
| `baseHash` | The separate SHA-1 text version used for [conditional writes](model-files.md#conditional-writes); not permission to write. |
| `seed`, `options` | A signed safe integer and `{ steps, runs }`. `runs: null` uses the seed directly; explicit `--runs 1` is a batch with a derived seed. No implicit overrides or strategy. |
| `workBudget` | Estimated weighted model ticks: `(runs or 1) × (steps + 1) × (1 + nodes + edges + invariants + end conditions)`; cap 500,000. This is not elapsed time or an AST operation count. Input must be at most 8 MiB; compact JSON and CSV have a 2 MiB result ceiling. |
| `resultKind`, `endReason`, `errors`, `warnings`, `resultRef` | Outcome, exact stop/refusal, diagnostics, and `#/result` only if a payload is present. Single-run warnings come from committed steps; `null` means unavailable (no Trace or batch Core does not return warnings). |

`completed` carries `{ mode: "single", trace }` (including early `endCondition`)
or `{ mode: "monteCarlo", batch }` (`batchComplete`). `invalid` has no payload
(e.g. `schema`, `options`, `initialize`). `failed` carries only a single run's
committed partial trace when available; a failed batch never returns statistics.
`bounded` is a refusal (`inputBudget`, `workBudget`, `resultBudget`), not a sample.
Non-finite numbers cannot be faithfully exported as JSON and yield a failure.

Re-read the same model bytes and compare `inputDigest`; use the same recorded
revision, seed and options to rerun. For a single member of a batch, replay with
that member's recorded `seed` and omit `--runs`. `engineCommit: null` cannot prove
revision identity. Neither a complete run nor schema validation proves balance.

CSV uses CRLF and `kind,id,step,statistic,value,unit`. Step 0 is initialization.
A single run emits each pool/register value; batches emit mean and quantiles,
carrying forward values for runs that ended early as in Core. `model-defined`
means the caller supplies the interpretation/units (no implicit currency or
seconds conversion). Treat the `id` column as text; spreadsheet-significant IDs
have a protective leading apostrophe in CSV only. Join CSV to its JSON receipt
using the exact same input and options; CSV alone is not a replay record.

Exit `0`: completed. Exit `1`: invalid, failed or bounded receipt; for CSV the
receipt is sent on stderr and stdout is empty. Exit `2`: bad CLI invocation.
Neither entry point repairs a stale aside or writes model files. An in-flight
swap may temporarily return `modelUnavailable`; retry only the read.
