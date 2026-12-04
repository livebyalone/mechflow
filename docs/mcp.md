# mechflow MCP server

`packages/mcp` is a stdio MCP server that lets agents build and analyse
[mechflow](../README.md) models. It exposes its tools over a single models
root: read/inspect models, edit them (write/patch), run the core analysis
(ghost edges, effect traces, interaction matrix), simulate, and search for
potential balance problems in tested strategies.

Use `.yaml` or `.yml` model IDs relative to the configured root, with `/`
separators. The shared [file policy](model-files.md) rejects linked files and
folders and requires a reviewed version to edit an existing file. Writes are
validated by Core, but passing validation does not prove a successful run or
balance. See [model compatibility](model-compatibility.md) and
[what findings mean](analysis-evidence.md).

## Build

From the repository root, [install the locked dependencies](../CONTRIBUTING.md#setup),
then build the MCP package and its workspace dependencies:

```bash
pnpm --filter "@mechflow/mcp..." build
```

The CLI entry point is `packages/mcp/dist/bin.js` (the `mechflow-mcp` bin).
Use an explicit, existing models directory:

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

Register the same stdio command in your client's MCP config. Replace absolute
paths with paths on your own host (escaping backslashes in JSON on Windows).
For example, a `~/.config/mcp.json`-style entry:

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
| `find_dominant_combinations` | Test combinations of interactive nodes for synergy against single choices. |
| `compare_systems` | Compare how much each tested subsystem can achieve alone versus together. |
| `optimize_player` | Play the model with a greedy lookahead player and compare it with the intended strategies. |
| `possibility_space` | Count viable strategies among the evaluated candidates and compare their robustness. |

### Opt-in read-only receipts

The existing 16 tools and their default responses are unchanged. For the
versioned [experiment contract](run-experiments.md), call:

- `read_model` with `{ "path": "economy.yaml", "formatVersion": 1 }`: returns
  `formatVersion`, canonical model `path`, `inputBytes`, `inputDigest`, `baseHash`,
  `schemaValid`, `resultKind`, `endReason`, and `errors`, without returning the
  YAML or parsed model. `schemaValid` is `null` if the file could not be parsed
  as a document (e.g. inaccessible or invalid UTF-8); `false` means a schema or
  YAML diagnostic was returned. `completed` here means validation passed, not
  that simulation can initialize.
- `simulate` with `{ "path": "economy.yaml", "seed": 42, "steps": 12, "formatVersion": 1 }`:
  returns the same JSON envelope as the CLI single run, with the process's
  optional `MECHFLOW_ENGINE_COMMIT`. Do not combine the opt-in with
  `interactive`, `pools`, or `detail`; these are for the legacy response.

Invalid versions/combinations are JSON-RPC parameter errors. Accepted requests
with invalid/failed/bounded outcomes return a JSON receipt and `isError: true`.
These reads do not perform swap recovery or write to the model tree. They are
not an account permission mode: write tools still exist on the normal server.
A client restricted to experiments should allowlist these calls, or use the
read-only CLI. A version hash is never write approval.

### The `simulate` tool

Without the opt-in, `simulate` takes `{ path, seed, steps, interactive?, pools?, detail? }` and
runs the model as described in [simulation semantics](simulation-semantics.md).
`seed` is a required [safe integer](simulation-semantics.md#randomness),
including zero and negative values. To repeat a run, use the same reviewed
model, engine version, seed and options. `steps` is required, from 1 to
100,000 inclusive. The run can end early at the first step where one of the
model's `endConditions` holds. `interactive` schedules interactive nodes by id:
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

Each summary series starts with the initial value, followed by the value
for each committed step. The optional `pools` filter narrows the summary;
if supplied it must name existing pools, even for `detail: "full"`.
`failed`, `fired`, `triggered` and other per-step fields are present only
when they have entries. `detail: "full"` returns the Core trace plus `path`,
including the record for each committed step, with no pool filtering.

- On normal termination, `end.reason` is `steps` or `endCondition`. Count
  committed steps with `stepsRun` in the summary or `steps.length` in the full
  trace. An end condition is not a guarantee that all invariants held.
- After MCP argument checking, run-option validation or an initialization
  failure returns `{ path, errors }` with `isError: true` and no trace.
  Invalid models also carry `valid: false`.
- A failure after initialization sets `isError: true`, preserves the partial
  summary or trace and includes `stepsRun` in both detail modes.
  `end.reason: "error"` records the attempted step; `stepsRun` does not count
  that failed step. Use the partial data for diagnosis, not as a valid sample.

### The search tools

The five search tools run the analyses in
[search-design.md](search-design.md). Each takes the same core inputs:

- `path`: the model, relative to the models root.
- `objective`: a model objective id, or an inline objective
  `{id, description, expr, measure: final|mean|endStep, sense: max|min}`.
- `seed` and `steps`: as for `simulate`. Keep the model, objective, seed and
  all options including the budget to repeat the search.
- `runs`: 1–10,000 Monte Carlo runs per evaluation (default 20). Each batch
  must fit `runs × steps <= 500,000`.
- `maxEvaluations`: 1–100,000 evaluations (default 500). Independently, the
  whole search must reserve at most 5,000,000 engine steps. See the
  [accounting rules](search-design.md#evaluations-and-budgets).
- `detail`: `"summary"` (the default) or `"full"`, the whole report.

On success each returns `{ path, findings, report, evaluationsUsed, budget, truncated }`.
`budget` distinguishes batch equivalents from reserved engine steps; `truncated`
means the assessment skipped some candidates, settings or robustness checks.
`findings` carry `evidence: "dynamic"`, not proof outside the tested sample.

A failed run or optimiser rollout returns `isError: true` with `{ path, errors }`
and no report. When a step fails, `failure` records the zero-based
`runIndex`, replay `seed`, failed `step`, committed `stepsRun`, and for
lookahead, the rollout's index, seed and attempted fires. A budget or score
refusal instead uses `{ code, errors }`. To repeat the search, send the same
request against the same model revision. To replay a candidate's strategy
or overrides, use Core's run API or the relevant Web search controls; MCP
`simulate` accepts schedules, not strategy, parameter or override options.

Tool-specific options:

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
      "data": { "...": "..." },
      "evidence": "dynamic"
    }
  ],
  "evaluationsUsed": 7,
  "budget": {
    "unit": "batch-equivalent",
    "evaluationLimit": 500,
    "evaluationsReserved": 7,
    "simulationStepsReserved": 420
  },
  "truncated": false,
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
  }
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
  - id: flammable
    kind: flag
