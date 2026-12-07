import type { Model } from "../model/types.js";
import type { AnalysisWork } from "./work.js";

export type Severity = "info" | "warning" | "error";
export type FindingEvidence = "deterministic" | "static" | "dynamic";

export interface Finding {
  /**
   * Stable id derived from the check id plus the involved node/edge ids. The
   * same model must always produce the same id so the UI can track dismissed
   * findings across re-analyses.
   */
  id: string;
  check: string;
  severity: Severity;
  /** Computed fact, structural inference, or observation from specific runs. */
  evidence?: FindingEvidence;
  title: string;
  detail: string;
  nodes: string[];
  edges: string[];
  data?: Record<string, unknown>;
}

export interface AnalysisIndex {
  model: Model;
  nodeById: Map<string, import("../model/types.js").Node>;
  edgeById: Map<string, import("../model/types.js").Edge>;
  nodeToSubsystem: Map<string, string>;
  properties: Map<string, import("../model/types.js").Property>;
}

export interface Check {
  id: string;
  name: string;
  run(model: Model, index: AnalysisIndex, work?: AnalysisWork): Finding[];
}
