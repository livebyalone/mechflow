import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { simulate, parseModelYaml } from "@mechflow/core";
import { readFileSync } from "node:fs";
import { createMcpServer } from "../src/server.js";

const ECONOMY = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../fixtures/examples/economy.yaml",
);

let root: string;
let client: Client;

// The tool returns JSON whose shape each test checks field by field.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function call(args: Record<string, unknown>): Promise<{ body: any; isError: boolean }> {
  const res = await client.request(
    { method: "tools/call", params: { name: "simulate", arguments: args } },
    CallToolResultSchema,
  );
  const first = res.content?.[0];
  const text = first && first.type === "text" ? first.text : "";
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    // Plain-text error.
  }
  return { body, isError: Boolean(res.isError) };
}

beforeEach(async () => {
  root = mkdtempSync(path.join(tmpdir(), "mechflow-simulate-"));
  copyFileSync(ECONOMY, path.join(root, "economy.yaml"));
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await createMcpServer(root).connect(serverTransport);
  client = new Client({ name: "test-client", version: "1.0.0" });
  await client.connect(clientTransport);
});

afterEach(async () => {
  await client.close().catch(() => undefined);
  rmSync(root, { recursive: true, force: true });
});

describe("simulate tool", () => {
  it("returns per-pool series that match the core trace", async () => {
    const { body, isError } = await call({ path: "economy.yaml", seed: 1, steps: 10 });
    expect(isError).toBe(false);
    const parsed = parseModelYaml(readFileSync(ECONOMY, "utf8"));
    if (!parsed.ok) throw new Error("example");
    const core = simulate(parsed.model, { seed: 1, steps: 10 });
    if (!core.ok) throw new Error("core");
    expect(body.path).toBe("economy.yaml");
    expect(body.stepsRun).toBe(10);
    expect(body.end).toEqual({ reason: "steps", step: 10 });
    expect(Object.keys(body.pools).sort()).toEqual(["market", "reserve", "treasury", "workshop"]);
    expect(body.pools.treasury).toEqual([
      core.trace.initial.amounts.treasury,
      ...core.trace.steps.map((s) => s.amounts.treasury),
    ]);
    expect(body.steps).toHaveLength(10);
    expect(body.steps[0]).toMatchObject({ step: 1, inTransit: 0 });
    expect(body.totals.moved.treasury_to_workshop).toBe(
      core.trace.steps.reduce((n, s) => n + (s.moved.treasury_to_workshop ?? 0), 0),
    );
  });

  it("limits the series to the requested pools", async () => {
    const { body } = await call({ path: "economy.yaml", seed: 1, steps: 3, pools: ["market"] });
    expect(Object.keys(body.pools)).toEqual(["market"]);
    expect(body.pools.market).toHaveLength(4);
  });

  it("refuses a pools filter naming something that is not a pool", async () => {
    const { body, isError } = await call({
      path: "economy.yaml",
      seed: 1,
      steps: 3,
      pools: ["gold"],
    });
    expect(isError).toBe(true);
    expect(body).toBe("not a pool: gold");
  });

  it("returns the full trace on request", async () => {
    const { body } = await call({ path: "economy.yaml", seed: 2, steps: 2, detail: "full" });
    expect(body.steps).toHaveLength(2);
    expect(body.steps[0].moved).toBeDefined();
    expect(body.initial.amounts.treasury).toBe(1000);
  });

  it("is reproducible for a seed", async () => {
    const a = await call({ path: "economy.yaml", seed: 5, steps: 20 });
    const b = await call({ path: "economy.yaml", seed: 5, steps: 20 });
    expect(a.body).toEqual(b.body);
  });

  it("rejects missing, zero, and non-integer steps as JSON-RPC parameter errors", async () => {
    for (const [options, code] of [
      [{}, "MISSING_ARGUMENT"],
      [{ steps: 0 }, "INVALID_ARGUMENT"],
      [{ steps: 1.5 }, "INVALID_ARGUMENT"],
      [{ steps: 100_001 }, "ARGUMENT_OUT_OF_RANGE"],
      [{ steps: 2 ** 53 }, "INVALID_ARGUMENT"],
    ] as const) {
      await expect(call({ path: "economy.yaml", seed: 0, ...options })).rejects.toMatchObject({
        code: -32602,
        data: { code, field: "steps" },
      });
    }
  });

  it("accepts zero and negative safe seeds without substituting a default", async () => {
    for (const seed of [0, -1]) {
      const { body, isError } = await call({ path: "economy.yaml", seed, steps: 1 });
      expect(isError).toBe(false);
      expect(body.seed).toBe(seed);
    }
  });

  it("returns option errors as data", async () => {
    const { body, isError } = await call({
      path: "economy.yaml",
      seed: 1,
      steps: 5,
      interactive: { treasury: "always" },
    });
    expect(isError).toBe(true);
    expect(body.errors).toEqual([
      { path: "options.interactive.treasury", message: '"treasury" is not an interactive node' },
    ]);
  });

  it("returns a step-0 failure with the model formula path and no trace", async () => {
    writeFileSync(path.join(root, "register.yaml"), `version: 1
name: Bad register
properties: []
subsystems: []
nodes: [{ id: r, kind: register, name: R, formula: "dice(1,0)" }]
edges: []
`);
    const { body, isError } = await call({ path: "register.yaml", seed: 42, steps: 1 });
    expect(isError).toBe(true);
    expect(body).toEqual({
      path: "register.yaml",
      errors: [{ path: "nodes.0.formula", message: 'register "r": dice requires at least 1 side, got 0' }],
    });
  });

  it.each(["summary", "full"] as const)("marks a partial %s trace as an error", async (detail) => {
    writeFileSync(path.join(root, "partial.yaml"), `version: 1
name: Partial run
properties: []
subsystems: []
nodes:
  - { id: s, kind: source, name: S, rate: 1 }
  - { id: p, kind: pool, name: P, start: 0 }
edges:
  - { id: pay, kind: flow, from: s, to: p, rate: "dice(1, 1 - p)" }
`);
    const { body, isError } = await call({ path: "partial.yaml", seed: 42, steps: 2, detail });
    expect(isError).toBe(true);
    expect(body).toMatchObject({
      seed: 42,
      stepsRun: 1,
      end: { reason: "error", step: 2, message: expect.stringContaining('edge "pay" rate') },
      steps: [{ step: 1 }],
    });
  });

  it("reports a missing file and an invalid model cleanly", async () => {
    expect((await call({ path: "nope.yaml", seed: 1, steps: 1 })).isError).toBe(true);
    writeFileSync(path.join(root, "bad.yaml"), "version: 1\nname: ''\n");
    const bad = await call({ path: "bad.yaml", seed: 1, steps: 1 });
    expect(bad.isError).toBe(true);
    expect(bad.body.valid).toBe(false);
  });
});
