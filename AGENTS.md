# Agent Instructions

Conventions for anyone, human or agent, changing this repository. See
[CONTRIBUTING.md](CONTRIBUTING.md) for setup and the quality gates.

## Project Conventions

- **Package layout.** `packages/core` holds the model format, formula parser, static analysis, simulation, and search — no UI. Simulation follows the spec in `docs/simulation-semantics.md`; change the spec in the same change as the engine. `packages/mcp` is the stdio MCP server. `packages/server` is the local Node server that serves the web app and watches the models folder. `packages/files` holds the model file IO shared by the server and the MCP server (content hashes, compare-and-swap writes). `packages/web` is the Vite + React + React Flow browser app. Models are YAML files under `models/`; example models live in `models/examples/`. Tests read their own copies in `fixtures/examples/`, never `models/`, which users edit through the app.
- **`core` stays clean.** `packages/core` must stay free of DOM, filesystem, and network code. Its only IO is YAML parse/serialize. Preserve that boundary.
- **Tests.** All tests run with Vitest. Run the whole suite with `pnpm -r test`, or one package with `pnpm --filter @mechflow/<pkg> test`.
- **Formulas.** Formula expressions are never evaluated with `eval` or `Function`. Use the evaluator in `packages/core/src/formula/evaluate.ts`.
- **Simulations.** Every simulation run takes an explicit seed; never rely on `Math.random()` for a reproducible run.
- **Analysis findings.** Every analysis check returns findings in the shared `Finding` shape defined in `packages/core/src/analysis/types.ts`.
- **Charts are hand-rolled SVG.** The web simulation charts (`packages/web/src/panels/LineChart.tsx`) draw lines, p5–p95 bands, a hover crosshair and a table view in plain SVG and React, with no chart library. The app needs only one chart form, the series are small (at most a few thousand points), and a library would add more bundle weight than the whole chart while fighting the hover, legend and colour rules we want. Series colours are a fixed categorical palette assigned by pool id, so a pool keeps its colour when others are hidden. Reach for a library only if a second, substantially different chart form is needed.

## Model editing protocol (concurrent edits)

**Model writes:** Read the [model file contract](docs/model-files.md#conditional-writes)
when changing HTTP, MCP, or editor writes. Create only at a vacant name;
update only against the version the caller reviewed. On conflict, re-read
and review; do not auto-replay edits or attach a newer hash to a stale draft.

**Experiment handoff:** Use the [project handoff](docs/agent-run-handoff.md)
when passing a run to a reviewer or proposing a model edit. Keep the read-only
receipt and the owner's write approval separate.

**Model I/O:** Use `@mechflow/files` for path checks and model publication.
Read with `readModelText` / `isModelFileSync` to tolerate a brief swap window;
for explicitly no-write previews, do not run stale-swap recovery.
Use `asidePath`, not `tempPath`, when staging committed bytes so stale-swap
recovery can restore them.

