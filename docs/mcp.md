# mechflow MCP server

`packages/mcp` is a stdio MCP server that lets agents build and analyse
[mechflow](../README.md) models. It exposes its tools over a single models
root: read/inspect models, edit them (write/patch), run the core analysis
(ghost edges, effect traces, interaction matrix), simulate, and search for
strategies that break the design.

All tool paths follow the shared [model file access policy](model-files.md):
use project-relative `.yaml` or `.yml` paths, with no linked files or folders.
Every write is validated with the core schema before it hits disk, so an invalid
model is refused rather than written.

## Build

```bash
pnpm install
pnpm --filter @mechflow/mcp build   # -> packages/mcp/dist
```

The CLI entry point is `packages/mcp/dist/bin.js` (the `mechflow-mcp` bin). It
takes one argument:

```bash
node packages/mcp/dist/bin.js --models /path/to/models
```

- `--models, -m <dir>` — models root directory the server operates on.
- `--help, -h` — show usage.

## Register the server

### Claude Code

Point `claude mcp add` at the built binary with `--models` set to a project
folder. Use `--scope user` to make it available to every project, or omit it
for a project-local (`local`) registration:

```bash
claude mcp add mechflow -- \
  node /abs/path/to/mechflow/packages/mcp/dist/bin.js \
  --models /abs/path/to/your-project/models
```

If you have linked the package onto your PATH (for example with `pnpm link --global` in `packages/mcp`), the bare `mechflow-mcp` works too:

```bash
claude mcp add mechflow -- mechflow-mcp --models ./models
```

### Other clients

Register the same stdio command in your client's MCP config. For example, a
`~/.config/mcp.json`-style entry:

```json
{
  "mcpServers": {
    "mechflow": {
      "command": "node",
      "args": ["/abs/path/to/mechflow/packages/mcp/dist/bin.js", "--models", "/abs/path/to/models"]
    }
  }
}
```

The server uses newline-delimited JSON on stdio. Each incoming frame may
contain at most **16 MiB of raw bytes**, including an optional CR and excluding
its terminating LF. This applies to all messages, including every `tools/call`,
and counts the JSON-RPC envelope, whitespace and escapes. It is checked before
UTF-8 decoding and JSON parsing. The server discards an oversized frame through
the next LF and replies with JSON-RPC `-32000` (`data.code:
REQUEST_MESSAGE_TOO_LARGE`, `id: null`). The oversized request ID is not parsed,
so clients cannot correlate that error to a particular call by ID.

## Tools

