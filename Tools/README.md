# Mechflow repository tools

Run these commands with Node 22+ from the checkout after `pnpm -r build`. They use
existing workspace packages; no separate install or running server is needed.

| Command | Purpose |
| --- | --- |
| `node Tools/ci-mcp-smoke.mjs` | Start the built MCP CLI over stdio in a disposable root with a public fixture. Check Unicode paths, the 16-tool surface, and the fixed-seed golden. |
| `node Tools/preview-model.mjs --models <dir> <original-id> <candidate-id>` | Read and validate two YAML files for [manual migration review](../docs/model-compatibility.md). Does not modify either input. |
| `pnpm exec vitest run Tools/test/preview-model.test.mjs` | Exercise the built preview CLI on synthetic models, including raw-byte digests, invalid UTF-8 and an unsupported version. |
