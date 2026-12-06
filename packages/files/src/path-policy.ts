import { lstatSync, readdirSync, realpathSync, type BigIntStats } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";

export interface SwapFileName {
  /** Base name of the model file. */
  original: string;
  /** Unpublished content, or the model moved aside during a swap. */
  kind: "temp" | "aside";
  pid: number;
}

/** Parse a temporary name used by the shared file writer. */
export function parseSwapFileName(name: string): SwapFileName | null {
  const match = /^\.(.+)\.(tmp|aside)-(\d+)-[0-9a-f-]+$/.exec(name);
  return match ? { original: match[1]!, kind: match[2] === "aside" ? "aside" : "temp", pid: Number(match[3]) } : null;
}

const DEVICE_NAME = /^(con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])$/i;

/** A single portable name, excluding filesystem aliases and private staging names. */
export function isPortableName(name: string): boolean {
  return name !== "" && name === name.trim() && !name.endsWith(".") && !DEVICE_NAME.test(name.split(".")[0]!.trimEnd()) &&
    !Array.from(name).some((ch) => ch.charCodeAt(0) < 32 || '<>:"/\\|?*'.includes(ch)) &&
    !name.toLowerCase().startsWith(".archive-import-") && parseSwapFileName(name) === null;
}

/** Validate rather than collapse segments; accept legacy Windows input separators. */
export function modelPathId(path: string): string | null {
  const parts = path.split(/[\\/]/);
  return parts.every(isPortableName) ? parts.join("/") : null;
}

export function isModelFilename(name: string): boolean {
  return isPortableName(name) && /\.ya?ml$/i.test(name);
}

/** Canonicalize the operator's directory, without accepting a linked root itself. */
export function canonicalModelRoot(directory: string): string | null {
  if (!directory) return null;
  const absolute = resolve(directory);
  try {
    return lstatSync(absolute, { throwIfNoEntry: false })?.isDirectory()
      ? realpathSync.native(absolute)
      : null;
  } catch {
    return null;
  }
}

export type EntryKind = "directory" | "file" | "missing";
// A second writer can advance several publications in the metadata window.
// Allow up to 63 ms of backoff for already retryable observations, then deny
// the entry if a fresh inspection still cannot verify it.
const INSPECT_BACKOFF_MS = [1, 2, 4, 8, 16, 32];
const sleeper = new Int32Array(new SharedArrayBuffer(4));

/** Inspect one name under an already checked parent, without following links. */
export function inspectEntry(absolute: string, checkLocation = true): EntryKind | null {
  for (let attempt = 0; ; attempt++) {
    try {
      const stats = lstatSync(absolute, { bigint: true, throwIfNoEntry: false });
      if (!stats) return "missing";
      if (!stats.isDirectory() && !stats.isFile()) return null;
      if (!checkLocation || relative(absolute, realpathSync.native(absolute)) === "") {
        if (stats.isDirectory()) return "directory";
        if (stats.nlink === 1n) return "file";
        if (stats.nlink !== 2n) return null;
        if (hasOnlySwapTwin(absolute, stats)) return "file";
        // The names may now describe a different phase of a live swap.
        const current = lstatSync(absolute, { bigint: true, throwIfNoEntry: false });
        if (!current) return "missing";
        if (!current.isFile() ||
            (current.ino === stats.ino && current.dev === stats.dev && current.nlink === stats.nlink)) return null;
      } else if (process.platform !== "win32" || stats.isDirectory()) return null;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return "missing";
      if (process.platform !== "win32" || code !== "EBADF") return null;
    }
    // Retry a changed file from scratch. NTFS may also report a renamed
    // file's new path or reject the handle; neither bypasses location checks.
    const delay = INSPECT_BACKOFF_MS[attempt];
    if (delay === undefined) return null;
    Atomics.wait(sleeper, 0, 0, delay);
  }
}

// CAS publishes via a hard link, then unlinks its temp/aside name. Both names
// must be verified siblings of this model if we see the short-lived second link.
function hasOnlySwapTwin(absolute: string, stats: BigIntStats): boolean {
  if (stats.ino === 0n) return false;
  const leaf = basename(absolute);
  const model = parseSwapFileName(leaf)?.original ?? leaf;
  if (!isModelFilename(model)) return false;
  const directory = dirname(absolute);
  const modelPath = join(directory, model);
  for (const name of readdirSync(directory)) {
    const candidate = join(directory, name);
    if (relative(absolute, candidate) === "") continue;
    const owner = parseSwapFileName(name)?.original ?? name;
    if (relative(modelPath, join(directory, owner)) !== "") continue;
    const twin = lstatSync(candidate, { bigint: true, throwIfNoEntry: false });
    if (twin?.isFile() && twin.nlink === 2n && twin.ino === stats.ino && twin.dev === stats.dev) return true;
  }
  return false;
}
