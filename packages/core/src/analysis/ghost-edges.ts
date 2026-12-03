import type { MechanicNode, Model, Node } from "../model/types.js";
import type { AnalysisIndex, Check, Finding } from "./types.js";
import { analysisMeter, type AnalysisWork } from "./work.js";

export interface GhostReason {
  kind: "sharedWrite" | "sharedRead" | "readWrite" | "sharedTarget";
  property?: string;
  target?: string;
}

export interface GhostEdge {
  a: string;
  b: string;
  reasons: GhostReason[];
  score: number;
}

const WEIGHT: Record<GhostReason["kind"], number> = {
  readWrite: 3,
  sharedWrite: 2,
  sharedTarget: 2,
  sharedRead: 1,
};

function isMechanicOrEntity(node: Node): boolean {
  return node.kind === "mechanic" || node.kind === "entity";
}

/**
 * Find mechanic/entity pairs that are related by the model (shared properties or
 * a shared neighbour) but have no interaction edge and no intentional-none
 * record. Output is sorted by score (descending) then ids, and stable.
 */
export function findGhostEdges(model: Model, work: AnalysisWork = analysisMeter().scope()): GhostEdge[] {
  if (!work.take(1 + model.nodes.length + model.edges.length * 2 + model.noInteraction.length)) return [];
  const agents = model.nodes.filter(isMechanicOrEntity);
  const interactionPairs = new Set<string>();
  for (const edge of model.edges) {
    if (edge.kind !== "interaction") continue;
    interactionPairs.add([edge.from, edge.to].sort().join("\u0000"));
  }
  const ignoredPairs = new Set<string>();
  for (const ni of model.noInteraction) {
    ignoredPairs.add([ni.a, ni.b].sort().join("\u0000"));
  }

  // neighbours reachable through any edge, for the "shared third node" rule
  const neighbours = new Map<string, Set<string>>();
  const addLink = (a: string, b: string): void => {
    if (a === b) return;
    if (!neighbours.has(a)) neighbours.set(a, new Set());
    if (!neighbours.has(b)) neighbours.set(b, new Set());
    neighbours.get(a)!.add(b);
    neighbours.get(b)!.add(a);
  };
  for (const edge of model.edges) {
    addLink(edge.from, edge.to);
  }

  const result: GhostEdge[] = [];
  pairs: for (let i = 0; i < agents.length; i++) {
    for (let j = i + 1; j < agents.length; j++) {
      if (!work.take()) break pairs;
      const a = agents[i]!;
      const b = agents[j]!;
      const key = [a.id, b.id].sort().join("\u0000");
      if (interactionPairs.has(key) || ignoredPairs.has(key)) continue;

      const nb = neighbours.get(a.id);
      if (!work.take(4 * (propertyUses(a) + propertyUses(b)) + (nb?.size ?? 0))) break pairs;
      const reasons = collectReasons(a, b);
      let sharesThirdNode = false;
      for (const shared of nb ?? []) {
        if (shared !== b.id && neighbours.get(b.id)?.has(shared)) {
          sharesThirdNode = true;
          break;
        }
      }
      if (reasons.length === 0 && !sharesThirdNode) continue;

      if (result.length === 500) { work.truncate(); break pairs; }
      const score = reasons.reduce((sum, r) => sum + WEIGHT[r.kind], 0) + (sharesThirdNode ? 1 : 0);
      result.push({ a: a.id, b: b.id, reasons, score });
    }
  }
  result.sort((x, y) => y.score - x.score || (x.a < y.a ? -1 : x.a > y.a ? 1 : x.b < y.b ? -1 : x.b > y.b ? 1 : 0));
  return result;
}

export function propertyUses(node: Node): number {
  if (node.kind === "mechanic") return node.reads.length + node.writes.length;
  return node.kind === "entity" ? node.has.length : 0;
}

function collectReasons(a: Node, b: Node): GhostReason[] {
  const reasons: GhostReason[] = [];
  const keys = new Set<string>();
  const add = (r: GhostReason): void => {
    const key = `${r.kind}:${r.property ?? r.target}`;
    if (keys.has(key)) return;
    keys.add(key);
    reasons.push(r);
  };

  const aMech = a.kind === "mechanic" ? a : undefined;
  const bMech = b.kind === "mechanic" ? b : undefined;
  const aEntity = a.kind === "entity" ? a : undefined;
  const bEntity = b.kind === "entity" ? b : undefined;

  if (aMech && bMech) {
    const writesA = new Set(aMech.writes);
    const writesB = new Set(bMech.writes);
    const readsA = new Set(aMech.reads);
    const readsB = new Set(bMech.reads);
    for (const p of writesA) if (writesB.has(p)) add({ kind: "sharedWrite", property: p });
    for (const p of readsA) if (readsB.has(p)) add({ kind: "sharedRead", property: p });
    for (const p of writesA) if (readsB.has(p)) add({ kind: "readWrite", property: p });
    for (const p of writesB) if (readsA.has(p)) add({ kind: "readWrite", property: p });
  }

  // mechanic acting on (reading or writing) a property the entity has
  for (const [mech, ent] of [[aMech, bEntity], [bMech, aEntity]] as [MechanicNode | undefined, EntityLike?][]) {
    if (!mech || !ent) continue;
    const uses = new Set([...mech.writes, ...mech.reads]);
    for (const p of ent.has) {
      if (uses.has(p)) add({ kind: "sharedTarget", target: p });
    }
  }
  return reasons;
}

interface EntityLike {
  has: string[];
}

export const ghostEdgesCheck: Check = {
  id: "ghost-edges",
  name: "Ghost edges (related but unconnected)",
  run(model, index, work) {
    return ghostFindings(findGhostEdges(model, work), index);
  },
};

export function ghostFindings(ghosts: GhostEdge[], index: AnalysisIndex): Finding[] {
  return ghosts.map((g) => {
    const a = index.nodeById.get(g.a)?.name ?? g.a;
    const b = index.nodeById.get(g.b)?.name ?? g.b;
    const reasonSummary = summarizeReasons(g.reasons);
    return {
      id: `ghost-edges:${[g.a, g.b].sort().join(",")}`,
      check: "ghost-edges",
      severity: "warning",
      title: `${a} and ${b} do not interact but ${reasonSummary}`,
      detail: `${a} and ${b} appear related (${reasonSummary}) but have no interaction edge.`,
      nodes: [g.a, g.b],
      edges: [],
      data: { reasons: g.reasons, score: g.score },
    };
  });
}

function summarizeReasons(reasons: GhostReason[]): string {
  if (reasons.length === 0) return "share a neighbour";
  const parts = reasons.map((r) => {
    switch (r.kind) {
      case "sharedWrite":
        return `both write ${r.property}`;
      case "sharedRead":
        return `both read ${r.property}`;
      case "readWrite":
        return `${r.property} is written by one and read by the other`;
      case "sharedTarget":
        return `acts on ${r.target}`;
    }
  });
  return parts.join(", ");
}
