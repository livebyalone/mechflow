/**
 * The optimiser player (docs/search-design.md, "Optimiser player
 * (search-unintended-optimum)"): a greedy player that picks its fires each
 * step by rollout, to show what the design actually rewards.
 */

import type { Finding } from "../analysis/types.js";
import type { Model, Objective, Strategy } from "../model/types.js";
import { createEngine, type Engine } from "../sim/engine.js";
import { spread } from "../sim/montecarlo.js";
import { deriveSeed, createRng } from "../sim/rng.js";
import { createRun, failedRunDiagnostic, prepareModel, stepError } from "../sim/run.js";
import type { SimError, SimState, StepRecord, Trace } from "../sim/types.js";
import { validateModel } from "../model/schema.js";
import {
  evaluateCandidate,
  measureTrace,
  oriented,
  resolveObjective,
  scoreOverflow,
  type ResolvedObjective,
} from "./evaluate.js";
import { checkedProduct, checkSearchWork, evaluationBudgetError, invalidSearchOption, resolveSearchBudget, searchResult } from "./budget.js";
import type { SearchOptions, SearchResult } from "./types.js";

export interface OptimizerOptions extends SearchOptions {
  /** Steps each rollout plays ahead; default 10. */
  horizon?: number;
  /** Rollouts per action; default 4. */
  rollouts?: number;
  /** Fires the player may make per step; default 1. */
  actionsPerStep?: number;
  /** Flag when the player beats every intended strategy by this fraction; default 0.2. */
  minMargin?: number;
  parameters?: Record<string, number>;
  overrides?: Record<string, number>;
}

export const OPTIMIZER_DEFAULTS = {
  horizon: 10,
  rollouts: 4,
  actionsPerStep: 1,
  minMargin: 0.2,
} as const;

export interface OptimizerReport {
  objective: Objective;
  /** The mean of the objective's measure over the player's games. */
  score: number;
  p5: number;
  p50: number;
  p95: number;
  /** Fires per node over all games, most first. */
  fires: { node: string; count: number; perStep: number }[];
  /** A rule strategy built from the fires, to save into the model and replay. */
  strategy: Strategy | null;
  /** That strategy's own score, evaluated like any candidate. */
  strategyScore: number | null;
  /** Every intended model strategy's score. */
  intended: { id: string; score: number }[];
  /** The first game, for replay in the web app (its fires are `firedByHand`). */
  trace: Trace;
}

export type OptimizerResult =
  { ok: true; result: SearchResult<OptimizerReport> } | { ok: false; errors: SimError[] };

