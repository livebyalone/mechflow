import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { inflateRawSync } from "node:zlib";
import { zipSync } from "fflate";
import { canonicalModelRoot, isModelFilename, isStaleSwapFile, modelPathId, parseSwapFileName, recoverStaleModel, resolveRootPath } from "@mechflow/files";
import { folderPathId, renameDirectoryIfVacant, resolveFolderPath } from "./paths.js";

const MANIFEST = ".mechflow-archive.json";
export const MAX_ARCHIVE_BYTES = 50 * 1024 * 1024;
const MAX_CONTENT_BYTES = 100 * 1024 * 1024;
const MAX_ENTRIES = 5000;

export class ArchiveError extends Error {
  constructor(message: string, readonly status = 400, readonly code?: string) { super(message); }
}

function contentTooLarge(): ArchiveError {
  return new ArchiveError("archive content is too large", 413, "ARCHIVE_CONTENT_TOO_LARGE");
}

type ArchiveKind = "game" | "folder";
interface Manifest { version: 1; kind: ArchiveKind; name: string }

function validName(name: string): boolean {
  return name === name.trim() && !name.includes("/") && folderPathId(name) === name;
}

function safeEntry(name: string): boolean {
  const folder = name.endsWith("/");
  const path = folder ? name.slice(0, -1) : name;
  const member = path.slice("content/".length);
  return path.startsWith("content/") && modelPathId(member) === member &&
    (folder || isModelFilename(member.split("/").at(-1)!));
}

const sleeper = new Int32Array(new SharedArrayBuffer(4));

function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

interface ZipEntry {
  name: string;
  crc: number;
  size: number;
  method: number;
  compressed: Uint8Array;
}

/** Validate the central directory and declarations before inflating any entry. */
function zipEntries(data: Uint8Array): ZipEntry[] {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let end = -1;
  for (let at = data.length - 22; at >= Math.max(0, data.length - 65557); at--) {
    if (view.getUint32(at, true) === 0x06054b50 && at + 22 + view.getUint16(at + 20, true) === data.length) {
      end = at; break;
    }
  }
  if (end < 0 || view.getUint16(end + 4, true) !== 0 || view.getUint16(end + 6, true) !== 0) {
    throw new ArchiveError("invalid ZIP archive");
  }
  const count = view.getUint16(end + 10, true);
  const centralSize = view.getUint32(end + 12, true);
  const centralStart = view.getUint32(end + 16, true);
  if (centralStart + centralSize !== end) throw new ArchiveError("invalid ZIP archive");
  let at = centralStart;
  let declaredBytes = 0;
  const entries: ZipEntry[] = [];
  const seen = new Set<string>();
  while (at < end) {
    if (at + 46 > end || view.getUint32(at, true) !== 0x02014b50) throw new ArchiveError("invalid ZIP archive");
    const flags = view.getUint16(at + 8, true);
    const nameLength = view.getUint16(at + 28, true);
    const next = at + 46 + nameLength + view.getUint16(at + 30, true) + view.getUint16(at + 32, true);
    if (next > end || flags & 1) throw new ArchiveError("invalid ZIP archive");
    if (entries.length === MAX_ENTRIES) {
      throw new ArchiveError("archive has too many entries", 413, "ARCHIVE_TOO_MANY_ENTRIES");
    }
    let name: string;
    try { name = new TextDecoder("utf-8", { fatal: true }).decode(data.subarray(at + 46, at + 46 + nameLength)); }
    catch { throw new ArchiveError("invalid ZIP archive"); }
    if (seen.has(name)) throw new ArchiveError("archive has duplicate entries");
    seen.add(name);
    if (name !== MANIFEST && !safeEntry(name)) throw new ArchiveError("archive contains an unsafe path");
    const type = (view.getUint32(at + 38, true) >>> 16) & 0xf000;
    if (type !== 0 && type !== 0x8000 && type !== 0x4000) {
      throw new ArchiveError("archive contains an unsupported file type");
    }
    const size = view.getUint32(at + 24, true);
    declaredBytes += size;
    if (declaredBytes > MAX_CONTENT_BYTES) throw contentTooLarge();

    const method = view.getUint16(at + 10, true);
    const local = view.getUint32(at + 42, true);
    if ((method !== 0 && method !== 8) || local + 30 > centralStart ||
        view.getUint32(local, true) !== 0x04034b50 || (view.getUint16(local + 6, true) & 1) !== 0 ||
        view.getUint16(local + 8, true) !== method) {
      throw new ArchiveError("invalid ZIP archive");
    }
    // Use the central compressed length so ordinary data descriptors work too.
    const offset = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
    const stop = offset + view.getUint32(at + 20, true);
    if (stop > centralStart) throw new ArchiveError("invalid ZIP archive");
    entries.push({ name, crc: view.getUint32(at + 16, true), size, method, compressed: data.subarray(offset, stop) });
    at = next;
  }
  if (entries.length !== count) throw new ArchiveError("invalid ZIP archive");
  return entries;
}

