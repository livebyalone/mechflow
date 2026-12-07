import { linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  asidePath,
  listModelPaths,
  readModelText,
  recoverStaleModels,
  resolveModelPath,
  STALE_SWAP_MS,
  tempPath,
} from "../src/index.js";

const race = vi.hoisted(() => ({
  beforeList: null as null | ((path: string) => void),
  afterList: null as null | ((path: string) => void),
}));
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return {
    ...fs,
    readdirSync: ((path, options) => {
      if (typeof path === "string") race.beforeList?.(path);
      const entries = fs.readdirSync(path, options);
      if (typeof path === "string") race.afterList?.(path);
      return entries;
    }) as typeof fs.readdirSync,
  };
});

let workspace: string;
let root: string;
let sibling: string;
const directoryLink = process.platform === "win32" ? "junction" : "dir";

beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), "mechflow-model-policy-"));
  root = join(workspace, "models");
  sibling = join(workspace, "other-project");
  mkdirSync(root);
  mkdirSync(sibling);
});

afterEach(() => {
  race.beforeList = null;
  race.afterList = null;
  rmSync(workspace, { recursive: true, force: true });
});

describe("model directory policy", () => {
  it("lists only model files under ordinary directories and uses the same IDs for resolution", () => {
    const dir = join(root, "经济 模型");
    mkdirSync(dir);
    mkdirSync(join(dir, "empty.yaml"));
    writeFileSync(join(dir, "库存.YML"), "original\n");
    writeFileSync(join(dir, "notes.txt"), "not a model\n");
    writeFileSync(join(root, "lower.yaml"), "original\n");
    expect(listModelPaths(root)).toEqual({
      models: ["lower.yaml", "经济 模型/库存.YML"], folders: ["经济 模型", "经济 模型/empty.yaml"],
    });
    expect(resolveModelPath(root, "经济 模型\\库存.YML")).toMatchObject({ path: "经济 模型/库存.YML", kind: "file" });
    expect(resolveModelPath(root, "经济 模型/empty.yaml")).toBeNull();
    expect(resolveModelPath(root, "经济 模型/notes.txt")).toBeNull();
  });

  it("distinguishes a new model from a missing parent and from a regular file in its place", () => {
    writeFileSync(join(root, "notes.txt"), "not a directory\n");
    expect(resolveModelPath(root, "new.yml")).toMatchObject({ kind: "missing", parentExists: true });
    expect(resolveModelPath(root, "nested/new.yml")).toMatchObject({ kind: "missing", parentExists: false });
    expect(resolveModelPath(root, "notes.txt/new.yml")).toBeNull();
    expect(resolveModelPath(join(root, "absent"), "new.yml")).toBeNull();
  });

  it("requires portable, root-relative IDs rather than filesystem aliases", () => {
    for (const id of [join(root, "stock.yaml"), "nested/../stock.yaml", "nested//stock.yaml", "NUL.yaml", "nested./stock.yaml"]) {
      expect(resolveModelPath(root, id), id).toBeNull();
    }
  });

  it("does not admit linked directories, even if they refer to this project", () => {
    mkdirSync(join(root, "normal"));
    writeFileSync(join(root, "normal", "stock.yaml"), "in-project\n");
    writeFileSync(join(sibling, "stock.yaml"), "other-project\n");
    symlinkSync(join(root, "normal"), join(root, "local-alias"), directoryLink);
    symlinkSync(sibling, join(root, "project-alias"), directoryLink);
    symlinkSync(root, join(workspace, "linked-root"), directoryLink);
    expect(listModelPaths(root)).toEqual({ models: ["normal/stock.yaml"], folders: ["normal"] });
    for (const id of ["local-alias/stock.yaml", "project-alias/stock.yaml", "project-alias/new.yaml"]) {
      expect(resolveModelPath(root, id), id).toBeNull();
    }
    expect(listModelPaths(join(workspace, "linked-root"))).toEqual({ models: [], folders: [] });
    expect(resolveModelPath(join(workspace, "linked-root"), "normal/stock.yaml")).toBeNull();
  });

  it("rejects a symbolic link in the model filename itself", ({ skip }) => {
    const target = join(root, "stock.yaml");
    const alias = join(root, "alias.yaml");
    writeFileSync(target, "original\n");
    try {
      symlinkSync(target, alias, "file");
    } catch (error) {
      if (process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EPERM") return skip();
      throw error;
    }
    expect(listModelPaths(root).models).toEqual(["stock.yaml"]);
    expect(resolveModelPath(root, "alias.yaml")).toBeNull();
    expect(readModelText(alias)).toBeNull();
  });

  it("rejects ordinary hard links but tolerates the verified second name of a CAS publication", () => {
    const target = join(root, "stock.yaml");
    writeFileSync(target, "committed\n");
    linkSync(target, tempPath(target));
    expect(listModelPaths(root).models).toEqual(["stock.yaml"]);
    expect(resolveModelPath(root, "stock.yaml")).toMatchObject({ kind: "file" });
    expect(readModelText(target)).toBe("committed\n");

    const other = join(sibling, "other.yaml");
    const alias = join(root, "alias.yaml");
    writeFileSync(other, "other-project\n");
    linkSync(other, alias);
    expect(listModelPaths(root).models).toEqual(["stock.yaml"]);
    expect(resolveModelPath(root, "alias.yaml")).toBeNull();
    expect(readModelText(alias)).toBeNull();
  });

  it.each(["swap", "ordinary"] as const)("rejects a persistent third (%s) link", (other) => {
    const target = join(root, "stock.yaml");
    writeFileSync(target, "committed\n");
    linkSync(target, tempPath(target));
    linkSync(target, other === "swap" ? asidePath(target) : join(sibling, "alias.yaml"));
    expect(resolveModelPath(root, "stock.yaml")).toBeNull();
    expect(readModelText(target)).toBeNull();
  });

  it.each(["missing", "file"] as const)("resolves a model as %s when a second swap advances during inspection", (kind) => {
    const model = "stock.yaml";
    const target = join(root, model);
    const firstScratch = tempPath(target);
    const directory = realpathSync.native(root);
    writeFileSync(target, "first publication\n");
    linkSync(target, firstScratch);
    race.beforeList = (path) => {
      if (path !== directory) return;
      race.beforeList = null;
      // The first publication loses its scratch name, and a second writer stages it.
      unlinkSync(firstScratch);
      renameSync(target, asidePath(target));
      if (kind === "file") {
        const secondScratch = tempPath(target);
        writeFileSync(secondScratch, "second publication\n");
        linkSync(secondScratch, target);
      }
    };
    expect(resolveModelPath(root, model)).toMatchObject({ path: model, kind, parentExists: true });
  });

  it("rechecks a model whose swap sibling changed without changing its link count", () => {
    const model = "stock.yaml";
    const directory = realpathSync.native(root);
    const target = join(directory, model);
    const temp = tempPath(target);
    const aside = asidePath(target);
    writeFileSync(temp, "committed\n");
    linkSync(temp, target);
    race.afterList = (path) => {
      if (path !== directory) return;
      race.afterList = null;
      // After listing the first writer's temp name, a stale writer restores
      // the same inode. The first writer finishes, leaving the aside as twin.
      renameSync(target, aside);
      linkSync(aside, target);
      unlinkSync(temp);
    };
    expect(resolveModelPath(root, model)).toMatchObject({ path: model, kind: "file" });
  });

  it.each(["resolve", "read"] as const)("can %s the model after several consecutive CAS publications", (operation) => {
    const directory = realpathSync.native(root);
    const model = "stock.yaml";
    const target = join(directory, model);
    let scratch = tempPath(target);
    writeFileSync(scratch, "version 0\n");
    linkSync(scratch, target);

    let version = 0;
    race.beforeList = (path) => {
      if (path !== directory) return;
      unlinkSync(scratch);
      renameSync(target, asidePath(target));
      scratch = tempPath(target);
      writeFileSync(scratch, `version ${++version}\n`);
      linkSync(scratch, target);
      // After the last publisher finishes, the ordinary model is still there.
      if (version === 6) {
        unlinkSync(scratch);
        race.beforeList = null;
      }
    };

    if (operation === "resolve") {
      expect(resolveModelPath(root, model)).toMatchObject({ path: model, kind: "file", parentExists: true });
    }
    expect(readModelText(target)).toBe("version 6\n");
  });

  it("does not publish non-ordinary stale staging entries", () => {
    const other = join(sibling, "outside.yaml");
    writeFileSync(other, "unchanged\n");
    symlinkSync(sibling, join(root, ".linked-dir.yaml.aside-999999999-abcd"), directoryLink);
    linkSync(other, join(root, ".linked-file.yaml.aside-999999999-abcd"));
    expect(recoverStaleModels(root, Date.now() + STALE_SWAP_MS * 2)).toEqual([]);
    expect(listModelPaths(root).models).toEqual([]);
    expect(readFileSync(other, "utf8")).toBe("unchanged\n");
  });
});
