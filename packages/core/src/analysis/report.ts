import type { Model } from "../model/types.js";
import { buildGraphIndex } from "./graph.js";
import { feedbackLoopsCheck } from "./feedback-loops.js";
import { infiniteLoopsCheck } from "./infinite-loops.js";
import { ghostEdgesCheck, ghostFindings, propertyUses } from "./ghost-edges.js";
import { interactionMatrixCheck } from "./interaction-matrix.js";
import { bottlenecksCheck } from "./bottlenecks.js";
import { couplingCheck } from "./coupling.js";
import { multipliersCheck } from "./multipliers.js";
import { activationPullsCheck } from "./activation-pulls.js";
import { undeclaredPropertiesCheck } from "./undeclared-properties.js";
import { buildInteractionMatrix, type InteractionMatrix } from "./interaction-matrix.js";
import { findGhostEdges, type GhostEdge } from "./ghost-edges.js";
import type { Check, Finding, Severity } from "./types.js";
import { analysisMeter, MAX_ANALYSIS_WORK } from "./work.js";

const MAX_ANALYSIS_SOURCE_CHARS = 512_000;
const MAX_FINDINGS = 500;
const REPORT_PAYLOAD_CHARS = 256_000;

/**
 * Every registered check, in a stable order. This is the single list that
 * analyzeModel runs (unless a subset is requested) and that the web UI and MCP
 * server expose for toggling.
 */
export const CHECKS: Check[] = [
  feedbackLoopsCheck,
  infiniteLoopsCheck,
  ghostEdgesCheck,
  interactionMatrixCheck,
  bottlenecksCheck,
  couplingCheck,
  multipliersCheck,
  activationPullsCheck,
  undeclaredPropertiesCheck,
];

const SEVERITY_RANK: Record<Severity, number> = { error: 0, warning: 1, info: 2 };

const SEVERITY_COUNT_KEY: Record<Severity, "errors" | "warnings" | "infos"> = {
  error: "errors",
  warning: "warnings",
  info: "infos",
};

export interface ReportSummaryByCheck {
  errors: number;
  warnings: number;
  infos: number;
}

export interface ReportSummary {
  errors: number;
  warnings: number;
  infos: number;
  byCheck: Record<string, ReportSummaryByCheck>;
}

/**
 * The report contract shared by the MCP tool and the web UI.
 *
 * - `modelName`: the analyzed model's name.
 * - `generatedFrom`: a hash of the serialized model, so reports can be diffed
 *   and invalidated when the model changes.
 * - `summary`: severity counts overall and per check.
 * - `findings`: all findings, sorted by severity (error first) then check then
 *   id, so output is deterministic for a given model.
 * - `matrix`: the interaction matrix over mechanic/entity nodes.
 * - `ghostEdges`: the related-but-unconnected mechanic/entity pairs.
 */
export interface Report {
  modelName: string;
  generatedFrom: string;
  summary: ReportSummary;
  findings: Finding[];
  matrix: InteractionMatrix;
  ghostEdges: GhostEdge[];
  /** An incomplete report is not evidence that omitted problems are absent. */
  truncated?: boolean;
  incomplete?: string[];
  workUsed?: number;
}

export interface AnalysisOptions {
  checks?: string[];
  maxWork?: number;
  maxFindings?: number;
}

function limit(requested: number | undefined, ceiling: number, label: string): number {
  if (requested === undefined) return ceiling;
  if (!Number.isSafeInteger(requested) || requested < 0) throw new RangeError(`${label} must be a nonnegative safe integer`);
  return Math.min(ceiling, requested);
}

