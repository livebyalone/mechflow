import { mkdtempSync, rmSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { hashYaml } from "@mechflow/files";
import { PathEscapeError, resolveWithin, updateModelFile } from "../src/paths.js";

let root: string;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "mechflow-paths-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("resolveWithin", () => {
  // The runner's temp directory can be spelled with a Windows short name.
  it("resolves a simple relative path inside the canonical root", () => {
    expect(resolveWithin(root, "hub-spoke.yaml")).toBe(path.join(realpathSync.native(root), "hub-spoke.yaml"));
  });

  it("resolves nested paths inside the canonical root", () => {
    expect(resolveWithin(root, "models/sub/a.yaml")).toBe(path.join(realpathSync.native(root), "models/sub/a.yaml"));
  });

  it("rejects dot segments instead of reinterpreting them", () => {
    expect(() => resolveWithin(root, "models/sub/../a.yaml")).toThrow(PathEscapeError);
    expect(() => resolveWithin(root, "../elsewhere.yaml")).toThrow(PathEscapeError);
  });

  it("rejects the root itself as a model path", () => {
    expect(() => resolveWithin(root, ".")).toThrow(PathEscapeError);
    expect(() => resolveWithin(root, "")).toThrow(PathEscapeError);
  });
});

it("does not replay a transform after losing the CAS race", () => {
  const target = path.join(root, "model.yaml");
  writeFileSync(target, "base\r\n");
  const winner = Buffer.from("# different bytes\r\nbrowser edit\r\n");
  const bases: string[] = [];
  expect(() => updateModelFile(target, hashYaml("base\r\n"), (text) => {
    bases.push(text);
    if (bases.length === 1) writeFileSync(target, winner);
    return `${text}mcp\n`;
  })).toThrow(expect.objectContaining({ code: "VERSION_CONFLICT" }));
  expect(bases).toEqual(["base\r\n"]);
  expect(readFileSync(target)).toEqual(winner);
});
