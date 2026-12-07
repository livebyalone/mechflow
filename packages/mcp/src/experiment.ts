import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  MAX_BATCH_WORK, MAX_RUNS, MAX_STEPS, monteCarlo, parseModelYaml, simulate,
  type Model, type MonteCarloResult, type SimError, type Trace,
} from "@mechflow/core";
import { hashYaml, resolveModelPath } from "@mechflow/files";

export const EXPERIMENT_VERSION = 1;
export const SEMANTICS_VERSION = 1;
const MAX_INPUT_BYTES = 8 * 1024 * 1024;
const MAX_RESULT_BYTES = 2 * 1024 * 1024;

interface InputReceipt {
  path: string | null;
  inputBytes: number | null;
  inputDigest: string | null;
  /** Conditional-write token for the source; not the input digest. */
  baseHash: string | null;
}

type Input = InputReceipt & (
  { ok: true; model: Model } |
  { ok: false; reason: "modelUnavailable" | "inputBudget" | "utf8" | "schema"; errors: SimError[] }
);

const noInput: InputReceipt = { path: null, inputBytes: null, inputDigest: null, baseHash: null };
const unavailable: Input = { ...noInput, ok: false, reason: "modelUnavailable",
  errors: [{ path: "path", message: "model is not available in the selected root" }] };

