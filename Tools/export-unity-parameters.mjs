// Purpose: export two reviewed Boundary settings to the T27 offline DTO.
// Usage: node Tools/export-unity-parameters.mjs --recruits-per-round 4 --training-rounds-per-tick 4 < receipt.json
// 2026-12-04; Node 22+ and built workspace; see docs/unity-parameters.md.
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { inspectExperimentInput } from "../packages/mcp/dist/experiment.js";

const root = fileURLToPath(new URL("../fixtures/examples/", import.meta.url));
const modelId = "boundary.yaml";
// T22 JSON result ceiling plus room for the final newline (LF or CRLF).
const maxReceiptBytes = 2 * 1024 * 1024 + 2;

class ExportError extends Error {
  constructor(code, path, message) {
    super(message);
    this.code = code;
    this.path = path;
  }
}

async function readReceipt() {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > maxReceiptBytes)
      throw new ExportError("INPUT_LIMIT", "$", "T22 receipt is too large");
    chunks.push(chunk);
  }
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks));
  } catch {
    throw new ExportError("INVALID_UTF8", "$", "T22 receipt must use UTF-8");
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new ExportError("INVALID_JSON", "$", "expected one T22 JSON envelope");
  }
}

async function reviewedSource(receipt) {
  const { manifest, result } = receipt ?? {};
  if (manifest?.formatVersion !== 1) {
    throw new ExportError(
      "UNSUPPORTED_VERSION",
      "manifest.formatVersion",
      "expected a T22 v1 receipt",
    );
  }
  if (manifest.semanticsVersion !== 1) {
    throw new ExportError(
      "INVALID_FIELD",
      "manifest.semanticsVersion",
      "expected simulation semantics v1",
    );
  }
  const completeSingle =
    result?.mode === "single" &&
    ["steps", "endCondition"].includes(manifest.endReason) &&
    result.trace?.end?.reason === manifest.endReason;
  const completeBatch =
    result?.mode === "monteCarlo" &&
    manifest.endReason === "batchComplete" &&
    Array.isArray(result.batch?.runs) &&
    result.batch.runs.length > 0;
  if (
    manifest.resultKind !== "completed" ||
    manifest.resultRef !== "#/result" ||
    !(completeSingle || completeBatch)
  ) {
    throw new ExportError(
      "SOURCE_NOT_COMPLETED",
      "manifest.resultKind",
      "T22 run must carry a completed result",
    );
  }
  if (manifest.path !== modelId) {
    throw new ExportError(
      "INVALID_FIELD",
      "manifest.path",
      "receipt must identify the Boundary fixture",
    );
  }
  const { engineCommit, inputDigest, semanticsVersion } = manifest;
  if (typeof engineCommit !== "string" || !/^[a-f0-9]{40}$/.test(engineCommit)) {
    throw new ExportError(
      "INVALID_FIELD",
      "manifest.engineCommit",
      "receipt must record a full lowercase engine SHA",
    );
  }
  const checked = await inspectExperimentInput(root, modelId);
  if (
    checked.schemaValid !== true ||
    checked.inputDigest !== inputDigest ||
    checked.inputBytes !== manifest.inputBytes
  ) {
    throw new ExportError(
      "SOURCE_MISMATCH",
      "manifest.inputDigest",
      "receipt does not match the checkout's valid fixture bytes",
    );
  }
  return { modelId, semanticsVersion, engineCommit, inputDigest };
}

function count(value, name) {
  if (!/^[1-5]$/.test(value)) {
    throw new ExportError(
      "INVALID_FIELD",
      `parameters.${name}`,
      "expected a whole number from 1 to 5",
    );
  }
  return Number(value);
}

function readArgs() {
  try {
    const { values, tokens } = parseArgs({
      tokens: true,
      options: {
        "recruits-per-round": { type: "string" },
        "training-rounds-per-tick": { type: "string" },
      },
    });
    if (
      tokens.length === 2 &&
      values["recruits-per-round"] !== undefined &&
      values["training-rounds-per-tick"] !== undefined
    )
      return values;
  } catch {
    // Don't echo unrecognized flags or input paths.
  }
  return null;
}

const args = readArgs();
if (!args) {
  console.error(
    "Usage: node Tools/export-unity-parameters.mjs --recruits-per-round N --training-rounds-per-tick N < receipt.json",
  );
  process.exitCode = 2;
} else {
  try {
    const parameters = {
      recruitsPerRound: count(args["recruits-per-round"], "recruitsPerRound"),
      trainingRoundsPerTick: count(args["training-rounds-per-tick"], "trainingRoundsPerTick"),
    };
    const source = await reviewedSource(await readReceipt());
    console.log(
      JSON.stringify({
        formatVersion: 1,
        profile: "mechflow.boundary-training",
        timeUnit: "tick",
        source,
        parameters,
      }),
    );
  } catch (error) {
    console.error(
      JSON.stringify(
        error instanceof ExportError
          ? { code: error.code, path: error.path, message: error.message }
          : {
              code: "INPUT_UNAVAILABLE",
              path: "$",
              message: "could not read the receipt or fixture",
            },
      ),
    );
    process.exitCode = 1;
  }
}
