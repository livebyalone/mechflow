# Mechflow repository tools

Run these commands with Node 22+ from the checkout after `pnpm -r build`. They use
existing workspace packages; no separate install or running server is needed.

| Command | Purpose |
| --- | --- |
| `node Tools/ci-mcp-smoke.mjs` | Start the built MCP CLI over stdio in a disposable root with a public fixture. Check Unicode paths, the 16-tool surface, and the fixed-seed golden. |
| `node Tools/preview-model.mjs --models <dir> <original-id> <candidate-id>` | Read and validate two YAML files for [manual migration review](../docs/model-compatibility.md). Does not modify either input. |
| `pnpm exec vitest run Tools/test/preview-model.test.mjs` | Exercise the built preview CLI on synthetic models, including raw-byte digests, invalid UTF-8 and an unsupported version. |
| `node Tools/run-experiment.mjs --models <dir> --path <id> --seed=42 --steps 12` | Read-only [experiment export](../docs/run-experiments.md) to stdout; optional Monte Carlo and CSV. |
| `pnpm exec vitest run Tools/test/run-experiment.test.mjs` | Verify replay, receipts, CSV, budget refusals and error outcomes through the built CLI. |
| `node Tools/boundary-pilot.mjs --engine-commit <full SHA>` | Run the [read-only parameter pilot](../docs/boundary-pilot.md) on one public fixture. Compare endpoint and interior settings, then recheck the two selected settings in a held-out scenario. |
| `pnpm exec vitest run Tools/test/boundary-pilot.test.mjs` | Check the pilot against a hand-calculated stock balance, its fixed budget and byte-exact replay. |