async function readInput(root: string, id: string): Promise<Input> {
  const entry = resolveModelPath(root, id);
  if (entry?.kind !== "file") return unavailable;
  const chunks: Buffer[] = [];
  try {
    // Do not restore stale swaps or create files in the model tree. Stay inside
    // the same trusted-root contract as the model migration preview.
    for await (const chunk of createReadStream(entry.absolute, { end: MAX_INPUT_BYTES })) chunks.push(chunk as Buffer);
  } catch {
    return unavailable;
  }
  const bytes = Buffer.concat(chunks);
  if (bytes.length > MAX_INPUT_BYTES) return { ...noInput, path: entry.path, ok: false, reason: "inputBudget",
    errors: [{ path: "path", message: "model exceeds the 8 MiB experiment input budget" }] };
  const receipt = {
    path: entry.path, inputBytes: bytes.length,
    inputDigest: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
  };
  let yaml: string;
  try { yaml = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch {
    return { ...receipt, baseHash: null, ok: false, reason: "utf8",
      errors: [{ path: "YAML", message: "model is not valid UTF-8" }] };
  }
  const parsed = parseModelYaml(yaml);
  const source = { ...receipt, baseHash: hashYaml(yaml) };
  return parsed.ok ? { ...source, ok: true, model: parsed.model }
    : { ...source, ok: false, reason: "schema", errors: parsed.errors };
}

function sourceReceipt(input: Input): InputReceipt {
  const { path, inputBytes, inputDigest, baseHash } = input;
  return { path, inputBytes, inputDigest, baseHash };
}

/** Validate exact bytes without returning the YAML or testing simulation readiness. */
export async function inspectExperimentInput(root: string, id: string) {
  const input = await readInput(root, id);
  return {
    formatVersion: EXPERIMENT_VERSION, ...sourceReceipt(input),
    schemaValid: input.ok ? true : input.reason === "schema" ? false : null,
    resultKind: input.ok ? "completed" : input.reason === "inputBudget" ? "bounded" : "invalid",
    endReason: input.ok ? "schemaValid" : input.reason,
    errors: input.ok ? [] : input.errors,
  };
}

export interface ExperimentOptions {
  seed: number;
  steps: number;
  /** Omit for a direct seed; explicitly passing even 1 uses batch seed derivation. */
  runs?: number;
}

type Result = { mode: "single"; trace: Trace } | { mode: "monteCarlo"; batch: MonteCarloResult };
type ResultKind = "invalid" | "failed" | "bounded" | "completed";
type Warnings = Trace["steps"][number]["warnings"];

export function engineRevision(value: string | undefined): string | null {
  return value && /^[a-f0-9]{40}$/i.test(value) ? value.toLowerCase() : null;
}

/** A conservative logical weight, not a timing claim or a formula operation count. */
function modelWork(model: Model, steps: number, runs: number): number {
  return runs * (steps + 1) * (1 + model.nodes.length + model.edges.length +
    (model.invariants?.length ?? 0) + (model.endConditions?.length ?? 0));
}

/** Build one read-only, replayable result envelope for both CLI and MCP. */
export async function runExperiment(root: string, id: string, request: ExperimentOptions, engineCommit: string | null) {
  const { seed, steps, runs } = request;
  const options = { steps, runs: runs ?? null };
  const amount = runs ?? 1;
  const input = await readInput(root, id);
  const provenance = sourceReceipt(input);
  const validOptions = Number.isSafeInteger(seed) && Number.isSafeInteger(steps) && steps >= 1 && steps <= MAX_STEPS &&
    Number.isSafeInteger(amount) && amount >= 1 && amount <= MAX_RUNS;
  const work = input.ok && validOptions ? modelWork(input.model, steps, amount) : null;
  const common = {
    formatVersion: EXPERIMENT_VERSION, engineCommit, semanticsVersion: SEMANTICS_VERSION, ...provenance, seed, options,
    workBudget: { unit: "weighted-model-ticks", requested: work, limit: MAX_BATCH_WORK,
      maxInputBytes: MAX_INPUT_BYTES, maxResultBytes: MAX_RESULT_BYTES },
  };
  const receipt = (resultKind: ResultKind, endReason: string, result: Result | null,
    errors: SimError[] = [], warnings: Warnings | null = null) => ({
    manifest: { ...common, resultKind, endReason, errors, warnings, resultRef: result === null ? null : "#/result" },
    result,
  });
  let envelope: ReturnType<typeof receipt>;
  if (!input.ok) {
    envelope = receipt(input.reason === "inputBudget" ? "bounded" : "invalid", input.reason, null, input.errors);
  } else if (!validOptions) {
    return receipt("invalid", "options", null, [{ path: "options", message: "invalid seed, steps or runs" }]);
  } else if (work === null || !Number.isSafeInteger(work) || work > MAX_BATCH_WORK) {
    return receipt("bounded", "workBudget", null, [{ path: "options", message: "experiment exceeds the model-work budget" }]);
  } else if (runs !== undefined) {
    const batch = monteCarlo(input.model, { seed, steps, runs });
    if (batch.ok) envelope = receipt("completed", "batchComplete", { mode: "monteCarlo", batch: batch.result });
    else {
      const failed = batch.errors.some((error) => error.failure);
      envelope = receipt(failed ? "failed" : "invalid", failed ? "error" : "initialize", null, batch.errors);
    }
  } else {
    const result = simulate(input.model, { seed, steps });
    if (!result.ok) envelope = receipt("invalid", "initialize", null, result.errors);
    else {
      const { trace } = result;
      const end = trace.end!;
      const warnings = [...new Map(trace.steps.flatMap((step) => step.warnings)
        .map((warning) => [JSON.stringify(warning), warning])).values()];
      const errors = end.reason === "error" ? [{ path: end.path ?? "simulation", message: end.message }] : [];
      envelope = receipt(end.reason === "error" ? "failed" : "completed", end.reason, { mode: "single", trace }, errors, warnings);
    }
  }
  let nonFinite = false;
  const encoded = JSON.stringify(envelope, (_, value: unknown) => {
    if (typeof value === "number" && !Number.isFinite(value)) nonFinite = true;
    return value;
  });
  if (nonFinite) return receipt("failed", "nonFiniteResult", null,
    [{ path: "result", message: "the result contains numbers that cannot be represented in JSON" }]);
  return Buffer.byteLength(encoded) <= MAX_RESULT_BYTES ? envelope
    : receipt("bounded", "resultBudget", null, [{ path: "result", message: "experiment result exceeds the 2 MiB output budget" }]);
}

/** CSV is a successful run's numeric time series, not an error/trace transport. */
export function experimentCsv(result: Result): string | null {
  const rows = ["kind,id,step,statistic,value,unit"];
  const add = (kind: string, id: string, step: number, stat: string, value: number) => {
    // Treat identifiers as text even when a spreadsheet interprets cells as formulas.
    const safe = /^[\s=+@-]/.test(id) ? `'${id}` : id;
    const cell = /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
    rows.push(`${kind},${cell},${step},${stat},${value},model-defined`);
  };
  if (result.mode === "single") {
    const { trace } = result;
    for (const [step, values] of [trace.initial, ...trace.steps].entries()) {
      for (const id of Object.keys(values.amounts).sort()) add("pool", id, step, "value", values.amounts[id]!);
      for (const id of Object.keys(values.registers).sort()) add("register", id, step, "value", values.registers[id]!);
    }
  } else {
    const { pools, registers } = result.batch;
    for (const [kind, series] of [["pool", pools], ["register", registers]] as const) {
      for (const id of Object.keys(series).sort()) series[id]!.forEach((spread, step) => {
        for (const stat of ["mean", "p5", "p25", "p50", "p75", "p95"] as const) add(kind, id, step, stat, spread[stat]);
      });
    }
  }
  const csv = `${rows.join("\r\n")}\r\n`;
  return Buffer.byteLength(csv) <= MAX_RESULT_BYTES ? csv : null;
}
