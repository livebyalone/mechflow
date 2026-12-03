// Purpose: check the built MCP CLI over real stdio with a public fixture.
// Usage: node Tools/ci-mcp-smoke.mjs (after pnpm -r build).
// 2026-12-03; requires Node 22+ and the workspace's locked MCP SDK.
// Related: .github/workflows/ci.yml and fixtures/examples/starvation.yaml.
import assert from "node:assert/strict";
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
  console.log(JSON.stringify({ platform: process.platform, tools: tools.length, traceSha256 }));
} finally {
  try {
    await client.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
