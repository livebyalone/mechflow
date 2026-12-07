import { describe, expect, it } from "vitest";
import { boundarySweep } from "../../src/search/boundary.js";
import { dominantCombinations } from "../../src/search/dominant.js";
import { evaluateCandidate } from "../../src/search/evaluate.js";
import { optimizePlayer } from "../../src/search/optimizer.js";
import { possibilitySpace } from "../../src/search/space.js";
import { compareSystems } from "../../src/search/systems.js";
import { loadExample } from "../helpers.js";

const options = { objective: "wealth", seed: 42, steps: 3, runs: 2 };
const searches = [boundarySweep, dominantCombinations, optimizePlayer, possibilitySpace, compareSystems].map(
  (search) => ({ name: search.name, search }),
);

describe("search budget contract", () => {
  it.each(searches)("rejects invalid dimensions before ranking ($name, C04)", ({ search }) => {
    const model = loadExample("narrow");
    expect(search(model, { ...options, runs: 0 })).toMatchObject({ ok: false, errors: [{ path: "options.runs" }] });
    expect(search(model, { ...options, steps: 1.5 })).toMatchObject({ ok: false, errors: [{ path: "options.steps" }] });
    expect(search(model, { ...options, maxEvaluations: 100_001 })).toMatchObject({
      ok: false, errors: [{ path: "options.maxEvaluations" }],
    });
  });

  it("uses one reservation for candidate search, model strategies and robustness (C03)", () => {
    const model = loadExample("narrow");
    model.strategies = [{ id: "smith-only", description: "One model strategy", rules: [{ fire: "smith" }] }];
    expect(possibilitySpace(model, { ...options, maxEvaluations: 1 })).toMatchObject({ ok: false });
    const plan = { ...options, maxEvaluations: 30, k: 3, top: 2 };
    const first = possibilitySpace(model, plan);
    expect(first).toMatchObject({ ok: true, result: {
      // 1 baseline + (4 + 6 + 4) sets + 1 strategy + 2 candidates × 3 settings.
      evaluationsUsed: 22,
      budget: { unit: "batch-equivalent", evaluationsReserved: 22, simulationStepsReserved: 132 },
      truncated: false,
    } });
    expect(possibilitySpace(model, plan)).toEqual(first);
  });

  it("validates even a field range that the candidate budget would skip", () => {
    const model = loadExample("narrow");
    expect(boundarySweep(model, { ...options, maxEvaluations: 1, fields: [{ path: "nodes.gold.start", min: 2, max: 1 }] }))
      .toMatchObject({ ok: false, errors: [{ path: "options.fields[0]" }] });
    expect(boundarySweep(model, { ...options, maxEvaluations: 1 })).toMatchObject({
      ok: true, result: { truncated: true, evaluationsUsed: 1 },
    });
  });

  it("budgets a singleton ID containing '+' separately from a pair", () => {
    const model = loadExample("narrow");
    const a = model.nodes.find((node) => node.id === "smith")!;
    model.nodes.push({ ...a, id: "jeweller+smith" });
    const both = dominantCombinations(model, {
      ...options, nodes: ["jeweller", "smith", "jeweller+smith"], k: 2, maxEvaluations: 7,
    });
    expect(both).toMatchObject({ ok: true, result: {
      evaluationsUsed: 7,
      report: { ranked: expect.arrayContaining([
        expect.objectContaining({ nodes: ["jeweller", "smith"] }),
        expect.objectContaining({ nodes: ["jeweller+smith"] }),
      ]) },
    } });
  });

  it("does not publish a batch score when aggregating finite per-run scores overflows", () => {
    const model = loadExample("narrow");
    const objective = { id: "big", description: "Large score", expr: "10 ^ 308", measure: "final", sense: "max" } as const;
    expect(evaluateCandidate(model, {}, { ...options, objective })).toMatchObject({
      ok: false, errors: [{ path: "options.objective.expr", code: "SEARCH_SCORE_OVERFLOW" }],
    });
  });
});
