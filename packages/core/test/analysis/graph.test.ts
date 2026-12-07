import { describe, expect, it } from "vitest";
import {
  buildGraphIndex,
  adjacencyFor,
  simpleCycles,
  stronglyConnectedComponents,
  subsystemOf,
} from "../../src/analysis/graph.js";
import { analysisMeter } from "../../src/analysis/work.js";
import { loadExample } from "../helpers.js";

describe("buildGraphIndex", () => {
  const index = buildGraphIndex(loadExample("elements"));

  it("indexes every node, edge, subsystem, and property", () => {
    // The elements example has 6 nodes (all subsystemed), 1 interaction edge,
    // and 4 properties.
    expect(index.nodeById.size).toBe(6);
    expect(index.edgeById.size).toBe(1);
    expect(index.nodeToSubsystem.size).toBe(6);
    expect(index.properties.size).toBe(4);
  });

  it("looks up a node by id", () => {
    expect(index.nodeById.get("fire")?.name).toBe("Fire");
    expect(index.nodeById.get("missing")).toBeUndefined();
  });

  it("maps a node to its subsystem", () => {
    expect(subsystemOf(index, "fire")).toBe("combustion");
  });
});

describe("adjacencyFor", () => {
  const index = buildGraphIndex(loadExample("elements"));

  it("restricts successors to the requested edge kinds", () => {
    // The elements example has a single interaction edge (fire -> wood) and no
    // flow/state edges, so filtering by kind changes the successor sets.
    const interactions = adjacencyFor(index, ["interaction"]);
    const flows = adjacencyFor(index, ["flow"]);
    expect(interactions.get("fire")).toEqual(["wood"]);
    expect(flows.get("fire") ?? []).toEqual([]);
  });
});

describe("simpleCycles", () => {
  it("finds the single ring in the ring example", () => {
    const adj = adjacencyFor(buildGraphIndex(loadExample("ring")), [
      "flow",
      "state",
      "interaction",
    ]);
    const cycles = simpleCycles(adj);
    expect(cycles.length).toBe(1);
    // Canonical rotation starts at the lexicographically smallest node id.
    expect(cycles[0]?.[0]).toBe("p1");
    expect(cycles[0]?.length).toBe(5);
  });

  it("finds no cycles in a DAG", () => {
    const adj = adjacencyFor(buildGraphIndex(loadExample("dag")), [
      "flow",
      "state",
      "interaction",
    ]);
    expect(simpleCycles(adj)).toEqual([]);
  });

  it.each([5, 7])("preserves cycle order and self-loops at a cap of %i", (cap) => {
    const adj = new Map([
      ["z", ["a", "q"]],
      ["b", ["y", "z"]],
      ["y", ["b"]],
      ["m", ["m", "b"]],
      ["a", ["z", "missing", "q"]],
      ["q", ["a", "z"]],
      ["source", ["m"]],
    ]);
    const expected = [
      ["a", "z"],
      ["a", "z", "q"],
      ["a", "q"],
      ["a", "q", "z"],
      ["b", "y"],
      ["m"],
      ["q", "z"],
    ];
    let truncated = false;
    const work = analysisMeter().scope(() => {
      truncated = true;
    });
    expect(simpleCycles(adj, cap, work)).toEqual(expected.slice(0, cap));
    expect(truncated).toBe(cap < expected.length);
  });

  it("marks the search incomplete if work runs out before it can inspect a cycle", () => {
    const adj = new Map([
      ["a", ["b"]],
      ["b", ["a"]],
    ]);
    const limit = 3;
    const meter = analysisMeter(limit);
    let truncated = false;
    const work = meter.scope(() => {
      truncated = true;
    });
    expect(simpleCycles(adj, 50, work)).toEqual([]);
    expect(truncated).toBe(true);
    expect(meter.used).toBeLessThanOrEqual(limit);
  });

  it("finds the terminal self-loop of a graph deeper than the call stack", () => {
    const last = 11_999;
    const adj = new Map(
      Array.from({ length: last + 1 }, (_, i) => [`n${i}`, [`n${Math.min(i + 1, last)}`]]),
    );
    expect(simpleCycles(adj)).toEqual([[`n${last}`]]);
  });
});

describe("stronglyConnectedComponents", () => {
  it("returns the ring as a single non-trivial SCC", () => {
    const adj = adjacencyFor(buildGraphIndex(loadExample("ring")), [
      "flow",
      "state",
      "interaction",
    ]);
    const sccs = stronglyConnectedComponents(adj);
    expect(sccs.length).toBe(1);
    expect(sccs[0]?.length).toBe(5);
  });

  it("still excludes singleton components even if they have a self-loop", () => {
    const adj = new Map([
      ["a", ["b"]],
      ["b", ["a", "solo"]],
      ["solo", ["solo"]],
    ]);
    expect(stronglyConnectedComponents(adj)).toEqual([["b", "a"]]);
  });
});
