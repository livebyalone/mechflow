import { describe, expect, it } from "vitest";
import { createRun, monteCarlo, simulate } from "../../src/index.js";
import type { Edge, Model, Node } from "../../src/model/types.js";
import { listExamples, loadExample } from "../helpers.js";

function model(nodes: Node[], edges: Edge[], extra: Partial<Model> = {}): Model {
  return {
    version: 1,
    name: "Sim",
    properties: [],
    subsystems: [],
    nodes,
    edges,
    noInteraction: [],
    invariants: [],
    ...extra,
  };
}

const saver = model(
  [
    { id: "s", kind: "source", name: "s", rate: 4 },
    { id: "bank", kind: "pool", name: "bank", start: 0 },
  ],
  [{ id: "pay", kind: "flow", from: "s", to: "bank" }],
);

describe("simulate", () => {
  it("runs every example for 50 steps with seed 1", () => {
    for (const file of listExamples()) {
      const result = simulate(loadExample(file.replace(/\.yaml$/, "")), { seed: 1, steps: 50 });
      expect(result, file).toMatchObject({ ok: true });
      if (!result.ok) continue;
      expect(result.trace.end?.reason, file).not.toBe("error");
    }
  });

  it("gives a stable trace for the economy example", () => {
    const result = simulate(loadExample("economy"), { seed: 1, steps: 20 });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.trace).toMatchSnapshot();
  });

  it("stops after the requested steps", () => {
    const result = simulate(saver, { seed: 1, steps: 3 });
    if (!result.ok) throw new Error("run");
    expect(result.trace.steps.map((s) => s.amounts.bank)).toEqual([4, 8, 12]);
    expect(result.trace.initial).toEqual({ amounts: { bank: 0 }, registers: {} });
    expect(result.trace.end).toEqual({ reason: "steps", step: 3 });
  });

  it("rejects duplicate edge ids before simulating; distinct branches move 1 and 2 (B18)", () => {
    const branches = model(
      [
        { id: "s", kind: "source", name: "s", rate: 1 },
        { id: "a", kind: "pool", name: "a", start: 0 },
        { id: "b", kind: "pool", name: "b", start: 0 },
      ],
      [
        { id: "to-a", kind: "flow", from: "s", to: "a", rate: "1" },
        { id: "to-b", kind: "flow", from: "s", to: "b", rate: "2" },
      ],
    );
    const options = { seed: 42, steps: 1 };
    const legal = simulate(branches, options);
    if (!legal.ok) throw new Error("expected the distinct branches to run");
    expect(legal.trace.steps[0]!.amounts).toEqual({ a: 1, b: 2 });
    const [first, second] = branches.edges;
    expect(simulate({ ...branches, edges: [first!, { ...second!, id: first!.id }] }, options)).toEqual({
      ok: false,
      errors: [{ path: "edges.1.id", message: 'duplicate edge id "to-a"' }],
    });
  });

  it("stops at the first step an end condition holds and names it", () => {
    const m = {
      ...saver,
      endConditions: [{ id: "rich", description: "Saved enough", expr: "bank >= 10" }],
    };
    const result = simulate(m, { seed: 1, steps: 100 });
    if (!result.ok) throw new Error("run");
    expect(result.trace.steps).toHaveLength(3);
    expect(result.trace.end).toEqual({ reason: "endCondition", step: 3, conditions: ["rich"] });
  });

  it("collects invariant violations with their steps", () => {
    const m = {
      ...saver,
      invariants: [{ id: "small", description: "Bank stays small", expr: "bank < 9" }],
    };
    const result = simulate(m, { seed: 1, steps: 4 });
    if (!result.ok) throw new Error("run");
    expect(result.trace.invariantViolations).toEqual([
      { invariant: "small", step: 3 },
      { invariant: "small", step: 4 },
    ]);
  });

  it.each([{ name: "createRun", run: createRun }, { name: "simulate", run: simulate }])("$name returns the step-0 register failure at its formula (B19a)", ({ run }) => {
    const m = model([
      { id: "p", kind: "pool", name: "Pool", start: 0 },
      { id: "broken", kind: "register", name: "Broken", formula: "dice(1,0)" },
    ], []);
    expect(run(m, { seed: 42, steps: 1 })).toEqual({
      ok: false,
      errors: [{ path: "nodes.1.formula", message: 'register "broken": dice requires at least 1 side, got 0' }],
    });
  });

  it("preserves the seeded register values from initialization through the first steps", () => {
    const m = model([
      { id: "stocks", kind: "pool", name: "Stocks", start: 3 },
      { id: "draw", kind: "register", name: "Draw", formula: "dice(1,6) + stocks / 2" },
    ], []);
    const result = simulate(m, { seed: 42, steps: 3 });
    if (!result.ok) throw new Error("expected the valid register to run");
    // Golden values captured from the unchanged bd7f6d3 build.
    expect([result.trace.initial.registers.draw, ...result.trace.steps.map((s) => s.registers.draw)])
      .toEqual([7.5, 4.5, 3.5, 3.5]);
  });

  it("ends with the reason when a formula fails mid-run", () => {
    const m = model(
      [
        { id: "s", kind: "source", name: "s", rate: 1 },
        { id: "bank", kind: "pool", name: "bank", start: 0 },
      ],
      [{ id: "pay", kind: "flow", from: "s", to: "bank", rate: "dice(1, 2 - bank)" }],
    );
    const result = simulate(m, { seed: 1, steps: 10 });
    if (!result.ok) throw new Error("run");
    expect(result.trace.end).toMatchObject({
      reason: "error",
      step: result.trace.steps.length + 1,
    });
  });

  it("commits the largest safe stock and rejects the first step beyond it (B13c)", () => {
    const max = Number.MAX_SAFE_INTEGER;
    const m = model(
      [
        { id: "s", kind: "source", name: "S", rate: 1 },
        { id: "bank", kind: "pool", name: "Bank", start: max - 1 },
      ],
      [{ id: "pay", kind: "flow", from: "s", to: "bank" }],
    );
    const result = createRun(m, { seed: 42, steps: 3 });
    if (!result.ok) throw new Error("safe initial stock should be runnable");
    expect(result.run.step()).toMatchObject({ amounts: { bank: max }, arrived: { pay: 1 } });
    const last = result.run.state;
    expect(result.run.step()).toBeNull();
    expect(result.run.state).toBe(last);
    expect(result.run.trace.steps).toHaveLength(1);
    expect(result.run.trace.end).toMatchObject({
      reason: "error", step: 2, path: "simulation.amounts.bank",
      message: expect.stringContaining("safe integer"),
    });

    // The same initial stock plus two incoming units fails immediately.
    expect(simulate(m, { seed: 42, steps: 1, overrides: { "nodes.s.rate": 2 } })).toMatchObject({
      ok: true, trace: { steps: [], end: { reason: "error", step: 1 } },
    });
    expect(monteCarlo(m, { seed: 1, runs: 2, steps: 3, keepTraces: true })).toEqual({
      ok: false,
      errors: [{
        path: "simulation.amounts.bank",
        message: expect.stringContaining("safe integer"),
        failure: { runIndex: 0, seed: 1580013426, step: 2, stepsRun: 1 },
      }],
    });
  });

  it("rejects the arrival step, not the preceding safe delayed shipment", () => {
    const stock = Number.MAX_SAFE_INTEGER - 1;
    const m = model(
      [
        { id: "s", kind: "source", name: "S", rate: 2 },
        { id: "bank", kind: "pool", name: "Bank", start: stock },
      ],
      [{ id: "pay", kind: "flow", from: "s", to: "bank", delay: 1 }],
    );
    expect(simulate(m, { seed: 42, steps: 2 })).toMatchObject({
      ok: true,
      trace: {
        steps: [{ step: 1, amounts: { bank: stock }, inTransit: 2 }],
        end: { reason: "error", step: 2, path: "simulation.amounts.bank" },
      },
    });

    const capped = { ...m, nodes: m.nodes.map((n) => n.kind === "pool" ? { ...n, capacity: stock + 1 } : n) };
    expect(simulate(capped, { seed: 42, steps: 2 })).toMatchObject({
      ok: true, trace: {
        steps: [expect.any(Object), { amounts: { bank: stock + 1 }, capacityLoss: { bank: 1 } }],
        end: { reason: "steps", step: 2 },
      },
    });
  });

  it("rejects same-step deliveries whose sum would overflow a pool", () => {
    const m = model(
      [
        { id: "s1", kind: "source", name: "S1", rate: 2 ** 52 },
        { id: "s2", kind: "source", name: "S2", rate: 2 ** 52 },
        { id: "bank", kind: "pool", name: "Bank", start: 0 },
      ],
      [
        { id: "pay1", kind: "flow", from: "s1", to: "bank" },
        { id: "pay2", kind: "flow", from: "s2", to: "bank" },
      ],
    );
    expect(simulate(m, { seed: 42, steps: 1 })).toMatchObject({
      ok: true, trace: { steps: [], end: { reason: "error", step: 1, path: "simulation.deliveries.bank" } },
    });
  });

  it("rejects an unsafe total of individually safe delayed shipments", () => {
    const m = model(
      [
        { id: "s", kind: "source", name: "S", rate: 2 ** 52 },
        { id: "a", kind: "pool", name: "A", start: 0 },
        { id: "b", kind: "pool", name: "B", start: 0 },
      ],
      [
        { id: "pay-a", kind: "flow", from: "s", to: "a", delay: 1 },
        { id: "pay-b", kind: "flow", from: "s", to: "b", delay: 2 },
      ],
    );
    expect(simulate(m, { seed: 42, steps: 1 })).toMatchObject({
      ok: true, trace: { steps: [], end: { reason: "error", step: 1, path: "simulation.inTransit" } },
    });
  });

  it.each(["start", "capacity"])("rejects invalid pool %s overrides (B13b)", (field) => {
    const key = `nodes.bank.${field}`;
    for (const value of [-1, 0.5, Infinity, NaN, 2 ** 53]) {
      expect(createRun(saver, { seed: 1, overrides: { [key]: value } })).toMatchObject({
        ok: false,
        errors: [{ path: `options.overrides.${key}` }],
      });
    }
  });

  it("validates the final pair of overrides and leaves the model unchanged", () => {
    const input = model([{ id: "p", kind: "pool", name: "P", start: 2, capacity: 3 }], []);
    const before = structuredClone(input);
    const options = { seed: 1, steps: 1 };
    for (const [field, value] of [["capacity", 1], ["start", 4]] as const) {
      const key = `nodes.p.${field}`;
      expect(createRun(input, { ...options, overrides: { [key]: value } })).toMatchObject({
        ok: false,
        errors: [{ path: `options.overrides.${key}`, message: expect.stringContaining("capacity") }],
      });
    }
    const result = simulate(input, { ...options, overrides: { "nodes.p.capacity": 0, "nodes.p.start": 0 } });
    if (!result.ok) throw new Error("expected the effective pair (0, 0) to be valid");
    expect(result.trace.initial.amounts).toEqual({ p: 0 });
    expect(input).toEqual(before);
  });

  it("keeps fractional source rate overrides and their carry", () => {
    const result = simulate(saver, { seed: 1, steps: 4, overrides: { "nodes.s.rate": 0.5 } });
    if (!result.ok) throw new Error("expected a fractional rate to run");
    expect(result.trace.steps.map((step) => step.amounts.bank)).toEqual([0, 1, 1, 2]);
  });

  it("allows the requested step limit without padding a run that ends early", () => {
    const model: Model = {
      ...saver, endConditions: [{ id: "done", description: "Done", expr: "1" }],
    };
    expect(simulate(model, { seed: 0, steps: 100_000 })).toMatchObject({
      ok: true,
      trace: { end: { reason: "endCondition", step: 1 }, steps: [{ step: 1 }] },
    });
    expect(simulate(model, { seed: 0, steps: 100_001 })).toMatchObject({
      ok: false, errors: [{ path: "options.steps" }],
    });
  });

  it("returns option and model errors as data", () => {
    expect(simulate(saver, { seed: 1.5 } as never)).toEqual({
      ok: false,
      errors: [
        { path: "options.steps", message: "steps is required" },
        { path: "options.seed", message: "seed must be a whole number" },
      ],
    });
    expect(simulate(saver, { seed: 1, steps: 0 })).toMatchObject({
      ok: false,
      errors: [{ path: "options.steps" }],
    });
    const broken = simulate({ ...saver, nodes: [] }, { seed: 1, steps: 1 });
    expect(broken.ok).toBe(false);
    expect(simulate(saver, { seed: 1, steps: 1, interactive: { bank: "always" } })).toMatchObject({
      ok: false,
      errors: [{ path: "options.interactive.bank" }],
    });
  });

  it("is the same run whether simulated or stepped", () => {
    const created = createRun(loadExample("economy"), { seed: 9, steps: 15 });
    if (!created.ok) throw new Error("run");
    while (created.run.step() !== null);
    expect(created.run.trace).toEqual(
      (simulate(loadExample("economy"), { seed: 9, steps: 15 }) as { trace: unknown }).trace,
    );
  });
});