export function optimizePlayer(model: Model, options: OptimizerOptions): OptimizerResult {
  const resolved = resolveObjective(model, options.objective);
  if (!resolved.ok) return resolved;
  const objective = resolved.resolved.objective;
  const resolvedBudget = resolveSearchBudget(options);
  if (!resolvedBudget.ok) return resolvedBudget;
  const { runs, steps, seed, maxEvaluations } = resolvedBudget.budget;
  const {
    horizon = OPTIMIZER_DEFAULTS.horizon,
    rollouts = OPTIMIZER_DEFAULTS.rollouts,
    actionsPerStep = OPTIMIZER_DEFAULTS.actionsPerStep,
    minMargin = OPTIMIZER_DEFAULTS.minMargin,
  } = options;
  for (const [key, value] of Object.entries({ horizon, rollouts, actionsPerStep })) {
    if (!(Number.isSafeInteger(value) && value >= 1)) {
      return {
        ok: false,
        errors: [
          { path: `options.${key}`, message: `${key} must be a whole number of at least 1` },
        ],
      };
    }
  }

  if (!Number.isFinite(minMargin) || minMargin < 0) return invalidSearchOption("minMargin", "minMargin must be nonnegative and finite");
  const valid = validateModel(model);
  if (!valid.ok) return { ok: false, errors: valid.errors };
  const actions = valid.model.nodes
    .filter((n) => "activation" in n && n.activation === "interactive")
    .map((n) => n.id)
    .sort();
  const intended = (model.strategies ?? []).filter((s) => s.intended);

  // One game batch, every configured rollout, every intended strategy, and
  // one reserved batch for the possible derived strategy. No early-end credit.
  const rolloutCost = checkedProduct([actions.length + 1, rollouts, horizon, actionsPerStep]);
  const comparisonCost = 2 + intended.length;
  if (rolloutCost === null || rolloutCost > Number.MAX_SAFE_INTEGER - comparisonCost) {
    return { ok: false, errors: [{
      path: "options", code: "WORK_OVERFLOW", message: "optimiser work exceeds the safe integer range",
    }] };
  }
  const needed = rolloutCost + comparisonCost;
  if (needed > maxEvaluations) {
    return evaluationBudgetError("maxEvaluations is too small for the optimiser plan; lower rollouts or horizon");
  }
  const workErrors = checkSearchWork(needed, runs, steps);
  if (workErrors.length > 0) return { ok: false, errors: workErrors };

  const prepared = prepareModel(valid.model, {
    seed,
    ...(options.parameters ? { parameters: options.parameters } : {}),
    ...(options.overrides ? { overrides: options.overrides } : {}),
  });
  if (!prepared.ok) return prepared;
  const created = createEngine(prepared.model);
  if (!created.ok) return created;
  const engine = created.engine;
  const parameters: Record<string, number> = {};
  for (const p of prepared.model.parameters ?? []) parameters[p.id] = p.value;

  const fires = new Map<string, number>(actions.map((id) => [id, 0]));
  const measures: number[] = [];
  let first: Trace | null = null;
  for (let game = 0; game < runs; game++) {
    const gameSeed = deriveSeed(seed, game);
    const run = createRun(prepared.model, { seed: gameSeed, steps });
    if (!run.ok) return run;
    while (!run.run.trace.end) {
      const chosen = choose(engine, run.run.state, actions, actionsPerStep, {
        resolved: resolved.resolved,
        horizon,
        rollouts,
        seed: deriveSeed(gameSeed, run.run.state.step + 1),
        game,
        gameSeed,
        parameters,
      });
      if (!chosen.ok) return { ok: false, errors: [chosen.error] };
      for (const id of chosen.fire) {
        run.run.fire(id);
        fires.set(id, fires.get(id)! + 1);
      }
      if (run.run.step() === null) break;
    }
    const measure = measureTrace(run.run.trace, resolved.resolved, steps, parameters);
    if (!measure.ok) {
      return { ok: false, errors: [failedRunDiagnostic(measure.end, {
        runIndex: game, seed: gameSeed, stepsRun: measure.stepsRun,
      })] };
    }
    measures.push(measure.score);
    first ??= run.run.trace;
  }
  const { mean, p5, p50, p95 } = spread(measures);
  if (![mean, p5, p50, p95].every(Number.isFinite)) return scoreOverflow();
  let used = 1 + rolloutCost;

  const fired = [...fires.entries()]
    .filter(([, count]) => count > 0)
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
  const totalSteps = runs * steps;
  const strategy: Strategy | null =
    fired.length > 0
      ? {
          id: "optimizer",
          description: `What the optimiser player fired on ${objective.id}, most often first.`,
          actionsPerStep,
          rules: fired.map(([fire]) => ({ fire })),
        }
      : null;
  const evaluate = (candidate: Strategy | string): number | SimError[] => {
    used++;
    const result = evaluateCandidate(
      model,
      {
        strategy: candidate,
        ...(options.parameters ? { parameters: options.parameters } : {}),
        ...(options.overrides ? { overrides: options.overrides } : {}),
      },
      { objective, seed, steps, runs },
    );
    return result.ok ? result.evaluation.score : result.errors;
  };
  let strategyScore: number | null = null;
  if (strategy) {
    const scored = evaluate(strategy);
    if (typeof scored !== "number") return { ok: false, errors: scored };
    strategyScore = scored;
  }
  const intendedScores: { id: string; score: number }[] = [];
  for (const s of intended) {
    const scored = evaluate(s.id);
    if (typeof scored !== "number") return { ok: false, errors: scored };
    intendedScores.push({ id: s.id, score: scored });
  }

  const findings: Finding[] = [];
  const bestIntended = intendedScores.sort(
    (a, b) => oriented(b.score, objective) - oriented(a.score, objective),
  )[0];
  if (bestIntended) {
    const lead = oriented(mean, objective) - oriented(bestIntended.score, objective);
    if (lead > 0 && lead >= minMargin * Math.abs(bestIntended.score)) {
      const top = fired.slice(0, 3).map(([id]) => id);
      findings.push({
        id: "search-unintended-optimum:optimizer",
        check: "search-unintended-optimum",
        severity: "warning",
        title: `A greedy player beats every intended strategy`,
        detail:
          `Choosing fires by lookahead scores ${round(mean)} on ${objective.id}, ahead of the best intended ` +
          `strategy (${bestIntended.id}, ${round(bestIntended.score)}). ` +
          (top.length > 0 ? `It mostly fires ${top.join(", ")}.` : "It fires nothing."),
        nodes: top,
        edges: [],
        data: {
          objective: objective.id,
          score: mean,
          intended: intendedScores,
          strategy,
          seed,
        },
      });
    }
  }

  return {
    ok: true,
    result: searchResult<OptimizerReport>(resolvedBudget.budget, needed, used, {
      objective,
      score: mean,
      p5,
      p50,
      p95,
      fires: fired.map(([node, count]) => ({ node, count, perStep: count / totalSteps })),
      strategy,
      strategyScore,
      intended: intendedScores,
      trace: first!,
    }, findings),
  };
}

