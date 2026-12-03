// Purpose: inspect the original and a separately edited migration candidate, without writes.
// Usage: node Tools/preview-model.mjs --models <dir> <original-id> <candidate-id>
// 2026-12-03; requires Node 22+ and built Core/Files. See docs/model-compatibility.md.
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { parseModelYaml } from "../packages/core/dist/index.js";
import { resolveModelPath } from "../packages/files/dist/index.js";

const maxBytes = 8 * 1024 * 1024;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

async function inspect(root, id) {
  const entry = resolveModelPath(root, id);
  if (entry?.kind !== "file")
    throw new Error("Both inputs must be existing model IDs in the selected root.");

  // Unlike normal model reads, do not recover or rename an aside entry.
  // The inclusive stream end reads at most one byte beyond the limit.
  const chunks = [];
  try {
    for await (const chunk of createReadStream(entry.absolute, { end: maxBytes }))
      chunks.push(chunk);
  } catch {
    throw new Error(`${entry.path}: model could not be read`);
  }
  const bytes = Buffer.concat(chunks);
  if (bytes.byteLength > maxBytes)
    throw new Error(`${entry.path}: exceeds the 8 MiB preview limit`);
  let yaml;
  try {
    yaml = utf8.decode(bytes);
  } catch {
    throw new Error(`${entry.path}: expected valid UTF-8`);
  }
  const parsed = parseModelYaml(yaml);
  return {
    bytes,
    receipt: {
      path: entry.path,
      bytes: bytes.byteLength,
      inputDigest: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
      schemaValid: parsed.ok,
      errors: parsed.ok ? [] : parsed.errors,
    },
  };
}

const args = process.argv.slice(2);
const [flag, root, originalId, candidateId] = args;
if (args.length !== 4 || flag !== "--models" || !root) {
  console.error("Usage: node Tools/preview-model.mjs --models <dir> <original-id> <candidate-id>");
  process.exitCode = 2;
} else {
  try {
    const original = await inspect(root, originalId);
    const candidate = await inspect(root, candidateId);
    console.log(
      JSON.stringify(
        {
          supportedSchemaVersion: 1,
          original: original.receipt,
          candidate: candidate.receipt,
          byteIdentical: original.bytes.equals(candidate.bytes),
        },
        null,
        2,
      ),
    );
    process.exitCode = candidate.receipt.schemaValid ? 0 : 1;
  } catch (error) {
    console.error(`Preview failed: ${error.message}`);
    process.exitCode = 2;
  }
}