subsystems:
  - id: core
    name: Core
    tier: core              # core | support | flavor
nodes:
  - id: fire
    # pool | source | drain | converter | gate | register | mechanic | entity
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
    kind: interaction       # flow | state | interaction
    from: fire
    to: wood
    label: ignites
    polarity: "+"           # "+" | "-" (optional)
    strength: modifier      # modifier | gate (optional)
noInteraction: []           # optional; records intentionally unconnected pairs
invariants: []              # optional
```

## Error handling

Check the MCP tool result's `isError` before treating JSON in its text
content as a result. Invalid requests that fail JSON-RPC or argument checking
are protocol errors, not tool result objects.

- Missing or disallowed paths return a tool text error.
- For a model that fails validation, `read_model` returns `valid: false`,
  `errors`, `yaml` and `hash`. Analysis and execution tools reject the model
  with `{ path, valid: false, errors }`.
- A structural patch problem (e.g. adding a node that already exists) or a
  patch that produces an invalid model returns
  `{ valid: false, written: false, errors, message }`.
- Analysis tools reject an unknown `node` and return validation errors for an
  invalid model.
- `simulate` returns `{ path, errors }` for options the model cannot run with,
  such as an interactive schedule for a node that is not interactive.
- The search tools return `{ path, errors }` for an unknown objective or a
  failed run, with no successful ranking.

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
pnpm --filter "@mechflow/mcp..." build

claude mcp add mechflow -- \
  node /abs/path/to/mechflow/packages/mcp/dist/bin.js \
  --models /abs/path/to/your-project/models
```

### 2. Write a small model

Use a scratch models root where `watershed.yaml` does not yet exist. The map
has `rain` feeding `river` (both touch `wetness`), but no edge yet — so the
analysis will flag them as a ghost edge.

```json
{
  "name": "write_model",
  "arguments": {
    "path": "watershed.yaml",
    "yaml": "version: 1\nname: Watershed\ndescription: Rain feeds a river.\nproperties:\n  - id: wetness\n    kind: number\nsubsystems:\n  - id: core\n    name: Core\n    tier: core\nnodes:\n  - id: rain\n    kind: mechanic\n    name: Rain\n    reads: []\n    writes: [wetness]\n  - id: river\n    kind: mechanic\n    name: River\n    reads: [wetness]\n    writes: [wetness]\nedges: []\nnoInteraction: []\ninvariants: []\n"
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
