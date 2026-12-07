// Purpose: run a read-only, versioned experiment and write JSON or CSV to stdout.
// Usage: node Tools/run-experiment.mjs --models DIR --path ID --seed=42 --steps 12
// 2026-12-04; Node 22+ and built workspace; see docs/run-experiments.md.
import { parseArgs } from "node:util";
import { engineRevision, experimentCsv, runExperiment } from "../packages/mcp/dist/experiment.js";

const usage = "Usage: node Tools/run-experiment.mjs --models DIR --path ID --seed=INTEGER --steps N " +
  "[--runs N] [--format json|csv] [--engine-commit SHA]";

function integer(text) {
  const value = Number(text);
  if (!/^-?\d+$/.test(text ?? "") || !Number.isSafeInteger(value)) throw new Error("invalid integer");
  return value;
}

async function main() {
  const { values } = parseArgs({ options: {
    models: { type: "string" }, path: { type: "string" }, seed: { type: "string" }, steps: { type: "string" },
    runs: { type: "string" }, format: { type: "string", default: "json" },
    "engine-commit": { type: "string" }, help: { type: "boolean" },
  } });
  if (values.help) { console.log(usage); return 0; }
  if (!values.models || !values.path || !["json", "csv"].includes(values.format)) throw new Error("invalid arguments");
  const revision = values["engine-commit"] ?? process.env.MECHFLOW_ENGINE_COMMIT;
  const engineCommit = engineRevision(revision);
  if (values["engine-commit"] !== undefined && engineCommit === null) throw new Error("invalid commit");
  const result = await runExperiment(values.models, values.path, {
    seed: integer(values.seed), steps: integer(values.steps),
    ...(values.runs === undefined ? {} : { runs: integer(values.runs) }),
  }, engineCommit);
  const ok = result.manifest.resultKind === "completed";
  if (values.format === "json") {
    console.log(JSON.stringify(result));
    return ok ? 0 : 1;
  }
  const csv = ok && result.result ? experimentCsv(result.result) : null;
  if (csv === null) {
    const manifest = { ...result.manifest, resultRef: null, ...(ok ? {
      resultKind: "bounded", endReason: "resultBudget",
      errors: [{ path: "result", message: "CSV exceeds the experiment output budget" }],
    } : {}) };
    console.error(JSON.stringify({ manifest }));
    return 1;
  }
  process.stdout.write(csv);
  return 0;
}

try { process.exitCode = await main(); }
catch { console.error(usage); process.exitCode = 2; }
