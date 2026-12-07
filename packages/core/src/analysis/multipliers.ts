import type { Edge, Model } from "../model/types.js";
import { parseFormula } from "../formula/parser.js";
import { isConstant, evaluate } from "../formula/evaluate.js";
import type { Check, Finding } from "./types.js";
import { analysisMeter, type AnalysisWork } from "./work.js";

const MAX_FORMULA_CHARS = 512;

interface MultiplierChain {
  edges: Edge[];
  formulas: string[];
}

/**
 * Find maximal chains of multiplier edges that feed one another: a directed
 * path of at least two consecutive edges, each carrying a `multiplier` formula.
 * The search starts from multiplier edges with no incoming multiplier edge and
 * follows outgoing multiplier edges, so it enumerates maximal chains without
 * looping on cycles.
 */
export function findMultiplierChains(
  model: Model, maxChains = 100, work: AnalysisWork = analysisMeter().scope(),
): MultiplierChain[] {
  if (!work.take(1 + model.edges.length)) return [];
  const multi = model.edges.filter((e) => e.multiplier !== undefined);
  if (multi.length < 2) return [];
  const outgoing = new Map<string, Edge[]>();
  const incoming = new Set<string>();
  for (const e of multi) {
    (outgoing.get(e.from) ?? outgoing.set(e.from, []).get(e.from)!).push(e);
    incoming.add(e.to);
  }
  const sources = multi.filter((e) => !incoming.has(e.from));
  const chains: MultiplierChain[] = [];
  const seen = new Set<string>();

  const dfs = (path: Edge[]): boolean => {
    const last = path[path.length - 1]!;
    const successors = outgoing.get(last.to) ?? [];
    if (!work.take(1 + path.length * (1 + successors.length))) return false;
    const next = successors.filter((edge) => !path.includes(edge));
    if (next.length === 0 && path.length >= 2) {
      const key = path.map((e) => e.id).join("\u0000");
      if (!seen.has(key)) {
        if (chains.length >= maxChains) { work.truncate(); return false; }
        seen.add(key);
        chains.push({ edges: path, formulas: path.map((e) => e.multiplier!) });
      }
    }
    if (next.length && path.length >= 512) { work.truncate(); return false; }
    return next.every((edge) => dfs([...path, edge]));
  };
  for (const source of sources) if (!dfs([source])) break;
  return chains;
}

/**
 * Evaluate a finite constant multiplier. A null result is not a bound.
 */
export function evaluateConstantMultiplier(formula: string): number | null {
  if (formula.length > MAX_FORMULA_CHARS) return null;
  const parsed = parseFormula(formula);
  if (!parsed.ok || !isConstant(parsed.ast)) return null;
  const value = evaluate(parsed.ast, { lookup: () => 0, rng: () => 0 });
  return Number.isFinite(value) ? value : null;
}

export const multipliersCheck: Check = {
  id: "multipliers",
  name: "Stacked multipliers",
  run(model, _index, work = analysisMeter().scope()) {
    const chains = findMultiplierChains(model, 100, work);
    const findings: Finding[] = [];
    for (const chain of chains) {
      if (chain.formulas.some((f) => f.length > MAX_FORMULA_CHARS)) { work.truncate(); continue; }
      if (!work.take(chain.formulas.reduce((units, f) => units + f.length + 1, 0))) break;
      const chainIds = chain.edges.map((e) => e.id);
      const id = `multipliers:${chainIds.join(",")}`;
      let product = 1;
      for (const formula of chain.formulas) {
        const value = evaluateConstantMultiplier(formula);
        if (value === null) { product = NaN; break; }
        product *= value;
      }
      if (Number.isFinite(product)) {
        if (product > 3) {
          findings.push({
            id,
            check: "multipliers",
            severity: "warning",
            evidence: "deterministic",
            title: `Multiplier chain ${chainIds.join(" -> ")} compounds to ${product.toFixed(3)}`,
            detail:
              `The product of the constant multipliers ${chain.formulas.join(" × ")} is ${product.toFixed(3)}, ` +
              `which amplifies flow beyond 3x.`,
            nodes: chain.edges.map((e) => e.from),
            edges: chainIds,
            data: { chain: chainIds, product },
          });
        }
      } else {
        findings.push({
          id,
          check: "multipliers",
          severity: "warning",
          evidence: "static",
          title: `Multiplier chain ${chainIds.join(" -> ")} has no finite constant product established`,
          detail: `The static check of ${chain.formulas.join(" × ")} does not establish a bound. ` +
            "State-dependent or random formulas may still be bounded; inspect their ranges or run representative scenarios.",
          nodes: chain.edges.map((e) => e.from),
          edges: chainIds,
          data: { chain: chainIds, product: undefined },
        });
      }
    }
    return findings;
  },
};
