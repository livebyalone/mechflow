// Purpose: test preview-model's read-only CLI using synthetic YAML bytes.
// Usage: pnpm exec vitest run Tools/test/preview-model.test.mjs (after pnpm -r build).
// 2026-12-03; requires Node 22+ and built Core/Files. See docs/model-compatibility.md.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "vitest";

const cli = fileURLToPath(new URL("../preview-model.mjs", import.meta.url));
const legacy = `\uFEFF# 库存
version: 1
name: Stock
properties: []
subsystems: []
nodes:
  - id: stock
    kind: pool
    name: Stockpile
    start: 6
    capacity: 5
edges: []
x-legacy: notes
`.replace(/\r?\n/g, "\r\n");
const reviewed = legacy.replace("capacity: 5", "capacity: 6");
const id = "库存.yml";
const candidateId = "candidate.yml";

function stagePair(t, original, candidate) {
  const root = mkdtempSync(join(tmpdir(), "mechflow-preview-"));
  t.onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, id), original, { flag: "wx" });
  writeFileSync(join(root, candidateId), candidate, { flag: "wx" });
  return root;
}

function preview(root) {
  const result = spawnSync(process.execPath, [cli, "--models", root, id, candidateId], {
    encoding: "utf8",
    timeout: 10_000,
  });
  if (result.error) throw result.error;
  return result;
}

test("checks a manually corrected copy without touching either file", (t) => {
  const root = stagePair(t, legacy, reviewed);
  const result = preview(root);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const { original, candidate, byteIdentical, supportedSchemaVersion } = JSON.parse(result.stdout);
  assert.equal(supportedSchemaVersion, 1);
  assert.equal(original.path, id);
  assert.equal(original.schemaValid, false);
  assert.ok(original.errors.some(({ path }) => path === "nodes.0.start"));
  assert.equal(
    original.inputDigest,
    "sha256:8126018c8bb1be2f8a61ec0b608ea899b36e67712780dce734a831f2d8d4cf27",
  );
  assert.equal(candidate.schemaValid, true);
  assert.deepEqual(candidate.errors, []);
  assert.equal(
    candidate.inputDigest,
    "sha256:2d13dc720a94ccf7e84ab87999cdd6985bfd8923feff3116634bcf2c25fc63fc",
  );
  assert.equal(byteIdentical, false);
  assert.equal(preview(root).stdout, result.stdout);
  assert.deepEqual(readFileSync(join(root, id)), Buffer.from(legacy));
  assert.deepEqual(readFileSync(join(root, candidateId)), Buffer.from(reviewed));
  assert.deepEqual(readdirSync(root).sort(), [candidateId, id]);
});

test("an unchanged copy of a future schema stays invalid and byte-identical", (t) => {
  const future = reviewed.replace("version: 1", "version: 2") + "future-stuff: preserve\r\n";
  const root = stagePair(t, future, future);
  const result = preview(root);
  assert.equal(result.status, 1, result.stderr);
  const { original, candidate, byteIdentical } = JSON.parse(result.stdout);
  assert.equal(byteIdentical, true);
  assert.equal(candidate.schemaValid, false);
  assert.equal(candidate.inputDigest, original.inputDigest);
  assert.ok(candidate.errors.some(({ path }) => path === "version"));
  assert.deepEqual(readFileSync(join(root, id)), Buffer.from(future));
});

test("a non-UTF-8 input is an I/O failure, not a lossy preview", (t) => {
  const root = stagePair(t, legacy, Buffer.from([0xff]));
  const result = preview(root);
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /UTF-8/);
  assert.equal(result.stdout, "");
});
