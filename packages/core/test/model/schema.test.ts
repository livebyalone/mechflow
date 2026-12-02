import { describe, expect, it } from "vitest";
import { parseModelYaml } from "../../src/model/io.js";
import { validateModel } from "../../src/model/schema.js";
import type { Model } from "../../src/model/types.js";

function base(): Model {
  return {
    version: 1,
    name: "M",
    properties: [],
    subsystems: [],
    nodes: [{ id: "p", kind: "pool", name: "P", start: 0 }],
    edges: [],
    noInteraction: [],
    invariants: [],
  };
}

function model(overrides: Record<string, unknown>): unknown {
  return { ...base(), ...overrides };
}

describe("validateModel", () => {
  it("accepts a minimal valid model", () => {
    const r = validateModel(base());
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.model.name).toBe("M");
  });

  it("preserves defaults and the numeric contract outside inventory fields", () => {
    const nodes = [{ ...base().nodes[0]!, position: { x: Infinity, y: 0 } }];
    const edges = [{ id: "e", kind: "flow", from: "p", to: "p", delay: 2 ** 53 }];
    const r = validateModel(model({ noInteraction: undefined, invariants: undefined, ignored: true, nodes, edges }));
    expect(r).toEqual({ ok: true, model: { ...base(), nodes, edges } });
  });

  it.each([-1, 0.5, NaN, Infinity, 2 ** 53])("rejects invalid inventory values (%s)", (value) => {
    for (const field of ["start", "capacity"]) {
      const node = { ...base().nodes[0]!, [field]: value };
      expect(validateModel(model({ nodes: [node] }))).toMatchObject({
        ok: false,
        errors: [{ path: `nodes.0.${field}` }],
      });
    }
  });

  it("rejects starting above capacity but accepts equal limits, including 0 and MAX_SAFE_INTEGER", () => {
    const pool = base().nodes[0]!;
    expect(validateModel(model({ nodes: [{ ...pool, start: 3, capacity: 2 }] }))).toMatchObject({
      ok: false,
      errors: [{ path: "nodes.0.start", message: expect.stringContaining("capacity") }],
    });
    for (const bound of [0, Number.MAX_SAFE_INTEGER]) {
      expect(validateModel(model({ nodes: [{ ...pool, start: bound, capacity: bound }] })).ok).toBe(true);
    }
  });

  it("rejects YAML .inf as an inventory value (B13b)", () => {
    const yaml = `version: 1
name: Stock
properties: []
subsystems: []
nodes: [{ id: p, kind: pool, name: P, start: .inf }]
edges: []`;
    expect(parseModelYaml(yaml)).toMatchObject({ ok: false, errors: [{ path: "nodes.0.start" }] });
  });

  it.each(["inputs", "outputs"])("checks converter %s amounts in the same inventory domain", (side) => {
    const converter = { id: "c", kind: "converter", name: "C", inputs: [], outputs: [] };
    for (const amount of [-1, 0.5, Infinity, 2 ** 53]) {
      const node = { ...converter, [side]: [{ resource: "p", amount }] };
      expect(validateModel(model({ nodes: [...base().nodes, node] }))).toMatchObject({
        ok: false,
        errors: [{ path: `nodes.1.${side}.0.amount` }],
      });
    }
  });

  it("reports a missing required field with its path", () => {
    expect(validateModel(model({ name: undefined }))).toEqual({
      ok: false,
      errors: [{ path: "name", message: "Required" }],
    });
  });

  it("rejects a missing version literal", () => {
    const r = validateModel(model({ version: 2 as unknown }));
    expect(r.ok).toBe(false);
  });

  it("rejects a duplicate node id", () => {
    const r = validateModel(
      model({
        nodes: [
          { id: "p", kind: "pool", name: "P", start: 0 },
          { id: "p", kind: "pool", name: "P2", start: 0 },
        ],
      }),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.some((e) => /duplicate/i.test(e.message))).toBe(true);
  });

  it.each([
    ["edges", { id: "p", kind: "flow", from: "p", to: "p" }],
    ["properties", { id: "p", kind: "number" }],
    ["subsystems", { id: "p", name: "P", tier: "core" }],
    ["invariants", { id: "p", description: "P" }],
  ])("locates each duplicate in %s at its own index", (list, item) => {
    const r = validateModel(model({ [list]: [item, { ...item, id: "other" }, item, item] }));
    expect(r).toMatchObject({
      ok: false,
      errors: [2, 3].map((i) => ({ path: `${list}.${i}.id`, message: expect.stringMatching(/duplicate.*"p"/) })),
    });
  });

  it("allows the same id in separate namespaces", () => {
    expect(validateModel(model({
      edges: [{ id: "p", kind: "flow", from: "p", to: "p" }],
      properties: [{ id: "p", kind: "number" }],
      subsystems: [{ id: "p", name: "P", tier: "core" }],
      invariants: [{ id: "p", description: "P" }],
    })).ok).toBe(true);
  });

  it("rejects an edge pointing at an unknown node", () => {
    const r = validateModel(
      model({
        edges: [{ id: "e", kind: "flow", from: "p", to: "ghost" }],
      }),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.some((e) => /unknown node/i.test(e.message))).toBe(true);
  });

  it("rejects an invalid node kind", () => {
    const r = validateModel(
      model({
        nodes: [{ id: "p", kind: "notakind", name: "P", start: 0 }],
      }),
    );
    expect(r.ok).toBe(false);
  });

  it("rejects a noInteraction referencing a non-mechanic / non-entity node", () => {
    const r = validateModel(
      model({
        noInteraction: [{ a: "p", b: "p", reason: "x" }],
      }),
    );
    expect(r.ok).toBe(false);
  });
});
