import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseModelYaml } from "../../src/model/io.js";
import type { Model } from "../../src/model/types.js";
import { optimizePlayer, type OptimizerOptions } from "../../src/search/optimizer.js";
import { simulate } from "../../src/sim/run.js";

function example(name: string): Model {
  const parsed = parseModelYaml(
    readFileSync(new URL(`../../../../fixtures/examples/${name}.yaml`, import.meta.url), "utf8"),
  );
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.errors));
  return parsed.model;
}

const options: OptimizerOptions = { objective: "wealth", seed: 1, steps: 30, runs: 2 };

function optimize(model: Model, extra: Partial<OptimizerOptions> = {}) {
  const result = optimizePlayer(model, { ...options, ...extra });
  if (!result.ok) throw new Error(JSON.stringify(result.errors));
  return result.result;
}

describe("optimiser player", () => {
  it("finds that farming beats the intended investment plan", () => {
    const { findings, report } = optimize(example("exploit"));
    expect(report.fires[0]!.node).toBe("farm");
    expect(report.intended.map((s) => s.id)).toEqual(["invest"]);
    expect(report.score).toBeGreaterThan(report.intended[0]!.score * 1.2);
    expect(findings.map((f) => f.id)).toEqual(["search-unintended-optimum:optimizer"]);
    expect(findings[0]!.nodes[0]).toBe("farm");
  });

  it("derives a replayable rule strategy from its fires", () => {
    const { report } = optimize(example("exploit"));
    expect(report.strategy!.rules[0]).toEqual({ fire: "farm" });
    const replay = simulate(example("exploit"), { seed: 1, steps: 30, strategy: report.strategy! });
    expect(replay.ok).toBe(true);
    expect(report.strategyScore).not.toBeNull();
  });

  it("records its first game with the fires as fires by hand", () => {
    const { report } = optimize(example("exploit"));
    expect(report.trace.steps).toHaveLength(30);
    expect(report.trace.steps.some((s) => s.firedByHand.includes("farm"))).toBe(true);
  });

  it("is reproducible", () => {
    expect(optimize(example("exploit")).report.score).toBe(
      optimize(example("exploit")).report.score,
    );
  });

  it("raises no finding when no strategy is intended", () => {
    const model = example("exploit");
    model.strategies = [];
    const { findings, report } = optimize(model);
    expect(findings).toEqual([]);
    expect(report.intended).toEqual([]);
  });

  function payingModel(rate: string): Model {
    return {
      version: 1,
      name: "Failing search",
      properties: [],
      subsystems: [],
      invariants: [],
      nodes: [
        { id: "s", kind: "source", name: "S", rate: 1 },
        { id: "p", kind: "pool", name: "P", start: 0 },
      ],
      edges: [{ id: "pay", kind: "flow", from: "s", to: "p", rate }],
      objectives: [{ id: "wealth", description: "Wealth", expr: "p", measure: "final", sense: "max" }],
    };
  }

  it("rejects the search when the actual game fails after viable lookahead", () => {
    const model = payingModel("dice(1, dice(1, 2) - 1)");
    // For search seed 6, the single rollout's first die is 2 but the actual
    // game's first die is 1, so only the game tries to roll a zero-sided die.
    expect(optimizePlayer(model, { ...options, seed: 6, steps: 1, horizon: 1, rollouts: 1 })).toEqual({
      ok: false,
      errors: [{
        path: "simulation",
        message: expect.stringContaining('edge "pay" rate'),
        failure: { runIndex: 0, seed: 1672766504, step: 1, stepsRun: 0 },
      }],
    });
  });

  it("rejects the search when an engine step in lookahead fails", () => {
    const model = payingModel("dice(1, 1 - p)");
    // A one-step game itself ends normally; a two-step lookahead does not.
    expect(simulate(model, { seed: 1, steps: 1 })).toMatchObject({
      ok: true, trace: { end: { reason: "steps", step: 1 } },
    });
    expect(optimizePlayer(model, { ...options, steps: 1, horizon: 2, rollouts: 1 })).toEqual({
      ok: false,
      errors: [{
        path: "simulation",
        message: expect.stringContaining('edge "pay" rate'),
        failure: {
          runIndex: 0, seed: 1580013426, step: 2, stepsRun: 1,
          rollout: { index: 0, seed: expect.any(Number), fire: [] },
        },
      }],
    });
  });

  it("counts the requested lookahead in the whole-search budget", () => {
    const model = example("exploit");
    model.endConditions = [{ id: "done", description: "Done", expr: "1" }];
    expect(optimizePlayer(model, { ...options, runs: 200, steps: 500, rollouts: 4 })).toMatchObject({
      ok: false,
      errors: [{ path: "options", code: "SEARCH_WORK_EXCEEDED" }],
    });
  });

  it("distinguishes overflow of legal lookahead operands from an exceeded evaluation budget", () => {
    expect(optimizePlayer(example("exploit"), { ...options, rollouts: Number.MAX_SAFE_INTEGER })).toMatchObject({
      ok: false,
      errors: [{ code: "WORK_OVERFLOW" }],
    });
  });

  it("refuses work that does not fit the budget", () => {
    const result = optimizePlayer(example("exploit"), { ...options, maxEvaluations: 20 });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors[0]!.path).toBe("options.maxEvaluations");
  });
});
