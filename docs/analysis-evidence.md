# Reading analysis evidence

A finding's `evidence` describes why it was reported, independently of its severity:

| Value | meaning | Example |
| --- | --- | --- |
| `deterministic` | A computed fact for the given model, not a claim about its long-run behaviour | An undeclared property or the product of finite constant multipliers |
| `static` | A structural inference or conditional risk; no run is implied | A conversion cycle whose nominal input/output ratios multiply to more than 1 |
| `dynamic` | An observation from specific simulated runs or search settings | A sampled candidate beats an intended strategy at the given seeds and budget |

A conversion path needs activation and supply to actually run. A passive converter is not proof of growth; a per-step activation limit is not a proof of a lifetime stock bound either. A nonconstant multiplier has no constant product established by this check, not necessarily an unbounded product. A static result is not a bound on all simulations, and a dynamic result is not a proof outside its samples.

## Bounded combined report

`analyzeModel`/`analyze_model` returns `truncated`, `incomplete` (named checks or sections) and `workUsed`. Checks run in stable order. Indexing and cheap stages charge entries; some expensive finite stages reserve from graph shape before starting; cycle, multiplier and ghost-edge enumerators charge even when an examined path or pair yields no finding. The default ceiling is 8,000,000 analysis work units, not a millisecond or memory budget. `maxWork` can lower it. The Core option `maxFindings` can lower the default 500. The detailed sections (findings, matrix and ghost edges) share an approximate 256,000 compact JSON character cap, excluding small envelope fields and pretty-print whitespace. A model over 512,000 canonical JSON characters is reported as incomplete without running the checks. The enumerators also stop at 50 cycles per cycle check, 100 multiplier chains, or 500 ghost edges and report an incomplete stage if more were found or work ran out.

Cycle checks charge for a scan of the graph's strongly connected components before enumerating paths. Only components with multiple nodes or a self-loop can contain cycles. Skipping other paths preserves cycle order and the per-check cycle cap; `workUsed` and which checks finish within a given work budget can change.

`summary` counts only returned findings. An empty or partial section is not evidence that no problems exist. A matrix that does not fit is omitted rather than inventing missing cell relationships. The standalone MCP `list_ghost_edges` returns an analysis-truncated error instead of claiming a partial list is complete; use the combined report to inspect partial evidence. This budget does not limit parsing a file, input hashing, standalone effect traces, or the standalone interaction matrix. Search uses its own [simulation-work budget](search-design.md#evaluations-and-budgets).
