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
| `node Tools/export-unity-parameters.mjs --recruits-per-round 4 --training-rounds-per-tick 4 < receipt.json` | Produce the proposed [offline parameter DTO](../docs/unity-parameters.md) from a completed T22 Boundary receipt and two explicit counts. |
| `dotnet UnityParameterCheck.dll < parameters.json` | Optional SDK-only [.NET 8 reference reader](../docs/unity-parameters.md#verify-the-round-trip); reads stdin, emits typed JSON, never edits Unity assets. |
| `pnpm exec vitest run Tools/test/unity-parameters.test.mjs` | Test export and refusal paths; set `MECHFLOW_UNITY_CHECK_DLL` to the built reference reader to include the C# round trip. |
| `Tools/UnityBoundaryPreview/` | Disposable [Unity Editor preview fixture](../docs/unity-boundary-preview.md). Copy it to a scratch directory; run the batch check or inspect the two changes without writing to an asset. |

The same template includes the optional [T29 Apply/Undo smoke](../docs/unity-boundary-preview.md#batch-verification).
Run it only in a separate QA copy with explicit opt-in for the fixture GUID.
