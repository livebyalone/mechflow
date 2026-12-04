# mechflow

Mechflow is a systems modelling and analysis tool for game designers. You
describe a game economy or a map of interacting mechanics in a YAML file, and
mechflow shows it as a live graph. It flags feedback loops, bottlenecks and
possible missing interactions, simulates the economy, and explores strategies
and combinations for balance problems.

The economy side is based on Machinations, Joris Dormans' visual language for
game economies. mechflow's pools, sources, drains, converters, gates and
registers, and its step-by-step simulation, follow Machinations and its formal
subset, Micro-Machinations. See [Acknowledgements](#acknowledgements).

It runs as a local web app, and also as an [MCP](https://modelcontextprotocol.io)
server, so an AI agent can build and analyse the same models you edit in the
browser. Both work on plain YAML files in a shared model directory. Open tabs
refresh after file notifications; edits use [version checks](docs/model-files.md#conditional-writes)
rather than automatically merging drafts.

![A mechanic map in mechflow: fire, water, ice, electricity and wood linked by property reads and writes, with dashed ghost edges between mechanics that share properties but have no interaction](docs/images/mechanic-map.png)

## What it does

- **Two kinds of model in one format.** Economy graphs (pools, sources,
  drains, converters, gates) and mechanic maps (mechanics and entities that
  read and write shared properties) live side by side.
- **Static analysis.** Feedback loops, bottlenecks, multipliers, possible
  unbounded growth, coupling, an interaction matrix, and _ghost edges_: pairs
  of mechanics that appear related but have no interaction yet. See how to
  [read the evidence and its limits](docs/analysis-evidence.md).
- **Simulation.** Step, play or batch-run an economy with an explicit seed.
  Monte Carlo runs flag inflation, starvation, snowballing, cascading
  failure, high variance and streaks. The semantics are written down in
  [docs/simulation-semantics.md](docs/simulation-semantics.md).
- **Search and stress tests.** Boundary sweeps, dominant combinations,
  subsystem comparisons, a greedy player, and estimates of the viable
  strategy space. Results are limited to the tested cases and budgets; see
  [docs/search-design.md](docs/search-design.md).
- **Agent access.** The MCP server exposes reading, writing, patching,
  analysis, simulation and search as tools. See [docs/mcp.md](docs/mcp.md).

![An economy model in mechflow with a treasury, market, reserve and workshop linked by flows](docs/images/economy.png)

## Quick start

You need Node 22 or later and [pnpm](https://pnpm.io) 9. Use the versions
pinned in [`.nvmrc`](.nvmrc) and [`package.json`](package.json) to reproduce the
[Windows and Ubuntu CI configuration](CONTRIBUTING.md#before-you-open-a-pull-request).
From the repository root:

```bash
pnpm install --frozen-lockfile --ignore-scripts --ignore-pnpmfile
pnpm -r build
node packages/server/dist/bin.js --models models
```

Open <http://127.0.0.1:3000> and pick a model from `models/examples/`.

Server options:

- `--models <dir>` selects an existing folder of YAML models (default `./models`).
  See the [model file access policy](docs/model-files.md) shared by HTTP and MCP.
- `--port <n>` sets the port (default 3000).

The server binds to `127.0.0.1` by default and has no authentication. Keep it
on loopback on the host; the `--host` override exists for configurations like
the container below. It serves `packages/web/dist` relative to the current
directory, so start it from the repository root.

### With Docker

```bash
docker compose up --build
```

This mounts `./models` into the container, so browser saves land in your
files. The port is published on 127.0.0.1 only.

## A model in brief

```yaml
version: 1
name: Campfire
properties:
  - id: temperature
    kind: number
  - id: flammable
    kind: flag
subsystems: []
nodes:
  - id: fire
    kind: mechanic
    name: Fire
    reads: []
    writes: [temperature]
  - id: wood
    kind: entity
    name: Wood
    has: [flammable]
edges:
  - id: fire_to_wood
    kind: interaction
    from: fire
    to: wood
    label: ignites
```

See the [model format quick reference](docs/mcp.md#model-format-quick-reference)
and the models in `models/examples/`. Passing model validation does not prove
that a model can initialize, complete a run, or is balanced. Use the
[run result contract](docs/simulation-semantics.md#trace) to read each outcome.

## Using it with an agent

Build the packages, then register the MCP server with your client. For
Claude Code:

```bash
claude mcp add mechflow -- node /path/to/mechflow/packages/mcp/dist/bin.js --models /path/to/mechflow/models
```

[docs/mcp.md](docs/mcp.md) covers other clients, every tool, and a worked
example of an agent building a mechanic map and resolving its ghost edges.
For read-only JSON/CSV and fixed-seed replay, see [experiment receipts](docs/run-experiments.md).

The Web app's language selector switches the core canvas, run controls, and
model-state labels between English and simplified Chinese. It does not change
YAML, model IDs, or simulation state; authored text and detailed engine
messages remain as entered or emitted.

## Packages

- [`packages/core`](packages/core): model format, formula parser, analysis,
  simulation and search. No UI and no IO beyond YAML parse and serialize.
- [`packages/files`](packages/files): model file IO shared by the server and
  the MCP server (content hashes, compare-and-swap writes).
- [`packages/mcp`](packages/mcp): the stdio MCP server.
- [`packages/server`](packages/server): the local server that serves the web
  app, reads and writes model files, and pushes changes to open tabs.
- [`packages/web`](packages/web): the Vite, React and React Flow browser app.

## Development

```bash
pnpm -r build
pnpm -r typecheck
pnpm -r lint
pnpm -r test
```

For live reload while changing `packages/web`, run the server as above, then
in a second terminal:

```bash
pnpm --filter @mechflow/web dev
```

and open <http://localhost:4173>. The dev server forwards `/api` and `/ws` to
`http://127.0.0.1:3000`; set `MECHFLOW_SERVER_URL` to use another address.

See [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request.

## Acknowledgements

mechflow's economy model and simulation are based on Machinations, created by
Joris Dormans, and on Micro-Machinations, its formalised subset by Paul Klint
and Riemer van Rozen:

- J. Dormans, _Engineering Emergence: Applied Theory for Game Design_, PhD
  thesis, University of Amsterdam, 2012.
- E. Adams and J. Dormans, _Game Mechanics: Advanced Game Design_, New Riders, 2012.
- P. Klint and R. van Rozen, _Micro-Machinations: A DSL for Game Economies_,
  SLE 2013 (<https://ir.cwi.nl/pub/21923>).
- R. van Rozen and J. Dormans, _Adapting Game Mechanics with
  Micro-Machinations_, FDG 2014.

mechflow is an independent project. It is not affiliated with or endorsed by
Machinations.io or the authors above. Where its simulation departs from
Micro-Machinations, [docs/simulation-semantics.md](docs/simulation-semantics.md)
marks and explains each departure.

## License

[MIT](LICENSE)
