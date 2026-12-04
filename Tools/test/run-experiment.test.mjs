// Purpose: exercise the built experiment CLI with isolated model files.
// Usage: pnpm exec vitest run Tools/test/run-experiment.test.mjs (after build).
// 2026-12-04; Node 22+, Vitest; see docs/run-experiments.md.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";

const cli = fileURLToPath(new URL("../run-experiment.mjs", import.meta.url));
const fixture = readFileSync(new URL("../../fixtures/examples/starvation.yaml", import.meta.url), "utf8");
const commit = "146fef0d8453742540622042afd5cab85d45ebf3";
let root;
let model;
let bytes;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "mechflow-experiment-"));
  model = join(root, "库存.yaml");
  bytes = Buffer.from("\ufeff# 注释\r\n" + fixture.replace(/\r?\n/g, "\r\n"));
  writeFileSync(model, bytes);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function call({ path = "库存.yaml", seed = 42, steps = 12, runs, extra = [] } = {}) {
  const result = spawnSync(process.execPath, [cli, "--models", root, "--path", path,
    `--seed=${seed}`, "--steps", String(steps), "--engine-commit", commit,
    ...(runs === undefined ? [] : ["--runs", String(runs)]), ...extra],
  { encoding: "utf8", timeout: 8_000 });
  expect(result.error).toBeUndefined();
  return result;
}

it("exports replayable JSON and CSV from the exact reviewed bytes", () => {
  const first = call();
  expect(first.status, first.stderr).toBe(0);
  const { manifest, result } = JSON.parse(first.stdout);
  const digest = createHash("sha256").update(bytes).digest("hex");
  expect(manifest).toMatchObject({ formatVersion: 1, engineCommit: commit, semanticsVersion: 1,
    inputDigest: `sha256:${digest}`, path: "库存.yaml", seed: 42, options: { steps: 12, runs: null },
    resultKind: "completed", endReason: "steps", resultRef: "#/result" });
  expect(result.trace.initial.amounts.stockpile).toBe(30);
  expect(result.trace.steps.at(-1).amounts.stockpile).toBe(2);
  expect(first.stdout).not.toContain(root);
  expect(call({ path: manifest.path, seed: manifest.seed, ...manifest.options, runs: undefined }).stdout).toBe(first.stdout);
  const csv = call({ extra: ["--format", "csv"] });
  expect(csv.status, csv.stderr).toBe(0);
  const lines = csv.stdout.trim().split("\r\n");
  expect(lines).toHaveLength(14);
  expect(lines[0]).toBe("kind,id,step,statistic,value,unit");
  expect(lines[1]).toBe("pool,stockpile,0,value,30,model-defined");
  expect(lines.at(-1)).toBe("pool,stockpile,12,value,2,model-defined");
  expect(readdirSync(root)).toEqual(["库存.yaml"]);
  expect(readFileSync(model)).toEqual(bytes);
});

it("keeps a Monte Carlo receipt and rejects a batch over its model-work budget", () => {
  const batch = JSON.parse(call({ runs: 3 }).stdout);
  expect(batch.manifest).toMatchObject({ options: { steps: 12, runs: 3 }, resultKind: "completed", endReason: "batchComplete" });
  expect(batch.result.batch.finals.stockpile.values).toEqual([2, 2, 2]);
  expect(batch.result.batch.runs.map(run => run.stepsRun)).toEqual([12, 12, 12]);
  const csv = call({ runs: 3, extra: ["--format", "csv"] });
  expect(csv.status, csv.stderr).toBe(0);
  expect(csv.stdout).toContain("pool,stockpile,12,p95,2,model-defined\r\n");
  const limit = call({ runs: 1000, steps: 1000 });
  expect(limit.status).toBe(1);
  expect(JSON.parse(limit.stdout)).toMatchObject({ manifest: { resultKind: "bounded", endReason: "workBudget" }, result: null });
});

it("keeps an interrupted trace as failure evidence and emits no successful CSV", () => {
  writeFileSync(model, `version: 1\nname: Broken\nproperties: []\nsubsystems: []\nnodes:\n - {id: source, name: Source, kind: source, rate: 1}\n - {id: bank, name: Bank, kind: pool, start: 0}\nedges:\n - {id: transfer, kind: flow, from: source, to: bank, rate: 'dice(1, 2 - bank)'}\n`);
  const interrupted = call({ steps: 10 });
  expect(interrupted.status).toBe(1);
  const { manifest, result } = JSON.parse(interrupted.stdout);
  expect(manifest).toMatchObject({ resultKind: "failed", endReason: "error" });
  expect(result.trace.steps.length).toBeGreaterThan(0);
  expect(result.trace.end.step).toBe(result.trace.steps.length + 1);
  const csv = call({ extra: ["--format", "csv"] });
  expect(csv.status).toBe(1);
  expect(csv.stdout).toBe("");
  expect(JSON.parse(csv.stderr)).toMatchObject({ manifest: { resultKind: "failed", resultRef: null } });
  const batch = call({ runs: 3 });
  expect(JSON.parse(batch.stdout)).toMatchObject({ manifest: { resultKind: "failed" }, result: null });
});

it("does not disclose an unapproved input path and keeps invalid bytes identifiable", () => {
  const denied = call({ path: "../private.yaml" });
  expect(denied.status).toBe(1);
  expect(denied.stdout).not.toContain("../private.yaml");
  expect(JSON.parse(denied.stdout)).toMatchObject({ manifest: { path: null, resultKind: "invalid", endReason: "modelUnavailable" } });
  writeFileSync(model, Buffer.from([0xff]));
  expect(JSON.parse(call().stdout)).toMatchObject({ manifest: { inputBytes: 1, resultKind: "invalid", endReason: "utf8" } });
});
