import type { Model } from "../model/types.js";
import { simpleCycles } from "./graph.js";
import type { Check, Finding } from "./types.js";
import { analysisMeter } from "./work.js";

interface ConversionEdge {
  ratio: number;
  converterId: string;
}

/**
 * Build the resource-conversion graph: pools are nodes, and a converter with a
 * single input and a single output becomes a directed edge from its input pool
 * to its output pool carrying the conversion ratio (output amount / input
 * amount). Converters without exactly one input and one output are skipped, as
 * their per-resource ratio is ambiguous.
 */
function buildConversionGraph(model: Model): Map<string, Map<string, ConversionEdge>> {
  const adj = new Map<string, Map<string, ConversionEdge>>();
  for (const conv of model.nodes) {
    if (conv.kind !== "converter" || conv.inputs.length !== 1 || conv.outputs.length !== 1) continue;
    const input = conv.inputs[0]!;
    const output = conv.outputs[0]!;
    if (input.amount === 0) continue;
    if (!adj.has(input.resource)) adj.set(input.resource, new Map());
    if (!adj.has(output.resource)) adj.set(output.resource, new Map());
    const outgoing = adj.get(input.resource)!;
    const ratio = output.amount / input.amount;
    // One representative per directed hop; keep the largest nominal ratio.
    if (ratio > (outgoing.get(output.resource)?.ratio ?? -1)) {
      outgoing.set(output.resource, { ratio, converterId: conv.id });
    }
  }
  return adj;
}

export const infiniteLoopsCheck: Check = {
  id: "infinite-loops",
  name: "Potential resource amplification",
  run(model, index, work = analysisMeter().scope()) {
    if (!work.take(1 + model.nodes.length)) return [];
    const adj = buildConversionGraph(model);
    const cycles = simpleCycles(new Map([...adj].map(([id, hops]) => [id, [...hops.keys()]])), 50, work);
    const findings: Finding[] = [];
    for (const cycle of cycles) {
      let gain = 1;
      const converters = new Set<string>();
      const hopRatios: number[] = [];
      for (let i = 0; i < cycle.length; i++) {
        const from = cycle[i]!;
        const to = cycle[(i + 1) % cycle.length]!;
        const edge = adj.get(from)!.get(to)!;
        gain *= edge.ratio;
        hopRatios.push(edge.ratio);
        converters.add(edge.converterId);
      }
      if (!Number.isFinite(gain)) { work.truncate(); continue; }
      const caps: string[] = [];
      for (const nodeId of cycle) {
        const pool = index.nodeById.get(nodeId);
        if (pool && pool.kind === "pool" && pool.capacity !== undefined) {
          caps.push(`pool:${nodeId}:capacity:${pool.capacity}`);
        }
      }
      for (const converterId of converters) {
        const conv = index.nodeById.get(converterId);
        if (conv && conv.kind === "converter" && conv.maxActivationsPerStep !== undefined) {
          caps.push(`converter:${converterId}:maxActivationsPerStep:${conv.maxActivationsPerStep}`);
        }
      }
      const nodes = cycle.slice().sort();
      const id = `infinite-loops:${nodes.join(",")}`;
      findings.push({
        id,
        check: "infinite-loops",
        severity: gain > 1 ? "warning" : "info",
        evidence: "static",
        title: `Resource conversion loop ${cycle.join(" -> ")} (nominal gain ${round(gain)})` +
          (gain > 1 ? " — potential amplification" : gain === 1 ? " — nominally neutral" : " — nominally decaying"),
        detail: `The product of the conversion ratios is ${round(gain)} (${hopRatios.map(round).join(" × ")}). ` +
          "Actual growth depends on activation (a passive converter needs a trigger), supply, and capacity. " +
          "This topology does not prove that the loop will run or that stocks are unbounded." +
          (caps.length ? ` Explicit constraints: ${caps.join("; ")}.` : ""),
        nodes: nodes.slice(),
        edges: [],
        data: { gain: round(gain), resources: nodes.slice(), converters: Array.from(converters).sort(), caps },
      });
    }
    return findings;
  },
};

function round(x: number): number {
  return Math.abs(x) < 1e12 ? Math.round(x * 1000) / 1000 : Number(x.toPrecision(6));
}