interface Lookahead {
  resolved: ResolvedObjective;
  horizon: number;
  rollouts: number;
  /** Seeds every rollout of this step, so a choice is reproducible. */
  seed: number;
  game: number;
  gameSeed: number;
  parameters: Record<string, number>;
}

type LookaheadScore = { ok: true; score: number } | { ok: false; error: SimError };

/**
 * Pick up to `count` fires for the next step, one at a time: each round tries
 * every remaining action and doing nothing, and stops when doing nothing is
 * best. Ties go to doing nothing, then to the lowest id.
 */
function choose(
  engine: Engine,
  state: SimState,
  actions: string[],
  count: number,
  look: Lookahead,
): { ok: true; fire: string[] } | { ok: false; error: SimError } {
  const value = (fire: string[]): LookaheadScore => {
    let total = 0;
    for (let index = 0; index < look.rollouts; index++) {
      const seed = deriveSeed(look.seed, index);
      const measure = rollout(engine, state, fire, seed, look);
      if (!measure.ok) {
        return {
          ok: false,
          error: failedRunDiagnostic({ ...measure.end, step: state.step + measure.end.step }, {
            runIndex: look.game,
            seed: look.gameSeed,
            stepsRun: state.step + measure.stepsRun,
            rollout: { index, seed, fire },
          }),
        };
      }
      total += measure.score;
      if (!Number.isFinite(total)) return { ok: false, error: scoreOverflow().errors[0]! };
    }
    return { ok: true, score: oriented(total / look.rollouts, look.resolved.objective) };
  };
  const chosen: string[] = [];
  for (let round = 0; round < count; round++) {
    const idle = value(chosen);
    if (!idle.ok) return idle;
    let best = idle.score;
    let pick: string | null = null;
    for (const id of actions) {
      if (chosen.includes(id)) continue;
      const candidate = value([...chosen, id]);
      if (!candidate.ok) return candidate;
      if (candidate.score > best) {
        best = candidate.score;
        pick = id;
      }
    }
    if (pick === null) break;
    chosen.push(pick);
  }
  return { ok: true, fire: chosen };
}

/** Play `fire` now, then `horizon - 1` steps of doing nothing; score the result. */
function rollout(
  engine: Engine,
  start: SimState,
  fire: string[],
  seed: number,
  look: Lookahead,
): ReturnType<typeof measureTrace> {
  const rng = createRng(seed);
  const steps: StepRecord[] = [];
  let state = start;
  let end: Trace["end"];
  for (let i = 0; i < look.horizon; i++) {
    let next: { state: SimState; record: StepRecord };
    try {
      next = engine.step(state, rng, i === 0 && fire.length > 0 ? { fire } : {});
    } catch (error) {
      return { ok: false, end: stepError(error, i + 1), stepsRun: steps.length };
    }
    state = next.state;
    steps.push(next.record);
    if (next.record.ended.length > 0) {
      end = { reason: "endCondition", step: i + 1, conditions: next.record.ended };
      break;
    }
  }
  const trace: Trace = {
    seed,
    initial: { amounts: start.amounts, registers: start.registers },
    steps,
    invariantViolations: [],
    ...(end ? { end } : {}),
  };
  return measureTrace(trace, look.resolved, look.horizon, look.parameters);
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}