function inflateEntry(entry: ZipEntry, remaining: number): Uint8Array {
  if (entry.method === 0) return entry.compressed;
  try {
    // The inflater enforces the remaining total independently of entry.size.
    // Its option must be positive; the caller still checks a zero remainder.
    return inflateRawSync(entry.compressed, { maxOutputLength: Math.max(1, remaining) });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE") throw contentTooLarge();
    throw new ArchiveError("invalid ZIP archive");
  }
}

/** Export a model directory, retaining empty folders and original YAML bytes. */
export function exportArchive(modelsRoot: string, path: string, kind: ArchiveKind): Uint8Array {
  for (let attempt = 0; ; attempt++) {
    try { return buildArchive(modelsRoot, path, kind); }
    catch (error) {
      if (!(error instanceof ArchiveError) || error.message !== "model save in progress" || attempt === 8) throw error;
      Atomics.wait(sleeper, 0, 0, [1, 2, 4, 8, 16, 32, 64, 128, 256][attempt]);
    }
  }
}

function buildArchive(modelsRoot: string, path: string, kind: ArchiveKind): Uint8Array {
  const id = folderPathId(path);
  if (id === null || (kind === "game" && id.includes("/"))) throw new ArchiveError("invalid folder path");
  const folder = resolveRootPath(modelsRoot, id);
  if (folder?.kind !== "directory") throw new ArchiveError("folder not found", 404);
  const manifest: Manifest = { version: 1, kind, name: id.split("/").at(-1)! };
  const manifestBytes = new TextEncoder().encode(JSON.stringify(manifest));
  const entries: Record<string, Uint8Array> = { [MANIFEST]: manifestBytes };
  let bytes = manifestBytes.length;
  let count = 1;
  const walk = (dir: string, prefix: string): void => {
    const children = readdirSync(dir, { withFileTypes: true });
    const listed = new Set(children.map((item) => item.name));
    for (const item of children) {
      const swap = parseSwapFileName(item.name);
      if (swap) {
        if (!item.isFile() || !isModelFilename(swap.original)) throw new ArchiveError("folder contains an unsupported entry");
        if (listed.has(swap.original)) continue;
        // The model is absent from this snapshot. While a swap is live it is
        // about to come back: retry instead of returning a ZIP without it.
        if (!isStaleSwapFile(join(dir, item.name))) throw new ArchiveError("model save in progress", 409);
        // A crashed writer left it moved aside: restore it, then retry so the
        // next pass lists it under its real name.
        if (swap.kind === "aside") {
          recoverStaleModel(join(dir, swap.original));
          throw new ArchiveError("model save in progress", 409);
        }
        // A stale temp file is a write that never published; skip it.
        continue;
      }
      if (++count > MAX_ENTRIES) throw new ArchiveError("folder has too many entries", 413);
      const entry = `${prefix}${item.name}`;
      if (!safeEntry(item.isDirectory() ? `${entry}/` : entry)) {
        throw new ArchiveError("folder contains an unsupported path or file type");
      }
      const source = resolveRootPath(modelsRoot, `${id}/${entry.slice("content/".length)}`);
      if (!source) throw new ArchiveError("folder contains a link or unsupported file");
      if (source.kind === "directory") {
        entries[`${entry}/`] = new Uint8Array();
        walk(source.absolute, `${entry}/`);
      } else {
        if (source.kind === "missing") throw new ArchiveError("model save in progress", 409);
        if (!isModelFilename(item.name)) throw new ArchiveError("folder contains an unsupported file type");
        try { entries[entry] = readFileSync(source.absolute); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new ArchiveError("model save in progress", 409);
          throw error;
        }
        bytes += entries[entry].byteLength;
        if (bytes > MAX_CONTENT_BYTES) throw new ArchiveError("folder is too large to export", 413);
      }
    }
  };
  walk(folder.absolute, "content/");
  const zip = zipSync(entries);
  if (zip.byteLength > MAX_ARCHIVE_BYTES) throw new ArchiveError("archive is too large", 413);
  return zip;
}

