// Purpose: verify the built read-only boundary pilot against integer stock arithmetic.
// Usage: pnpm exec vitest run Tools/test/boundary-pilot.test.mjs (after build).
// 2026-12-04; Node 22+, Vitest; see docs/boundary-pilot.md.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const cli = fileURLToPath(new URL("../boundary-pilot.mjs", import.meta.url));
const fixture = new URL("../../fixtures/examples/boundary.yaml", import.meta.url);
const commit = "7a11308ec83678c52ab42090b56cc4ad56c6ef1d";

function call(revision = commit) {
  const result = spawnSync(process.execPath, [cli, "--engine-commit", revision], {
    encoding: "utf8",
    timeout: 8_000,
  });
  expect(result.error).toBeUndefined();
  return result;
}

it("compares the endpoints and four interior settings without using holdout for selection", () => {
  const output = call();
  expect(output.status, output.stderr).toBe(0);
  const { objective, budget, calibration, holdout } = JSON.parse(output.stdout);
  expect(objective).toMatchObject({ growthPerStep: 4, tolerance: 0 });
  expect(budget).toEqual({
    runs: { reserved: 14, limit: 14 },
    engineSteps: { reserved: 160, limit: 160 },
  });

  // Each old-stock debit and recruit credit can be counted directly. Starting
  // stock is 40; both knobs at 4 give 16 recruits and cost 12 each step.
  const points = (settings) =>
    settings.map(({ parameters, finalArmy, error }) => [
      parameters.recruits,
      parameters.training,
      finalArmy,
      error,
    ]);
  expect(calibration).toMatchObject({ initialArmy: 40, steps: 12, targetArmy: 88 });
  expect(points(calibration.boundary.settings)).toEqual([
    [2, 2, 40, 48],
    [1, 2, 40, 48],
    [5, 2, 40, 48],
    [2, 1, 40, 48],
    [2, 5, 40, 48],
    [5, 5, 148, 60],
    [1, 1, 52, 36],
  ]);
  expect(points(calibration.interior.settings)).toEqual([
    [3, 3, 52, 36],
    [3, 4, 64, 24],
    [4, 3, 64, 24],
    [4, 4, 88, 0],
  ]);
  expect(points([calibration.boundary.selected, calibration.interior.selected])).toEqual([
    [1, 1, 52, 36],
    [4, 4, 88, 0],
  ]);
  expect(holdout).toMatchObject({ initialArmy: 60, steps: 8, targetArmy: 92, seed: 314 });
  expect(holdout.seed).not.toBe(calibration.seed);
  expect(points([holdout.boundary, holdout.interior])).toEqual([
    [1, 1, 68, 24],
    [4, 4, 92, 0],
  ]);
});

it("binds the comparison to a T22 receipt and replays without touching the fixture", () => {
  const before = readFileSync(fixture);
  const first = call();
  expect(first.status, first.stderr).toBe(0);
  expect(JSON.parse(first.stdout)).toMatchObject({
    pilotVersion: 1,
    source: {
      formatVersion: 1,
      semanticsVersion: 1,
      engineCommit: commit,
      path: "boundary.yaml",
      inputBytes: before.length,
      inputDigest: `sha256:${createHash("sha256").update(before).digest("hex")}`,
      seed: 42,
      options: { steps: 12, runs: 1 },
      resultKind: "completed",
      endReason: "batchComplete",
      resultRef: null,
    },
  });
  expect(call().stdout).toBe(first.stdout);
  expect(readFileSync(fixture)).toEqual(before);
});

it("does not emit a report without a full engine revision", () => {
  const output = call("123abc");
  expect(output.status).toBe(2);
  expect(output.stdout).toBe("");
  expect(output.stderr).toContain("--engine-commit");
});
