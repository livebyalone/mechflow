import { z } from "zod";
import { parseModelYaml, serializeModelYaml, validateModel, type Model, type Edge } from "@mechflow/core";
import { hashYaml, listModelPaths } from "@mechflow/files";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { BoundedStdioTransport } from "./stdio.js";
import { ToolRegistry } from "./tool-registry.js";
import { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  modelFileError,
  ModelWriteError,
  readModelFile,
  resolveWithin,
  updateModelFile,
  writeModelFile,
} from "./paths.js";
import {
  applyPatchToFile,
  applyOperations,
  ModelParseError,
  ModelValidationError,
  PatchError,
  PatchOperation,
  PatchOperationSchema,
} from "./patch.js";
import { argumentObject } from "./argument-schema.js";
import { registerAnalysisTools } from "./tools/analysis.js";
import { EXPERIMENT_VERSION, inspectExperimentInput } from "./experiment.js";
import { registerSimulateTool } from "./tools/simulate.js";
import { registerSearchTools } from "./tools/search.js";

/**
 * Brief model-format guide embedded in tool descriptions so an agent can write a
 * valid model without external docs. Mirrors the core schema: version/name/
 * properties/subsystems/nodes/edges, with optional noInteraction/invariants.
 */
const MODEL_FORMAT_DOC = [
  "A mechflow model is a YAML map: `version: 1`, `name`, optional `description`,",
  "`properties: [{id, kind}]` (kind: number|flag|tag), `subsystems: [{id, name, tier}]`",
  "  (tier: core|support|flavor), `nodes: [...]`, `edges: [...]`.",
  "Node kinds: pool{start}, source{rate}, drain{rate},",
  "  converter{inputs:[{resource,amount}],outputs:[...]}, gate{mode},",
  "  register{formula}, mechanic{reads:[],writes:[]}, entity{has:[]}.",
  "Edge: {id, kind: flow|state|interaction, from, to, label?, polarity? (+|-), strength?}.",
  "Optional: `noInteraction: [{a,b,reason}]`, `invariants: [{id,description}]`.",
].join("\n");

// Validate absence in the write handler to return a stable VERSION_REQUIRED diagnostic.
const patchVersionSchema = z.string().optional().describe("Required: the content hash from read_model for the version you reviewed.");

function textResult(text: string, isError = false): CallToolResult {
  return { content: [{ type: "text", text }], isError };
}

function jsonResult(value: unknown, isError = false): CallToolResult {
  return textResult(JSON.stringify(value, null, 2), isError);
}

