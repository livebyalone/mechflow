import type { Finding } from "../analysis/types.js";
import { checkBatchWork, MAX_RUNS } from "../sim/montecarlo.js";
import { MAX_STEPS } from "../sim/run.js";
import type { SimError } from "../sim/types.js";
import {
  DEFAULT_MAX_EVALUATIONS,
  DEFAULT_RUNS,
  MAX_SEARCH_EVALUATIONS,
  MAX_SEARCH_WORK,
  type SearchOptions,
  type SearchResult,
} from "./types.js";

/**
 * Counts evaluations against a search's `maxEvaluations`. An analysis asks
 * before each evaluation, and reports `used` as `evaluationsUsed`.
 */
export class Budget {
  private spent = 0;

  constructor(readonly max: number) {}

  get used(): number {
    return this.spent;
  }

  get remaining(): number {
    return Math.max(0, this.max - this.spent);
  }

  /** Whether `count` more evaluations fit. */
  fits(count: number): boolean {
    return Number.isSafeInteger(count) && count >= 0 && count <= this.remaining;
  }

  /** Spend `count` evaluations; false (and nothing spent) if they do not fit. */
  take(count = 1): boolean {
    if (!this.fits(count)) return false;
    this.spent += count;
    return true;
  }
}

export interface ResolvedSearchBudget {
  seed: number;
  steps: number;
  runs: number;
  maxEvaluations: number;
}

/** Validate every arithmetic operand before deriving candidate or work counts. */
export function resolveSearchBudget(
  options: SearchOptions,
): { ok: true; budget: ResolvedSearchBudget } | { ok: false; errors: SimError[] } {
  const errors: SimError[] = [];
  if (!Number.isSafeInteger(options.seed)) {
    errors.push({ path: "options.seed", message: "seed must be a whole number" });
  }
  if (!(Number.isSafeInteger(options.steps) && options.steps >= 1 && options.steps <= MAX_STEPS)) {
    errors.push({ path: "options.steps", message: `steps must be a whole number from 1 to ${MAX_STEPS}` });
  }
  const { runs = DEFAULT_RUNS, maxEvaluations = DEFAULT_MAX_EVALUATIONS } = options;
  if (!(Number.isSafeInteger(runs) && runs >= 1 && runs <= MAX_RUNS)) {
    errors.push({ path: "options.runs", message: `runs must be a whole number from 1 to ${MAX_RUNS}` });
  }
  if (!(Number.isSafeInteger(maxEvaluations) && maxEvaluations >= 1 && maxEvaluations <= MAX_SEARCH_EVALUATIONS)) {
    errors.push({ path: "options.maxEvaluations", message: `maxEvaluations must be a whole number from 1 to ${MAX_SEARCH_EVALUATIONS}` });
  }
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, budget: { seed: options.seed, steps: options.steps, runs, maxEvaluations } };
}

/** Multiply non-negative safe integers without silently losing precision. */
export function checkedProduct(values: readonly number[]): number | null {
  let product = 1;
  for (const value of values) {
    if (!Number.isSafeInteger(value) || value < 0) return null;
    if (value !== 0 && product > Math.floor(Number.MAX_SAFE_INTEGER / value)) return null;
    product *= value;
  }
  return product;
}

/** Apply both the per-candidate batch cap and the whole-search work cap. */
export function checkSearchWork(evaluations: number, runs: number, steps: number): SimError[] {
  const batchErrors = checkBatchWork(runs, steps);
  if (batchErrors.length > 0) return batchErrors;
  const work = checkedProduct([evaluations, runs, steps]);
  if (work === null) {
    return [{ path: "options", code: "WORK_OVERFLOW", message: "search work exceeds the safe integer range" }];
  }
  if (work > MAX_SEARCH_WORK) {
    return [{ path: "options", code: "SEARCH_WORK_EXCEEDED", message: "search exceeds the total simulation-work budget" }];
  }
  return [];
}

export function invalidSearchOption(key: string, message: string): { ok: false; errors: SimError[] } {
  return { ok: false, errors: [{ path: `options.${key}`, message }] };
}

/** Attach a receipt for an already validated reservation. */
export function searchResult<Report>(
  options: ResolvedSearchBudget, reserved: number, used: number,
  report: Report, findings: Finding[], truncated = false,
): SearchResult<Report> {
  return {
    findings: findings.map((finding) => ({ ...finding, evidence: "dynamic" })),
    report,
    evaluationsUsed: used,
    budget: {
      unit: "batch-equivalent",
      evaluationLimit: options.maxEvaluations,
      evaluationsReserved: reserved,
      simulationStepsReserved: reserved * options.runs * options.steps,
    },
    truncated,
  };
}

export function evaluationBudgetError(message: string): { ok: false; errors: SimError[] } {
  return {
    ok: false,
    errors: [{ path: "options.maxEvaluations", code: "EVALUATION_BUDGET_EXCEEDED", message }],
  };
}