/** Import into a new game, or place a folder under an existing game. */
export function importArchive(modelsRoot: string, data: Uint8Array, game?: string): string {
  if (data.byteLength > MAX_ARCHIVE_BYTES) {
    throw new ArchiveError("archive is too large", 413, "ARCHIVE_UPLOAD_TOO_LARGE");
  }
  const planned = zipEntries(data);
  const entries = new Map<string, Uint8Array>();
  let remaining = MAX_CONTENT_BYTES;
  for (const entry of planned) {
    const value = inflateEntry(entry, remaining);
    if (value.byteLength > remaining) throw contentTooLarge();
    remaining -= value.byteLength;
    if (value.byteLength !== entry.size || crc32(value) !== entry.crc) {
      throw new ArchiveError("archive content is damaged");
    }
    entries.set(entry.name, value);
  }
  const manifestBytes = entries.get(MANIFEST);
  if (!manifestBytes) throw new ArchiveError("archive manifest missing or invalid");
  let manifest: Manifest;
  try { manifest = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(manifestBytes)) as Manifest; }
  catch { throw new ArchiveError("archive manifest missing or invalid"); }
  if (!manifest || manifest.version !== 1 || !["game", "folder"].includes(manifest.kind) ||
    typeof manifest.name !== "string" || !validName(manifest.name)) {
    throw new ArchiveError("archive manifest missing or invalid");
  }
  if (manifest.kind === "game" && game !== undefined) throw new ArchiveError("game archives cannot target an existing game");
  if (manifest.kind === "folder" && (!game || !validName(game))) throw new ArchiveError("choose a destination game");
  const destination = manifest.kind === "game" ? manifest.name : `${game}/${manifest.name}`;
  const root = canonicalModelRoot(modelsRoot);
  if (!root) throw new ArchiveError("model directory not found", 404);
  if (game !== undefined && resolveFolderPath(root, game)?.kind !== "directory") {
    throw new ArchiveError("destination game not found", 404);
  }
  const entry = resolveFolderPath(root, destination);
  if (!entry?.parentExists) throw new ArchiveError("invalid destination");
  if (entry.kind !== "missing") throw new ArchiveError("destination already exists", 409);
  const target = entry.absolute;
  const staged = mkdtempSync(join(root, ".archive-import-"));
  try {
    for (const [name, value] of entries) {
      if (name === MANIFEST) continue;
      const subpath = name.slice("content/".length).replace(/\/$/, "");
      const abs = join(staged, ...subpath.split("/"));
      if (name.endsWith("/")) mkdirSync(abs, { recursive: true });
      else {
        mkdirSync(dirname(abs), { recursive: true });
        writeFileSync(abs, value, { flag: "wx" });
      }
    }
    if (!renameDirectoryIfVacant(staged, target)) throw new ArchiveError("destination already exists", 409);
  } finally {
    rmSync(staged, { recursive: true, force: true });
  }
  return destination;
}
