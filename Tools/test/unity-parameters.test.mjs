// Purpose: exercise the public Boundary parameter export and optional C# round trip.
// Usage: pnpm exec vitest run Tools/test/unity-parameters.test.mjs (after build).
// 2026-12-04; Node 22+, Vitest, optional .NET 8; see docs/unity-parameters.md.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";

const runner = fileURLToPath(new URL("../run-experiment.mjs", import.meta.url));
const exporter = fileURLToPath(new URL("../export-unity-parameters.mjs", import.meta.url));
const fixtures = new URL("../../fixtures/examples/", import.meta.url);
const model = new URL("boundary.yaml", fixtures);
const commit = "75e93e32e857592c744a408a03b5737d20e353d4";
const checker = process.env.MECHFLOW_UNITY_CHECK_DLL
  ? resolve(process.env.MECHFLOW_UNITY_CHECK_DLL)
  : null;
let input;
let fixtureBytes;

function call(command, args, options = {}) {
  const child = spawnSync(command, args, { encoding: "utf8", timeout: 10_000, ...options });
  expect(child.error).toBeUndefined();
  return child;
}

function exportDto(options = {}) {
  const { receipt = input, recruits = "4", training = "4" } = options;
  return call(
    process.execPath,
    [exporter, "--recruits-per-round", recruits, "--training-rounds-per-tick", training],
    { input: receipt },
  );
}

function expectedDto() {
  return {
    formatVersion: 1,
    profile: "mechflow.boundary-training",
    timeUnit: "tick",
    source: {
      modelId: "boundary.yaml",
      semanticsVersion: 1,
      engineCommit: commit,
      inputDigest: `sha256:${createHash("sha256").update(fixtureBytes).digest("hex")}`,
    },
    parameters: { recruitsPerRound: 4, trainingRoundsPerTick: 4 },
  };
}

function refused(child, code, path) {
  expect(child.status, child.stderr).toBe(1);
  expect(child.stdout).toBe("");
  expect(JSON.parse(child.stderr)).toMatchObject({ code, path });
}

beforeAll(() => {
  fixtureBytes = readFileSync(model);
  const run = call(process.execPath, [
    runner,
    "--models",
    fileURLToPath(fixtures),
    "--path",
    "boundary.yaml",
    "--seed=42",
    "--steps",
    "12",
    "--runs",
    "1",
    "--engine-commit",
    commit,
  ]);
  expect(run.status, run.stderr).toBe(0);
  input = run.stdout;
});

it("exports only explicitly selected parameters and reviewed T22 provenance", () => {
  const first = exportDto();
  expect(first.status, first.stderr).toBe(0);
  expect(JSON.parse(first.stdout)).toEqual(expectedDto());
  expect(exportDto().stdout).toBe(first.stdout);
  expect(readFileSync(model)).toEqual(fixtureBytes);
});

it.each([
  ["a future receipt", { formatVersion: 2 }, "UNSUPPORTED_VERSION", "manifest.formatVersion"],
  ["a failed run", { resultKind: "failed" }, "SOURCE_NOT_COMPLETED", "manifest.resultKind"],
  ["a different model", { path: "another/boundary.yaml" }, "INVALID_FIELD", "manifest.path"],
  ["an unrecorded revision", { engineCommit: null }, "INVALID_FIELD", "manifest.engineCommit"],
  [
    "changed source bytes",
    { inputDigest: `sha256:${"b".repeat(64)}` },
    "SOURCE_MISMATCH",
    "manifest.inputDigest",
  ],
])("refuses %s without a payload", (_name, replacement, code, path) => {
  const receipt = JSON.parse(input);
  Object.assign(receipt.manifest, replacement);
  refused(exportDto({ receipt: JSON.stringify(receipt) }), code, path);
});

it("requires the completed run to carry its result", () => {
  const receipt = JSON.parse(input);
  receipt.result = null;
  refused(
    exportDto({ receipt: JSON.stringify(receipt) }),
    "SOURCE_NOT_COMPLETED",
    "manifest.resultKind",
  );
});

it("refuses a fractional count instead of rounding it", () => {
  refused(exportDto({ recruits: "4.5" }), "INVALID_FIELD", "parameters.recruitsPerRound");
});

it("bounds receipt bytes before JSON parsing", () => {
  refused(exportDto({ receipt: " ".repeat(2 * 1024 * 1024 + 3) }), "INPUT_LIMIT", "$");
});

describe.skipIf(!checker)("offline .NET reference reader", () => {
  function check(input, cwd) {
    return call("dotnet", [checker], { input, cwd });
  }

  it("round trips the real Node export through C# without creating a file", () => {
    // Asymmetric values catch accidental swaps between the two units.
    const exported = exportDto({ recruits: "1", training: "5" });
    expect(exported.status, exported.stderr).toBe(0);
    const cwd = mkdtempSync(join(tmpdir(), "mechflow-dto-"));
    try {
      const decoded = check(exported.stdout, cwd);
      expect(decoded.status, decoded.stderr).toBe(0);
      expect(JSON.parse(decoded.stdout)).toEqual({
        ...expectedDto(),
        parameters: { recruitsPerRound: 1, trainingRoundsPerTick: 5 },
      });
      const replay = check(decoded.stdout, cwd);
      expect(replay.status, replay.stderr).toBe(0);
      expect(replay.stdout).toBe(decoded.stdout);
      expect(readdirSync(cwd)).toEqual([]);
      expect(readFileSync(model)).toEqual(fixtureBytes);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it.each([
    [
      "a future DTO even with new fields",
      { formatVersion: 2, newField: true },
      "UNSUPPORTED_VERSION",
      "formatVersion",
    ],
    ["the wrong profile", { profile: "other-profile" }, "INVALID_FIELD", "profile"],
    ["seconds instead of ticks", { timeUnit: "second" }, "INVALID_FIELD", "timeUnit"],
    [
      "a value outside the range",
      { parameters: { recruitsPerRound: 6, trainingRoundsPerTick: 4 } },
      "INVALID_FIELD",
      "parameters.recruitsPerRound",
    ],
    [
      "a coerced string",
      { parameters: { recruitsPerRound: 4, trainingRoundsPerTick: "4" } },
      "INVALID_FIELD",
      "parameters.trainingRoundsPerTick",
    ],
    [
      "an extra field",
      { parameters: { recruitsPerRound: 4, trainingRoundsPerTick: 4, capacity: 700 } },
      "INVALID_FIELD",
      "parameters",
    ],
    [
      "a missing field",
      { parameters: { recruitsPerRound: 4 } },
      "INVALID_FIELD",
      "parameters.trainingRoundsPerTick",
    ],
  ])("rejects %s", (_name, patch, code, path) => {
    refused(check(JSON.stringify({ ...expectedDto(), ...patch })), code, path);
  });

  it("rejects duplicated fields and malformed or oversized input", () => {
    const text = JSON.stringify(expectedDto());
    refused(
      check(text.replace('"recruitsPerRound":4', '"recruitsPerRound":2,"recruitsPerRound":4')),
      "INVALID_FIELD",
      "parameters.recruitsPerRound",
    );
    refused(
      check(text.replace('"recruitsPerRound":4', '"recruitsPerRound":4.0')),
      "INVALID_FIELD",
      "parameters.recruitsPerRound",
    );
    refused(check(Buffer.from([0xff])), "INVALID_UTF8", "$");
    refused(check(" ".repeat(4097)), "INPUT_LIMIT", "$");
    refused(check('{ "formatVersion": '), "INVALID_JSON", "$");
  });
});
