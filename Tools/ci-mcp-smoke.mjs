// Purpose: check the built MCP CLI over real stdio with a public fixture.
// Usage: node Tools/ci-mcp-smoke.mjs (after pnpm -r build).
// 2026-12-03; requires Node 22+ and the workspace's locked MCP SDK.
// Related: .github/workflows/ci.yml and fixtures/examples/starvation.yaml.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("../", import.meta.url));
const require = createRequire(join(repo, "packages/mcp/package.json"));
const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
const { StdioClientTransport } = require("@modelcontextprotocol/sdk/client/stdio.js");
const client = new Client({ name: "mechflow-ci-smoke", version: "0.1.0" });
const deadline = { timeout: 10_000 };
const root = await mkdtemp(join(tmpdir(), "mechflow-ci-mcp-"));
const id = "经济/库存.yaml";

async function call(name, args = {}) {
  const result = await client.callTool({ name, arguments: args }, undefined, deadline);
  assert.ok(!result.isError, `${name} returned a tool error`);
  assert.equal(result.content[0]?.type, "text");
  return JSON.parse(result.content[0].text);
}

try {
  const fixture = await readFile(join(repo, "fixtures/examples/starvation.yaml"), "utf8");
  const yaml = "# 合成模型\r\n" + fixture.replace(/\r?\n/g, "\r\n");
  await mkdir(join(root, "经济"));
  await writeFile(join(root, id), yaml, { flag: "wx" });

  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [join(repo, "packages/mcp/dist/bin.js"), "--models", root],
      stderr: "inherit",
    }),
    deadline,
  );
  const { tools } = await client.listTools(undefined, deadline);
  assert.equal(tools.length, 16);
  assert.deepEqual(await call("list_models"), [id]);
  const read = await call("read_model", { path: id });
  assert.equal(read.valid, true);
  assert.equal(read.yaml, yaml);

  const options = { path: id, seed: 42, steps: 12 };
  const trace = await call("simulate", options);
  assert.deepEqual(await call("simulate", options), trace);
  assert.equal(trace.stepsRun, 12);
  assert.deepEqual([trace.pools.stockpile[0], trace.pools.stockpile.at(-1)], [30, 2]);
  assert.equal(trace.path, id);
  // The earlier acceptance golden includes the tool's path field. Match its
  // label without giving up the Unicode path assertion above.
  const goldenPayload = { ...trace, path: "via-mcp.yaml" };
  const traceSha256 = createHash("sha256").update(JSON.stringify(goldenPayload)).digest("hex");
  assert.equal(traceSha256, "8970b23c8ff5c82a4fb5283068d3ac5ea5b2c6938fe08f3cdc8627eced471002");
  const inputDigest = `sha256:${createHash("sha256").update(yaml).digest("hex")}`;
  const validation = await call("read_model", { path: id, formatVersion: 1 });
  assert.equal(validation.formatVersion, 1);
  assert.equal(validation.schemaValid, true);
  assert.equal(validation.inputDigest, inputDigest);
  assert.equal(validation.baseHash, read.hash);
  assert.equal(validation.yaml, undefined);
  const receipt = await call("simulate", { ...options, formatVersion: 1 });
  assert.equal(receipt.manifest.formatVersion, 1);
  assert.equal(receipt.manifest.inputDigest, inputDigest);
  assert.equal(receipt.manifest.resultKind, "completed");
  assert.deepEqual([receipt.result.trace.initial.amounts.stockpile, receipt.result.trace.steps.at(-1).amounts.stockpile], [30, 2]);
  const cli = execFileSync(process.execPath, [join(repo, "Tools/run-experiment.mjs"), "--models", root,
    "--path", id, "--seed=42", "--steps", "12"], { timeout: 10_000, encoding: "utf8" });
  // A local launcher may pass different provenance metadata to the two processes.
  const fromCli = JSON.parse(cli);
  assert.deepEqual({ ...fromCli, manifest: { ...fromCli.manifest, engineCommit: receipt.manifest.engineCommit } }, receipt);

  const invalidId = "invalid.yaml";
  const invalidYaml = "version: 2\nname: Future\n";
  await writeFile(join(root, invalidId), invalidYaml, { flag: "wx" });
  for (const [name, args] of [["read_model", {}], ["simulate", options]]) {
    const invalid = await client.callTool({ name, arguments: { ...args, path: invalidId, formatVersion: 1 } }, undefined, deadline);
    assert.equal(invalid.isError, true);
    const body = JSON.parse(invalid.content[0].text);
    assert.equal((body.manifest ?? body).endReason, "schema");
    if (name === "read_model") assert.equal(body.schemaValid, false);
    else assert.equal(body.result, null);
  }
  assert.equal(await readFile(join(root, invalidId), "utf8"), invalidYaml);
  const denied = await client.callTool({ name: "read_model",
    arguments: { path: "../unavailable.yaml", formatVersion: 1 } }, undefined, deadline);
  assert.equal(denied.isError, true);
  assert.equal(JSON.parse(denied.content[0].text).path, null);
  assert.ok(!denied.content[0].text.includes("unavailable.yaml"));
  await assert.rejects(() => client.callTool({ name: "simulate",
    arguments: { ...options, formatVersion: 1, detail: "summary" } }, undefined, deadline), { code: -32602 });
  await assert.rejects(() => client.callTool({ name: "read_model",
    arguments: { path: id, formatVersion: 2 } }, undefined, deadline), { code: -32602 });
  assert.equal(await readFile(join(root, id), "utf8"), yaml);
  console.log(JSON.stringify({ platform: process.platform, tools: tools.length, traceSha256, receiptVersion: 1 }));
} finally {
  try {
    await client.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
