/**
 * Scores one candidate against an objective (docs/search-design.md,
 * "Objectives" and "Evaluations and budgets"). An evaluation is a Monte Carlo
 * batch; every candidate scored with the same seed and run count sees the same
 * derived seeds, so differences between candidates come from the candidate,
 * not from luck.
 */

import { evaluate, parseFormula, references, type Expr } from "../formula/index.js";
import type { Model, Objective } from "../model/types.js";
import { monteCarlo, spread, valuesAt, type MonteCarloResult } from "../sim/montecarlo.js";
import { createRng } from "../sim/rng.js";
import { failedRunDiagnostic } from "../sim/run.js";
import type { FailedRunEnd, SimError, Trace } from "../sim/types.js";
import { DEFAULT_RUNS, type Candidate } from "./types.js";

export interface EvaluateOptions {
  objective: string | Objective;
  seed: number;
  steps: number;
  runs?: number;
}

export interface Evaluation {
  /** The mean of the objective's measure over the batch's runs. */
  score: number;
  p5: number;
  p50: number;
  p95: number;
  /** The measure of every run, by run index. */
  perRun: number[];
  /** The batch, with its traces, for checks that read them. */
  batch: MonteCarloResult;
}

export type EvaluateResult =
  { ok: true; evaluation: Evaluation } | { ok: false; errors: SimError[] };

/** An objective, resolved and with its expression parsed. */
export interface ResolvedObjective {
  objective: Objective;
  expr: Expr | null;
}

/** Look up and parse `objective`; an unknown id or a bad expression is an error. */
export function resolveObjective(
  model: Model,
  objective: string | Objective,
): { ok: true; resolved: ResolvedObjective } | { ok: false; errors: SimError[] } {
  const path = "options.objective";
  const found =
    typeof objective === "string" ? model.objectives?.find((o) => o.id === objective) : objective;
  if (!found) {
    return { ok: false, errors: [{ path, message: `unknown objective "${String(objective)}"` }] };
  }
  if (found.measure === "endStep") return { ok: true, resolved: { objective: found, expr: null } };
  const parsed = parseFormula(found.expr);
  if (!parsed.ok) {
    return {
      ok: false,
      errors: [{ path: `${path}.expr`, message: `invalid formula: ${parsed.error.message}` }],
    };
  }
  const known = new Set([
    ...model.nodes.map((n) => n.id),
    ...(model.parameters ?? []).map((p) => p.id),
  ]);
  const unknown = references(parsed.ast).filter((id) => !known.has(id));
  if (unknown.length > 0) {
    return {
      ok: false,
      errors: unknown.map((id) => ({
        path: `${path}.expr`,
        message: `formula references unknown node "${id}"`,
      })),
    };
  }
  return { ok: true, resolved: { objective: found, expr: parsed.ast } };
}

/**
 * Orient a score so that higher is always better: scores of a `min`
 * objective are negated.
 */
export function oriented(score: number, objective: Objective): number {
  return objective.sense === "max" ? score : -score;
}

export function scoreOverflow(): { ok: false; errors: SimError[] } {
  return { ok: false, errors: [{
    path: "options.objective.expr", code: "SEARCH_SCORE_OVERFLOW",
    message: "aggregate objective score is outside the finite number range",
  }] };
}

/** Score `candidate` on `model` over a Monte Carlo batch. */
export function evaluateCandidate(
  model: Model,
  candidate: Candidate,
  options: EvaluateOptions,
): EvaluateResult {
  const resolved = resolveObjective(model, options.objective);
  if (!resolved.ok) return resolved;
  const batch = monteCarlo(model, {
    seed: options.seed,
    runs: options.runs ?? DEFAULT_RUNS,
    steps: options.steps,
    keepTraces: true,
    ...(candidate.strategy !== undefined ? { strategy: candidate.strategy } : {}),
    ...(candidate.parameters ? { parameters: candidate.parameters } : {}),
    ...(candidate.overrides ? { overrides: candidate.overrides } : {}),
  });
  if (!batch.ok) return batch;
  const parameters: Record<string, number> = {};
  for (const p of model.parameters ?? [])
    parameters[p.id] = candidate.parameters?.[p.id] ?? p.value;
  const perRun: number[] = [];
  for (const [runIndex, trace] of batch.result.traces!.entries()) {
    const measure = measureTrace(trace, resolved.resolved, options.steps, parameters);
    if (!measure.ok) {
      return { ok: false, errors: [failedRunDiagnostic(measure.end, {
        runIndex, seed: trace.seed, stepsRun: measure.stepsRun,
      })] };
    }
    perRun.push(measure.score);
  }
  const { mean, p5, p50, p95 } = spread(perRun);
  if (![mean, p5, p50, p95].every(Number.isFinite)) return scoreOverflow();
  return { ok: true, evaluation: { score: mean, p5, p50, p95, perRun, batch: batch.result } };
}

type MeasureResult =
  | { ok: true; score: number }
  | { ok: false; end: FailedRunEnd; stepsRun: number };

/**
 * Score only a non-failed trace. A run that reached an end condition early
 * holds its last values; `endStep` scores `steps + 1` if none was reached.
 */
export function measureTrace(
  trace: Trace,
  { objective, expr }: ResolvedObjective,
  steps: number,
  parameters: Record<string, number>,
): MeasureResult {
  if (trace.end?.reason === "error") {
    return { ok: false, end: trace.end, stepsRun: trace.steps.length };
  }
  if (objective.measure === "endStep") {
    const score = trace.end?.reason === "endCondition" ? trace.end.step : steps + 1;
    return { ok: true, score };
  }
  // A dice roll in an objective is drawn from the run's own seed, so the
  // score stays reproducible.
  const rng = createRng(trace.seed);
  const at = (step: number): number => {
    const { amounts, registers } = valuesAt(trace, step);
    const value = evaluate(expr!, {
      lookup: (id) => amounts[id] ?? registers[id] ?? parameters[id] ?? 0,
      rng: () => rng.next(),
    });
    if (!Number.isFinite(value)) throw new Error("objective value must be finite");
    return value;
  };
  let step = steps;
  try {
    if (objective.measure === "final") return { ok: true, score: at(step) };
    let total = 0;
    for (step = 1; step <= steps; step++) {
      total += at(step);
      if (!Number.isFinite(total)) throw new Error("objective sum must be finite");
    }
    return { ok: true, score: total / steps };
  } catch (error) {
    return {
      ok: false,
      end: {
        reason: "error", step, path: "options.objective.expr",
        message: error instanceof Error ? error.message : String(error),
      },
      stepsRun: trace.steps.length,
    };
  }
}