/** Run selected checks in a deterministic order with one shared work ceiling. */
export function analyzeModel(model: Model, options: AnalysisOptions = {}): Report {
  const requested = options.checks && new Set(options.checks);
  const checks = requested ? CHECKS.filter((check) => requested.has(check.id)) : CHECKS;
  const meter = analysisMeter(limit(options.maxWork, MAX_ANALYSIS_WORK, "maxWork"));
  const maxFindings = limit(options.maxFindings, MAX_FINDINGS, "maxFindings");
  const source = JSON.stringify(model);
  const incomplete = new Set<string>();
  const scope = (stage: string) => meter.scope(() => incomplete.add(stage));
  const n = model.nodes.length;
  const e = model.edges.length;
  const p = model.properties.length;
  const index = source.length <= MAX_ANALYSIS_SOURCE_CHARS && scope("index").take(1 + n + e + p)
    ? buildGraphIndex(model) : null;
  const findings: Finding[] = [];
  let ghosts: GhostEdge[] | undefined;
  let matrix: InteractionMatrix = { ids: [], cells: [] };
  if (index) {
    let refs = 0;
    let mechanics = 0;
    for (const node of model.nodes) {
      refs += propertyUses(node);
      if (node.kind === "mechanic") mechanics++;
    }
    // Admission estimates for non-enumerative checks. Enumerators charge
    // while visiting paths/pairs, including candidates that yield no result.
    const estimated: Record<string, number> = {
      bottlenecks: n > 2_048 ? Infinity : 3 * n * (n + e) + 1,
      coupling: 1 + p * (1 + n + refs) + n * (1 + e),
      "interaction-matrix": 1 + e + n + mechanics * (n + 2 * refs) + refs * refs,
      "activation-pulls": 1 + e,
      "undeclared-properties": 1 + n + refs,
    };
    for (const check of checks) {
      const work = scope(check.id);
      if (check === ghostEdgesCheck) {
        ghosts = findGhostEdges(model, work);
        for (const finding of ghostFindings(ghosts, index)) findings.push(finding);
      } else if (work.take(estimated[check.id] ?? 1)) {
        for (const finding of check.run(model, index, work)) findings.push(finding);
      }
    }
    ghosts ??= findGhostEdges(model, scope("ghost-edges"));
    if (scope("matrix").take(1 + n + e + model.noInteraction.length)) matrix = buildInteractionMatrix(model);
  } else {
    for (const check of checks) incomplete.add(check.id);
    incomplete.add("ghost-edges");
    incomplete.add("matrix");
  }

  findings.sort(
    (a, b) =>
      SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] ||
      (a.check < b.check ? -1 : a.check > b.check ? 1 : 0) ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );

  let charsLeft = REPORT_PAYLOAD_CHARS;
  function fits(value: unknown, stage: string): boolean {
    // Allow for separators between compact JSON entries. The summary is small
    // (at most one bucket per registered check) and is counted separately.
    const chars = JSON.stringify(value).length + 1;
    if (chars > charsLeft) { incomplete.add(stage); return false; }
    charsLeft -= chars;
    return true;
  }
  if (model.name.length > 512) incomplete.add("model-name");
  if (!fits(matrix, "matrix")) matrix = { ids: [], cells: [] };
  const visibleGhosts: GhostEdge[] = [];
  for (const ghost of ghosts ?? []) {
    if (!fits(ghost, "ghost-edges")) break;
    visibleGhosts.push(ghost);
  }
  const visible: Finding[] = [];
  const summary: ReportSummary = { errors: 0, warnings: 0, infos: 0, byCheck: {} };
  for (const finding of findings) {
    if (visible.length >= maxFindings) { incomplete.add("findings"); break; }
    const row: Finding = { evidence: "static", ...finding };
    if (!fits(row, "findings")) break;
    visible.push(row);
    const key = SEVERITY_COUNT_KEY[finding.severity];
    summary[key]++;
    const byCheck = (summary.byCheck[finding.check] ??= { errors: 0, warnings: 0, infos: 0 });
    byCheck[key]++;
  }

  return {
    modelName: model.name.length <= 512 ? model.name : `${model.name.slice(0, 511)}…`,
    generatedFrom: hashString(source),
    summary,
    findings: visible,
    matrix,
    ghostEdges: visibleGhosts,
    truncated: incomplete.size > 0,
    incomplete: [...incomplete].sort(),
    workUsed: meter.used,
  };
}

/**
 * A dependency-free FNV-1a 32-bit hash over the canonical serialized model, used
 * as a stable change token. Deterministic and portable across Node and the
 * browser.
 */
export function hashModel(model: Model): string {
  return hashString(JSON.stringify(model));
}

function hashString(canonical: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < canonical.length; i++) {
    hash ^= canonical.charCodeAt(i);
    hash = (hash * 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}