/** Build the MCP server with the model file policy shared with HTTP. */
export function createMcpServer(
  modelsRoot: string,
  name = "mechflow-mcp",
  version = "0.1.0",
): McpServer {
  const server = new McpServer({ name, version }, { capabilities: { tools: {} } });
  const tools = new ToolRegistry(server);

  tools.registerTool(
    "list_models",
    {
      title: "List models",
      description:
        "List allowed .yaml and .yml model files as a JSON array of root-relative paths with / separators.",
      inputSchema: z.object({}),
    },
    async () => {
      try {
        return jsonResult(listModelPaths(modelsRoot).models);
      } catch (err) {
        return textResult(modelFileError(err), true);
      }
    },
  );

  tools.registerTool(
    "read_model",
    {
      title: "Read model",
      description:
        "Read the original YAML, its content hash and the validation result, even if invalid. `path` is relative to the models root. `formatVersion: 1` instead returns a read-only validation receipt without the YAML or parsed model.",
      inputSchema: argumentObject({ path: z.string().min(1), formatVersion: z.literal(EXPERIMENT_VERSION).optional() }),
    },
    async ({ path: rel, formatVersion }) => {
      try {
        if (formatVersion === EXPERIMENT_VERSION) {
          const receipt = await inspectExperimentInput(modelsRoot, rel);
          return jsonResult(receipt, receipt.resultKind !== "completed");
        }
        const abs = resolveWithin(modelsRoot, rel);
        const yaml = readModelFile(abs);
        const hash = hashYaml(yaml);
        const result = parseModelYaml(yaml);
        if (!result.ok) {
          return jsonResult({ path: rel, valid: false, yaml, hash, errors: result.errors }, true);
        }
        return jsonResult({ path: rel, valid: true, yaml, hash, model: result.model });
      } catch (err) {
        return textResult(modelFileError(err), true);
      }
    },
  );

  tools.registerTool(
    "write_model",
    {
      title: "Write model",
      description:
        `Create a new model file from YAML, or replace an existing one only with its current expectedHash from read_model. ` +
        `Omitting expectedHash never replaces an existing file. Invalid models are refused. ` +
        `Returns the written content hash. path is relative to the models root.\n\n${MODEL_FORMAT_DOC}`,
      inputSchema: argumentObject({
        path: z.string().min(1), yaml: z.string().min(1),
        expectedHash: z.string().optional().describe("Omit only when creating; use the hash from read_model when replacing."),
      }),
    },
    async ({ path: rel, yaml, expectedHash }) => {
      try {
        const abs = resolveWithin(modelsRoot, rel);
        const result = parseModelYaml(yaml);
        if (!result.ok) {
          return jsonResult({ path: rel, valid: false, written: false, errors: result.errors }, true);
        }
        const hash = writeModelFile(abs, yaml, expectedHash);
        return jsonResult({ path: rel, valid: true, written: true, hash });
      } catch (err) {
        return handleWriteError(err, rel);
      }
    },
  );

  tools.registerTool(
    "patch_model",
    {
      title: "Patch model",
      description:
        "Apply structural operations to the model version identified by required expectedHash from read_model. " +
        "Validate and write it back once. On conflict, re-read and review; operations are not replayed. " +
        `path is relative to the models root. Operations:\n` +
        `- add_node {node} | update_node {id, node} | remove_node {id}\n` +
        `- add_edge {edge} | update_edge {id, edge} | remove_edge {id}\n` +
        `- add_property {property} | add_subsystem {subsystem} | add_no_interaction {a, b, reason}\n\n` +
        `Removing a node also removes its edges. The whole model is re-validated before writing; ` +
        `invalid results are refused. The returned ` +
        "`serialized` field is the new YAML; `hash` is its content hash.\n\n" + MODEL_FORMAT_DOC,
      inputSchema: argumentObject({
        path: z.string().min(1),
        operations: z.array(PatchOperationSchema),
        expectedHash: patchVersionSchema,
      }),
    },
    async ({ path: rel, operations, expectedHash }) => {
      try {
        const written = applyPatchToFile(modelsRoot, rel, operations as unknown as PatchOperation[], expectedHash);
        return jsonResult({ ...written, valid: true, written: true });
      } catch (err) {
        return handleWriteError(err, rel);
      }
    },
  );

  tools.registerTool(
    "mark_no_interaction",
    {
      title: "Mark no interaction",
      description:
        "Record that two nodes deliberately do not interact, silencing the corresponding ghost-edge finding from " +
        "list_ghost_edges. Requires expectedHash from read_model. Recording the same pair again adds no duplicate. " +
        "`path` is relative to the models root.",
      inputSchema: argumentObject({
        path: z.string().min(1),
        a: z.string().min(1),
        b: z.string().min(1),
        reason: z.string().min(1),
        expectedHash: patchVersionSchema,
      }),
    },
    async ({ path: rel, a, b, reason, expectedHash }) => {
      try {
        const written = applyPatchToFile(modelsRoot, rel, [
          { op: "add_no_interaction", a, b, reason },
        ] as unknown as PatchOperation[], expectedHash);
        return jsonResult({ ...written, written: true });
      } catch (err) {
        return handleWriteError(err, rel);
      }
    },
  );

  tools.registerTool(
    "add_interaction",
    {
      title: "Add interaction",
      description:
        "Add and validate an interaction edge on the version identified by required expectedHash from read_model. An edge id is generated " +
        "from the endpoints (`<from>_to_<to>`, bumped if taken). `path` is relative to the models root.",
      inputSchema: argumentObject({
        path: z.string().min(1),
        from: z.string().min(1),
        to: z.string().min(1),
        label: z.string().min(1).optional(),
        polarity: z.enum(["+", "-"]).optional(),
        strength: z.enum(["modifier", "gate"]).optional(),
        expectedHash: patchVersionSchema,
      }),
    },
    async ({ path: rel, from, to, label, polarity, strength, expectedHash }) => {
      try {
        const abs = resolveWithin(modelsRoot, rel);
        let edge: Edge | undefined;
        const { hash } = updateModelFile(abs, expectedHash, (text) => {
          const parsed = parseModelYaml(text);
          if (!parsed.ok) throw new ModelParseError(rel, parsed.errors);
          edge = buildInteractionEdge(from, to, parsed.model.edges, label, polarity, strength);
          const next = applyOperations(parsed.model, [{ op: "add_edge", edge }] as unknown as PatchOperation[]);
          const result = validateModel(next);
          if (!result.ok) throw new ModelValidationError(rel, result.errors);
          return serializeModelYaml(result.model);
        });
        return jsonResult({ path: rel, written: true, edge, hash });
      } catch (err) {
        return handleWriteError(err, rel);
      }
    },
  );

  registerAnalysisTools(tools, modelsRoot);
  registerSimulateTool(tools, modelsRoot);
  registerSearchTools(tools, modelsRoot);
  tools.installDispatch();

  return server;
}

