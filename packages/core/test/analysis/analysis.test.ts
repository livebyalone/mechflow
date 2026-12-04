import { describe, expect, it } from "vitest";
import type { Report } from "../../src/analysis/report.js";
import { analyzeModel, hashModel } from "../../src/analysis/report.js";
import { findGhostEdges } from "../../src/analysis/ghost-edges.js";
import { loadExample } from "../helpers.js";
import { simulate } from "../../src/sim/run.js";
import { simulationChecks } from "../../src/sim/checks/index.js";

function ids(report: Report): string[] {
  return report.findings.map((f) => f.id);
}

describe("analyzeModel - infinite-loop", () => {
  const report = analyzeModel(loadExample("infinite-loop"));

  it("flags amplifying conversion topology as a static warning, not proof of unbounded stock", () => {
    expect(report.findings).toContainEqual(expect.objectContaining({
      id: "infinite-loops:a,b,c", severity: "warning", evidence: "static",
    }));
    expect(report.summary.byCheck["infinite-loops"]).toEqual({ errors: 0, warnings: 1, infos: 0 });
  });

  it("does not claim growth for a passive conversion ring without triggers (C01)", () => {
    const model = loadExample("infinite-loop");
    for (const node of model.nodes) if (node.kind === "converter") node.activation = "passive";
    const finding = analyzeModel(model, { checks: ["infinite-loops"] }).findings[0]!;
    expect(finding).toMatchObject({ severity: "warning", evidence: "static" });
    expect(finding.detail).toMatch(/activation/i);
    const result = simulate(model, { seed: 42, steps: 4 });
    if (!result.ok) throw new Error(JSON.stringify(result.errors));
    const original = result.trace.steps[0]!.amounts;
    expect(result.trace.steps.every((step) => Object.keys(original).every((id) => step.amounts[id] === original[id]))).toBe(true);
  });
});

describe("analyzeModel - elements", () => {
  const report = analyzeModel(loadExample("elements"));

  it("finds the fire/water ghost edge", () => {
    expect(ids(report)).toContain("ghost-edges:fire,water");
  });

  it("flags isolated mechanics with stable ids", () => {
    const isolated = ids(report).filter((id) => id.startsWith("interaction-matrix:isolated:"));
    expect(isolated).toEqual(
      ["interaction-matrix:isolated:electricity", "interaction-matrix:isolated:ice", "interaction-matrix:isolated:water"].sort(),
    );
  });

  it("names the property links of a mechanic with no interaction edges instead of calling it isolated", () => {
    const electricity = report.findings.find((f) => f.id === "interaction-matrix:isolated:electricity")!;
    expect(electricity.title).toBe('Mechanic "Electricity" has no declared interactions');
    expect(electricity.detail).toContain("reads wetness, which Water writes");
    expect(electricity.detail).toContain("uses conductive, which Metal Door has");
  });

  it("still calls a mechanic isolated when nothing links it", () => {
    const model = loadExample("elements");
    model.nodes.push({ id: "lone", kind: "mechanic", name: "Lone", reads: [], writes: [] });
    const lone = analyzeModel(model).findings.find((f) => f.id === "interaction-matrix:isolated:lone")!;
    expect(lone.title).toBe('Mechanic "Lone" is isolated (no interaction edges)');
  });

  it("reports coupling across subsystems", () => {
    expect(ids(report)).toContain("coupling:temperature");
  });

  it("does not flag a pair covered by a noInteraction record", () => {
    const ghost = findGhostEdges(loadExample("elements"));
    const asId = (a: string, b: string) => [a, b].sort().join(",");
    expect(ghost.some((g) => asId(g.a, g.b) === asId("ice", "metal_door"))).toBe(false);
  });
});

describe("analyzeModel - ring", () => {
  const report = analyzeModel(loadExample("ring"));

  it("flags a single reinforcing feedback loop", () => {
    expect(report.summary.byCheck["feedback-loops"]).toEqual({
      errors: 0,
      warnings: 1,
      infos: 0,
    });
    expect(ids(report)).toContain("feedback-loops:p1,p2,p3,p4,p5");
  });
});

describe("analyzeModel - hub-spoke", () => {
  const report = analyzeModel(loadExample("hub-spoke"));

  it("flags the market as a single point of dependency", () => {
    expect(ids(report)).toContain("bottlenecks:market");
  });
});