describe("createRun", () => {
  const button = model(
    [
      { id: "press", kind: "source", name: "press", rate: 1, activation: "interactive" },
      { id: "hits", kind: "pool", name: "hits", start: 0, activation: "passive" },
    ],
    [{ id: "push", kind: "flow", from: "press", to: "hits" }],
  );

  it("fires a node by hand in the next step only, and records it", () => {
    const created = createRun(button, { seed: 1 });
    if (!created.ok) throw new Error("run");
    const { run } = created;
    run.step();
    expect(run.fire("press")).toBeNull();
    expect(run.step()!.firedByHand).toEqual(["press"]);
    run.step();
    expect(run.trace.steps.map((s) => s.amounts.hits)).toEqual([0, 1, 1]);
    expect(run.state.step).toBe(3);
    expect(run.trace.end).toBeUndefined();
  });

  it("refuses to fire a node that is not interactive", () => {
    const created = createRun(button, { seed: 1 });
    if (!created.ok) throw new Error("run");
    expect(created.run.fire("hits")).toEqual({
      path: "fire",
      message: 'cannot fire "hits": it is not an interactive node',
    });
  });

  it("returns null once the run has ended", () => {
    const created = createRun(button, { seed: 1, steps: 1 });
    if (!created.ok) throw new Error("run");
    expect(created.run.step()).not.toBeNull();
    expect(created.run.step()).toBeNull();
    expect(created.run.trace.steps).toHaveLength(1);
  });
});
