import type { Edge, EdgeKind, Model, Node } from "../model/types.js";
import type { AnalysisIndex } from "./types.js";
import { analysisMeter, type AnalysisWork } from "./work.js";

/**
 * Build the analysis index: lookup maps plus node->subsystem and property maps
 * that every check can rely on.
 */
export function buildGraphIndex(model: Model): AnalysisIndex {
  const nodeById = new Map<string, Node>();
  for (const node of model.nodes) nodeById.set(node.id, node);
  const edgeById = new Map<string, Edge>();
  for (const edge of model.edges) edgeById.set(edge.id, edge);
  const nodeToSubsystem = new Map<string, string>();
  for (const node of model.nodes) {
    if (node.subsystem) nodeToSubsystem.set(node.id, node.subsystem);
  }
  const properties = new Map<string, import("../model/types.js").Property>();
  for (const property of model.properties) properties.set(property.id, property);
  return { model, nodeById, edgeById, nodeToSubsystem, properties };
}

/**
 * Directed adjacency restricted to the given edge kinds. Successor lists are
 * de-duplicated so node-sequence cycles are enumerated once.
 */
export function adjacencyFor(
  index: AnalysisIndex,
  kinds: EdgeKind[],
): Map<string, string[]> {
  const adj = new Map<string, Set<string>>();
  for (const edge of index.model.edges) {
    if (!kinds.includes(edge.kind)) continue;
    if (!adj.has(edge.from)) adj.set(edge.from, new Set());
    if (!adj.has(edge.to)) adj.set(edge.to, new Set());
    adj.get(edge.from)!.add(edge.to);
  }
  return new Map([...adj].map(([id, successors]) => [id, [...successors]]));
}

/**
 * Enumerate simple directed cycles. Each cycle is returned once, rotated so its
 * lexicographically smallest node comes first, capped at `maxCount` cycles to
 * keep explosion-prone graphs tractable.
 */
export function simpleCycles(
  adj: Map<string, string[]>, maxCount = 50, work: AnalysisWork = analysisMeter().scope(),
): string[][] {
  const cycles: string[][] = [];
  const componentOf = new Map<string, string[]>();
  for (const component of cyclicComponents(adj, work)) {
    for (const node of component) componentOf.set(node, component);
  }
  // Keep the global start order and each original successor order, even when
  // the cycle cap cuts through components with interleaved node ids.
  for (const start of [...componentOf.keys()].sort()) {
    const component = componentOf.get(start)!;
    if (!work.take()) break;
    const path = [start];
    const visited = new Set(path);
    const cursors = [0];
    while (path.length > 0) {
      const level = path.length - 1;
      const next = adj.get(path[level]!)?.[cursors[level]!];
      if (next === undefined) {
        visited.delete(path.pop()!);
        cursors.pop();
        continue;
      }
      if (!work.take()) return cycles;
      cursors[level] = cursors[level]! + 1;
      if (next < start || componentOf.get(next) !== component) continue;
      if (next === start) {
        if (cycles.length >= maxCount) { work.truncate(); return cycles; }
        if (!work.take(path.length)) return cycles;
        cycles.push(path.slice());
      } else if (!visited.has(next)) {
        path.push(next);
        visited.add(next);
        cursors.push(0);
      }
    }
  }
  return cycles;
}

/** Tarjan's non-trivial strongly connected components (size > 1). */
export function stronglyConnectedComponents(adj: Map<string, string[]>): string[][] {
  return cyclicComponents(adj).filter((component) => component.length > 1);
}

/** Iterative Tarjan scan, including singleton components with a self-loop. */
function cyclicComponents(adj: Map<string, string[]>, work?: AnalysisWork): string[][] {
  if (work && !work.take(adj.size)) return [];
  const indices = new Map<string, number>();
  const low = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const frames: { node: string; cursor: number; selfLoop: boolean }[] = [];
  const result: string[][] = [];

  const enter = (node: string): void => {
    const index = indices.size;
    indices.set(node, index);
    low.set(node, index);
    stack.push(node);
    onStack.add(node);
    frames.push({ node, cursor: 0, selfLoop: false });
  };

  for (const root of adj.keys()) {
    if (indices.has(root)) continue;
    enter(root);
    while (frames.length > 0) {
      const frame = frames.at(-1)!;
      const { node } = frame;
      const next = adj.get(node)?.[frame.cursor];
      if (next !== undefined) {
        // A refused charge marks the check incomplete. Never search a
        // partially computed partition.
        if (work && !work.take()) return [];
        frame.cursor++;
        if (next === node) frame.selfLoop = true;
        if (!adj.has(next)) continue;
        if (!indices.has(next)) enter(next);
        else if (onStack.has(next)) low.set(node, Math.min(low.get(node)!, indices.get(next)!));
        continue;
      }

      frames.pop();
      const parent = frames.at(-1);
      if (parent) low.set(parent.node, Math.min(low.get(parent.node)!, low.get(node)!));
      if (low.get(node) !== indices.get(node)) continue;
      const component: string[] = [];
      let member: string;
      do {
        member = stack.pop()!;
        onStack.delete(member);
        component.push(member);
      } while (member !== node);
      if (component.length > 1 || frame.selfLoop) result.push(component);
    }
  }
  return result;
}

/**
 * The (unique) subsystem a node belongs to, or the empty string when it has none.
 */
export function subsystemOf(index: AnalysisIndex, nodeId: string): string {
  return index.nodeToSubsystem.get(nodeId) ?? "";
}