describe("analyzeModel - multiplier", () => {
  const report = analyzeModel(loadExample("multiplier"));

  it("does not call a multiplier with an unknown static bound unbounded (C02)", () => {
    const model = loadExample("multiplier");
    model.edges.find((edge) => edge.id === "a_to_b")!.multiplier = "min(pool_a,2)";
    model.edges.find((edge) => edge.id === "b_to_c")!.multiplier = "1";
    model.edges.find((edge) => edge.id === "c_to_d")!.multiplier = "1";
    const finding = analyzeModel(model, { checks: ["multipliers"] }).findings
      .find((finding) => finding.id === "multipliers:a_to_b,b_to_c,c_to_d")!;
    expect(finding.evidence).toBe("static");
    expect(finding.title).not.toMatch(/^Unbounded/);
    expect(finding.detail).toContain("does not establish a bound");
  });

  it("tags a finite constant product as deterministic evidence", () => {
    expect(report.findings).toContainEqual(expect.objectContaining({
      id: "multipliers:e_to_f,f_to_g", evidence: "deterministic",
    }));
  });
});

describe("analyzeModel - dag", () => {
  it("produces no findings for an acyclic model", () => {
    const report = analyzeModel(loadExample("dag"));
    expect(report.summary.errors + report.summary.warnings + report.summary.infos).toBe(0);
  });
});

it("marks findings from a finite trace as dynamic evidence", () => {
  const model = loadExample("starvation");
  const result = simulate(model, { seed: 42, steps: 50 });
  if (!result.ok) throw new Error(JSON.stringify(result.errors));
  const findings = simulationChecks(result.trace, model);
  expect(findings).toContainEqual(expect.objectContaining({ check: "sim-starvation", evidence: "dynamic" }));
});

describe("bounded reports", () => {
  it("completes feedback analysis of a branching DAG within a small work budget", () => {
    const model = loadExample("dag");
    model.nodes = Array.from({ length: 32 }, (_, i) => ({
      id: `p${i}`,
      name: `P${i}`,
      kind: "pool",
      start: 0,
    }));
    model.edges = model.nodes.flatMap(({ id: from }, i) =>
      model.nodes.slice(i + 1, i + 3).map(({ id: to }) => ({
        id: `${from}_${to}`,
        kind: "flow" as const,
        from,
        to,
        rate: "1",
      })),
    );
    const report = analyzeModel(model, { checks: ["feedback-loops"], maxWork: 5_000 });
    expect(report).toMatchObject({ truncated: false, incomplete: [], findings: [] });
  });

  it("reports when some structurally valid cycles were not enumerated", () => {
    const model = loadExample("dag");
    model.nodes = Array.from({ length: 6 }, (_, i) => ({ id: `p${i}`, name: `P${i}`, kind: "pool", start: 0 }));
    model.edges = model.nodes.flatMap((a) => model.nodes.filter((b) => b !== a).map((b) => ({
      id: `${a.id}_${b.id}`, kind: "flow" as const, from: a.id, to: b.id, rate: "1",
    })));
    const report = analyzeModel(model, { checks: ["feedback-loops"] });
    expect(report.findings).toHaveLength(50);
    expect(report.incomplete).toEqual(["feedback-loops"]);
  });

  it("marks omitted checks and artifacts under a small work limit", () => {
    const model = loadExample("elements");
    const report = analyzeModel(model, { maxWork: 1 });
    expect(report).toMatchObject({ truncated: true, findings: [], matrix: { ids: [], cells: [] }, ghostEdges: [] });
    expect(report.incomplete).toEqual(expect.arrayContaining(["matrix", "ghost-edges", "feedback-loops"]));
    expect(report.workUsed).toBeLessThanOrEqual(1);
  });

  it("bounds findings deterministically and only summarizes the returned findings", () => {
    const model = loadExample("elements");
    const report = analyzeModel(model, { maxFindings: 1 });
    expect(report.truncated).toBe(true);
    expect(report.findings).toHaveLength(1);
    const { errors, warnings, infos } = report.summary;
    expect(errors + warnings + infos).toBe(1);
    expect(report).toEqual(analyzeModel(model, { maxFindings: 1 }));
    expect(analyzeModel(model).truncated).toBe(false);
  });
});

describe("hashModel", () => {
  it("is stable for the same model and changes when the model changes", () => {
    const dag = loadExample("dag");
    expect(hashModel(dag)).toBe(hashModel(dag));
    expect(hashModel(dag)).not.toBe(hashModel(loadExample("ring")));
  });
});