/** Shape write errors into client-visible results without physical paths. */
function handleWriteError(err: unknown, rel: string): CallToolResult {
  if (err instanceof ModelWriteError) {
    return jsonResult({ path: rel, written: false, code: err.code, message: err.message, hash: err.hash }, true);
  }
  if (err instanceof ModelParseError) {
    return jsonResult(
      { path: rel, valid: false, written: false, errors: err.errors, message: "Source model is invalid; refusing to patch." },
      true,
    );
  }
  if (err instanceof PatchError) {
    return jsonResult(
      { path: rel, valid: false, written: false, errors: [{ path: "", message: err.message }], message: err.message },
      true,
    );
  }
  if (err instanceof ModelValidationError) {
    return jsonResult(
      { path: rel, valid: false, written: false, errors: err.errors, message: "Patched model failed validation; not written." },
      true,
    );
  }
  return textResult(modelFileError(err), true);
}

/** Generate a unique interaction edge id from the endpoints, bumping on collision. */
function buildInteractionId(from: string, to: string, existing: readonly string[]): string {
  const ids = new Set(existing);
  const base = `${from}_to_${to}`;
  let id = base;
  let n = 2;
  while (ids.has(id)) id = `${base}_${n++}`;
  return id;
}

/** Build an interaction edge with a generated id, omitting optional fields. */
function buildInteractionEdge(
  from: string,
  to: string,
  existing: readonly Edge[],
  label?: string,
  polarity?: "+" | "-",
  strength?: "modifier" | "gate",
): Edge {
  const edge: Edge = { id: buildInteractionId(from, to, existing.map((e) => e.id)), kind: "interaction", from, to };
  if (label !== undefined) edge.label = label;
  if (polarity !== undefined) edge.polarity = polarity;
  if (strength !== undefined) edge.strength = strength;
  return edge;
}

/** Create the server and connect it to a stdio transport (for the CLI). */
export async function startStdioServer(modelsRoot: string): Promise<void> {
  const server = createMcpServer(modelsRoot);
  const transport = new BoundedStdioTransport();
  await server.connect(transport);
}

// Kept for callers that import the parsed model type without importing core directly.
export type { Model };