| Tool | One-liner |
| --- | --- |
| `list_models` | List allowed `.yaml` and `.yml` model files as root-relative IDs using `/`. |
| `read_model` | Read the original YAML and `hash`, plus the parsed model or diagnostics. Invalid files still return `valid: false` and `isError: true`. |
| `write_model` | Create from YAML, or update an existing file with its current `expectedHash`. Invalid models are refused. |
| `patch_model` | Apply structural operations to the reviewed `expectedHash` version, validate, and save once. |
| `mark_no_interaction` | Record that two nodes deliberately do not interact, silencing the matching ghost-edge finding. Requires `expectedHash`. |
| `add_interaction` | Add an interaction edge between two nodes (id generated from the endpoints). Requires `expectedHash`. |
| `analyze_model` | Return the bounded combined report, with evidence kinds and truncation status. `maxWork` can lower the [analysis ceiling](analysis-evidence.md#bounded-combined-report). |
| `trace_effects` | Depth-bounded trace of a node's effects on downstream nodes. |
| `list_ghost_edges` | List mechanic/entity pairs that look related but have no interaction edge. |
| `get_interaction_matrix` | Return the mechanic/entity interaction matrix. |
| `simulate` | Run a model for a number of steps with a seed and return per-pool series, totals and a per-step summary (or the full trace). |
| `sweep_boundaries` | Run the model at the edges of its parameters and report problems that appear there but not at the defaults. |
| `find_dominant_combinations` | Find sets of interactive nodes far stronger together than alone. |
| `compare_systems` | Find a subsystem that makes the others obsolete. |
| `optimize_player` | Play the model with a greedy lookahead player and compare it with the intended strategies. |
| `possibility_space` | Count how many strategies are viable, and which of the best are robust or specialists. |

### The `simulate` tool

`simulate` takes `{ path, seed, steps, interactive?, pools?, detail? }` and
runs the model as described in
[simulation-semantics.md](simulation-semantics.md). `seed` is a required safe
integer (zero and negative values are valid), and the same seed always gives
the same run. `steps` is required, with no default, and ranges from 1 to
100,000 inclusive. The run stops early at the first step where one of the model's
`endConditions` holds. `interactive` schedules interactive nodes by id:
`"never"` (the default), `"always"`, a probability from 0 to 1, or a list of
step numbers.

```json
{
  "name": "simulate",
  "arguments": { "path": "examples/economy.yaml", "seed": 1, "steps": 3, "pools": ["treasury", "market"] }
}
```

returns a summary:

```json
{
  "path": "examples/economy.yaml",
  "seed": 1,
  "stepsRun": 3,
  "end": { "reason": "steps", "step": 3 },
  "pools": { "treasury": [1000, 890, 780, 680], "market": [0, 0, 10, 10] },
  "registers": {},
  "totals": {
    "moved": { "market_to_treasury": 10, "treasury_to_reserve": 30, "treasury_to_workshop": 300, "workshop_to_market": 20 },
    "arrived": { "market_to_treasury": 10, "treasury_to_reserve": 30, "treasury_to_workshop": 300, "workshop_to_market": 20 },
    "activations": {},
    "capacityLoss": {},
    "gateLoss": {}
  },
  "invariantViolations": [],
  "warnings": [],
  "steps": [{ "step": 1, "inTransit": 0 }, { "step": 2, "inTransit": 0 }, { "step": 3, "inTransit": 0 }]
}
```

Each series starts with the initial value, followed by the value after each
step. `pools` limits the series to those pools, and naming something that is
not a pool is an error. A step summary lists only what happened in that step:
`failed` all-mode nodes, `fired` interactive nodes, `triggered` nodes,
`capacityLoss` and `gateLoss` totals, `invariantViolations` and `ended`
conditions. `end.reason` is `steps`, `endCondition` (with the `conditions`)
or `error` (with the failed step and `message`). `detail: "full"` returns the
full trace instead: every edge's wanted, moved and arrived amounts in every
committed step, and `pools` is ignored. A failure during either kind of run
response sets MCP `isError: true` and retains the partial trace and `stepsRun`
for diagnosis. Step-0 failures return diagnostics without a trace.

### The search tools

The five search tools run the analyses in
[search-design.md](search-design.md). Each takes the same core inputs:

- `path`: the model, relative to the models root.
- `objective`: a model objective id, or an inline objective
  `{id, description, expr, measure: final|mean|endStep, sense: max|min}`.
- `seed` and `steps`: as for `simulate`. The same seed always gives the same
  result.
- `runs`: 1–1,000 Monte Carlo runs per evaluation (default 20). Each batch
  must fit `runs × steps <= 500,000`.
- `maxEvaluations`: 1–100,000 evaluations (default 500). Independently, the
  whole search must reserve at most 5,000,000 engine steps. See the
  [accounting rules](search-design.md#evaluations-and-budgets).
- `detail`: `"summary"` (the default) or `"full"`, the whole report.

On success each returns `{ path, findings, report, evaluationsUsed, budget, truncated }`.
`budget` distinguishes batch equivalents from reserved engine steps; `truncated`
means the assessment skipped some candidates, settings or robustness checks.
If any
run or optimiser rollout fails, the tool returns `{ path, errors }` with
`isError: true` and no report. Each runtime diagnostic includes `failure`
with the zero-based `runIndex`, replay `seed`, failed `step`, `stepsRun`, and
for lookahead, the rollout's index, seed and attempted fires. The findings use
the shared Finding shape, and their `data` carries what is needed to replay
them with `simulate`: the seed, and the setting or strategy. Tool-specific
options:

- `sweep_boundaries`:
  - `strategy`: a strategy id or inline strategy. The default fires every
    interactive node every step.
  - `fields`: extra knobs, as `{path: "nodes.<id>.start|capacity|rate", min,
    max}`.
- `find_dominant_combinations`: `k` (largest set size, default 3), `nodes`
  (limit the search), `minSynergy` (default 1.5), `minMargin` (default 0.2).
- `compare_systems`: `k`, `dominance` (default 0.95), `minMargin` (default
  0.05).
- `optimize_player`:
  - `horizon` (default 10), `rollouts` (default 4), `actionsPerStep`
    (default 1).
  - `minMargin` (default 0.2).
  - `parameters` and `overrides`: as in a run.
  - The summary leaves out the played trace; `detail: "full"` includes it.
- `possibility_space`: `k`, `viable` (default 0.1), `minViable` (default 3),
  `minViableShare` (default 0.05), `top` (default 10), `fields`.

```json
{
  "name": "find_dominant_combinations",
  "arguments": { "path": "examples/combo.yaml", "objective": "wealth", "seed": 1, "steps": 30, "runs": 2, "k": 2 }
}
```

returns (finding `data` trimmed):

```json
{
  "path": "examples/combo.yaml",
  "findings": [
    {
      "id": "search-dominant:pray+sharpen",
      "check": "search-dominant",
      "severity": "warning",
      "title": "pray + sharpen dominate together",
      "detail": "Firing pray, sharpen together scores 1880 on wealth, 5.85× the sum of their gains alone and ahead of the best single choice (drill, 435). Replay it with the strategy in data.",
      "nodes": ["pray", "sharpen"],
      "edges": [],
      "data": { "...": "..." }
    }
  ],
  "report": {
    "objective": "wealth",
    "mode": "exhaustive",
    "baseline": 300,
    "best": [
      { "nodes": ["pray", "sharpen"], "score": 1880, "gain": 1580, "synergy": 5.85 },
      { "nodes": ["drill", "pray"], "score": 570, "gain": 270, "synergy": 1 },
      { "nodes": ["drill", "sharpen"], "score": 570, "gain": 270, "synergy": 1 },
      { "nodes": ["drill"], "score": 435, "gain": 135, "synergy": null },
      { "nodes": ["pray"], "score": 435, "gain": 135, "synergy": null },
      { "nodes": ["sharpen"], "score": 435, "gain": 135, "synergy": null }
    ],
    "setsScored": 6
  },
  "evaluationsUsed": 7
}
```

The example models `boundary.yaml`, `combo.yaml`, `obsolete.yaml`,
`exploit.yaml` and `narrow.yaml` each trigger one of the five findings.

### Editing models

Use `read_model` to inspect the YAML and get its `hash`. Send that hash as
`expectedHash` to replace an existing model or to apply a patch. Successful
writes return the new `hash`. `write_model { path, yaml }` without a hash is
create-only, never an overwrite. The shared policy is in
[Model files](model-files.md#conditional-writes).

A precondition failure returns `isError: true` with a JSON text result
containing `path`, `written: false`, `code`, and `message`:

- `TARGET_EXISTS`: a create-only call found the name occupied.
- `VERSION_REQUIRED`: a patch or interaction edit omitted the hash.
- `INVALID_VERSION`: the provided hash is not a concrete content version.
- `VERSION_CONFLICT`: the reviewed version no longer matches or became
  unavailable; `hash` is the current version if available, otherwise `null`.
- `MODEL_NOT_FOUND`: the patch source was missing when opened.

On conflict, re-read the model and review the proposed change before sending
another request. Do not repeat the old patch with a silently refreshed hash.

### The `patch_model` operations

`patch_model` takes `{ path, expectedHash, operations }` where each operation is one of:

- `add_node {node}` · `update_node {id, node}` · `remove_node {id}`
- `add_edge {edge}` · `update_edge {id, edge}` · `remove_edge {id}`
- `add_property {property}` · `add_subsystem {subsystem}` · `add_no_interaction {a, b, reason}`

Removing a node also removes its edges. The whole model is re-validated before
writing; invalid results are refused.

### Model format (quick reference)

A mechflow model is a YAML map:

```yaml
version: 1
name: Campfire
description: optional
properties:
  - id: temperature
    kind: number            # number | flag | tag
subsystems:
  - id: core
    name: Core
    tier: core              # core | support | flavor
nodes:
  - id: fire
    kind: mechanic          # pool | source | drain | converter | gate |
    reads: []               # register | mechanic | entity
    writes: [temperature]
  - id: wood
    kind: entity
    has: [flammable]
edges:
  - id: fire_to_wood
    kind: interaction       # flow | state | interaction
    from: fire
    to: wood
    label: ignites
    polarity: "+"           # "+" | "-" (optional)
    strength: modifier      # modifier | gate (optional)
noInteraction:              # optional; silences a ghost edge
  - a: fire
    b: wood
    reason: unrelated
invariants: []              # optional
```

## Error handling

Invalid models return validation errors, never a crash:

- A path that escapes the models root returns a clean text error.
- A model that fails to parse returns `{ valid: false, errors }`; `read_model`
  also returns the original `yaml` and `hash`.
- A structural patch problem (e.g. adding a node that already exists) or a
  patch that produces an invalid model returns
  `{ valid: false, written: false, errors, message }`.
- Analysis tools reject an unknown `node` and return validation errors for an
  invalid model.
- `simulate` returns `{ path, errors }` for options the model cannot run with,
  such as an interactive schedule for a node that is not interactive.
- The search tools return `{ path, errors }` the same way, for example for an
  unknown objective or an optimiser run that does not fit `maxEvaluations`.

Model, version, and execution errors above are tool results with
`isError: true`. A well-formed call that cannot fit a work budget also returns
`isError: true`, with a JSON text object `{ code, errors }` and no report.
Codes are `BATCH_WORK_EXCEEDED`, `SEARCH_WORK_EXCEEDED`,
`EVALUATION_BUDGET_EXCEEDED`, and `WORK_OVERFLOW` for unsafe work arithmetic.
`SEARCH_SCORE_OVERFLOW` rejects a non-finite aggregate instead of ranking it.

Invalid UTF-8 or JSON returns JSON-RPC `-32700`; an invalid envelope returns
`-32600`. Unknown tools return `-32602` (`error.data.code: UNKNOWN_TOOL`).
Invalid `tools/call` parameters also return `-32602`, with the request ID
when its envelope is valid. For argument errors, `error.data.code` is `MISSING_ARGUMENT`,
`INVALID_ARGUMENT`, or `ARGUMENT_OUT_OF_RANGE`, with a fixed top-level field
name when available. For example, zero steps is `INVALID_ARGUMENT`, but a
positive safe `steps` above 100,000 is `ARGUMENT_OUT_OF_RANGE`. A JSON number
that parses as non-finite is `INVALID_ARGUMENT`; a literal `NaN` or `Infinity`
is not JSON. These and the budget refusals do not echo arguments or physical
paths.

## Worked example

An agent builds a small mechanic map and resolves the ghost edges the core
analysis flags.

### 1. Build and register

```bash
pnpm --filter @mechflow/mcp build

claude mcp add mechflow -- \
  node /abs/path/to/mechflow/packages/mcp/dist/bin.js \
  --models /abs/path/to/your-project/models
```

### 2. Write a small model

The map has `rain` feeding `river` (both touch `wetness`), but no edge yet — so
the analysis will flag them as a ghost edge.

```json
{
  "name": "write_model",
  "arguments": {
    "path": "watershed.yaml",
    "yaml": "version: 1\nname: Watershed\ndescription: Rain feeds a river.\nproperties:\n  - id: wetness\n    kind: number\nsubsystems:\n  - id: core\n    name: Core\n    tier: core\nnodes:\n  - id: rain\n    kind: mechanic\n    reads: []\n    writes: [wetness]\n  - id: river\n    kind: mechanic\n    reads: [wetness]\n    writes: [wetness]\nedges: []\nnoInteraction: []\ninvariants: []\n"
  }
}
```

### 3. Inspect the ghost edges

```json
{ "name": "list_ghost_edges", "arguments": { "path": "watershed.yaml" } }
```

Returns the unconnected pair:

```json
[
  {
    "a": "rain",
    "b": "river",
    "reasons": [
      { "kind": "sharedWrite", "property": "wetness" },
      { "kind": "readWrite", "property": "wetness" }
    ],
    "score": 5
  }
]
```

`rain` writes `wetness` and `river` reads it — they are related but have no edge.

### 4. Resolve the ghost

Call `read_model` for `watershed.yaml` and review it. Replace `<reviewed hash>`
below with the returned `hash`. Two options:

- **Connect them** with an interaction edge (id generated from the endpoints):

  ```json
  {
    "name": "add_interaction",
    "arguments": {
      "path": "watershed.yaml",
      "expectedHash": "<reviewed hash>",
      "from": "rain",
      "to": "river",
      "label": "feeds",
      "polarity": "+",
      "strength": "modifier"
    }
  }
  ```

- **Or silence it** if the relationship is genuinely out of scope (idempotent):

  ```json
  {
    "name": "mark_no_interaction",
    "arguments": {
      "path": "watershed.yaml",
      "expectedHash": "<reviewed hash>",
      "a": "rain",
      "b": "river",
      "reason": "River is modelled at a different timescale."
    }
  }
  ```

### 5. Confirm

Re-run `list_ghost_edges` — the pair is now gone:

```json
[]
```

The written model now carries the edge (or the `noInteraction` record), and
`analyze_model` no longer reports it.
