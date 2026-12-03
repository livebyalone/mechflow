import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { parseModelYaml } from "@mechflow/core";
import { expect, it } from "vitest";
import { exportArchive, importArchive } from "../src/archive.js";

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

// Inventory the actual file tree, independently of what the archive lists.
function inventory(root: string) {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .map((entry) => {
      const file = join(entry.parentPath, entry.name);
      const id = relative(root, file).split(sep).join("/");
      if (entry.isDirectory()) return { id, kind: "directory" };
      if (!entry.isFile()) throw new Error(`Unexpected entry: ${id}`);
      const bytes = readFileSync(file);
      return { id, kind: "file", size: bytes.byteLength, sha256: sha256(bytes) };
    })
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

function stock(start: number) {
  return [
    "# 库存注释",
    "version: 1",
    "name: Stock",
    "properties: []",
    "subsystems: []",
    "nodes:",
    "  - id: stock",
    "    kind: pool",
    "    name: Stockpile",
    `    start: ${start}`,
    "edges: []",
    "",
  ].join("\r\n");
}

it("restores either of two verified snapshots into a new root without touching the live tree", () => {
  const sandbox = mkdtempSync(join(tmpdir(), "mechflow-backup-drill-"));
  try {
    const game = "演练";
    const liveRoot = join(sandbox, "live");
    const project = join(liveRoot, game);
    const modelId = "经济/库存.yaml";
    const backupRoot = join(sandbox, "backups");
    mkdirSync(backupRoot);
    mkdirSync(join(project, "经济", "空目录"), { recursive: true });
    writeFileSync(join(project, modelId), stock(5));
    // A read-only legacy document is still an asset and must be backed up byte-for-byte.
    writeFileSync(join(project, "old.yml"), "version: 2\r\nfuture-field: 原文\r\n");

    function capture(label: string) {
      const entries = inventory(project);
      const zip = exportArchive(liveRoot, game, "game");
      const receipt = { size: zip.byteLength, sha256: sha256(zip), entries };
      writeFileSync(join(backupRoot, `${label}.zip`), zip, { flag: "wx" });
      writeFileSync(join(backupRoot, `${label}.json`), JSON.stringify(receipt), { flag: "wx" });
      return receipt;
    }

    const older = capture("older");
    writeFileSync(join(project, modelId), stock(9));
    unlinkSync(join(project, "old.yml"));
    writeFileSync(join(project, "new.yml"), stock(11), { flag: "wx" });
    const newer = capture("newer");
    expect(newer.sha256).not.toBe(older.sha256);

    for (const [label, expected, start] of [
      ["older", older, 5],
      ["newer", newer, 9],
    ] as const) {
      const zip = readFileSync(join(backupRoot, `${label}.zip`));
      const receipt = JSON.parse(
        readFileSync(join(backupRoot, `${label}.json`), "utf8"),
      ) as typeof expected;
      expect(receipt).toEqual(expected);
      expect({ size: zip.byteLength, sha256: sha256(zip) }).toEqual({
        size: receipt.size,
        sha256: receipt.sha256,
      });

      const destination = join(sandbox, `restored-${label}`);
      mkdirSync(destination);
      expect(importArchive(destination, zip)).toBe(game);
      expect(inventory(join(destination, game))).toEqual(receipt.entries);
      expect(parseModelYaml(readFileSync(join(destination, game, modelId), "utf8"))).toMatchObject({
        ok: true,
        model: { nodes: [{ id: "stock", kind: "pool", start }] },
      });
      expect(() => importArchive(liveRoot, zip)).toThrow("destination already exists");
      expect(inventory(project)).toEqual(newer.entries);
      console.info(
        `Restored ${label}: ${receipt.sha256} (${receipt.size} bytes), inventory matched; live tree unchanged`,
      );
    }
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});
