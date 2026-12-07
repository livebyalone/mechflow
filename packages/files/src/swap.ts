import {
  closeSync,
  constants,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { hashYaml, normalizeModelHash } from "./hash.js";
import { inspectEntry, isModelFilename, parseSwapFileName } from "./path-policy.js";

/**
 * Compare-and-swap writes for model files, shared by every writer (the HTTP
 * server and the MCP server run as separate processes).
 *
 * A plain "read, compare hash, rename over" has a window between the compare
 * and the rename where another process can write and then be silently
 * overwritten. Instead the swap takes the current file out of the way with an
 * atomic `rename` (so no later writer can change what we compare), checks its
 * hash, and publishes with `link`, which fails rather than replacing a file
 * another writer created in the meantime. Either way at most one writer wins
 * and the loser sees a conflict. Staging and exclusive creation share a
 * short per-name guard so an aside does not look like a vacant pathname.
 *
 * The cost is a brief window where the model path does not exist. Readers use
 * {@link readModelText}, which retries through it, and the watcher debounces
 * removals. A writer that crashes inside that window leaves the model only
 * under its aside name ({@link asidePath}); readers put a stale one back with
 * {@link recoverStaleModel}.
 */

/** Outcome of {@link compareAndSwapFileSync}. */
export type SwapResult =
  | { ok: true; hash: string }
  /** The file did not hold the expected content; `current` is what it holds now. */
  | { ok: false; hash: string | null; current: string | null };

/**
 * Write `data` to `target` only if its current content hash is `expected`.
 *
 * - `expected` a hash: replace the file if it still hashes to it. A missing
 *   file is a conflict (`current` null): it may only be moved aside by another
 *   writer's swap, and its content must not be lost.
 * - `expected` `null`: create only if the name does not hold a model, staged
 *   or otherwise. There is no unconditional write mode.
 */
export function compareAndSwapFileSync(
  target: string,
  data: string,
  expected: string | null,
): SwapResult {
  const version = typeof expected === "string" ? normalizeModelHash(expected) : null;
  if (expected !== null && version === null) throw new TypeError("a concrete model hash or null is required");
  const tmp = tempPath(target);
  if (expected === null && !ensureModelDirectorySync(dirname(target))) return conflict(target);
  try {
    writeFileSync(tmp, data, { encoding: "utf8", flag: "wx" });
  } catch (error) {
    if (expected !== null && (error as NodeJS.ErrnoException).code === "ENOENT") return conflict(target);
    throw error;
  }
  try {
    if (version === null) {
      return linkModelIfVacantSync(tmp, target) ? { ok: true, hash: hashYaml(data) } : conflict(target);
    }

    const staged = asidePath(target);
    if (!retryOnMissing(() => renameModelAsideSync(target, staged))) return conflict(target);
    let keepStaged = false;
    try {
      if (inspectEntry(staged, false) !== "file") throw new Error("invalid staged model file");
      if (hashYaml(readFileSync(staged, "utf8")) !== version) {
        // Put it back unless another writer already published a newer file,
        // which would have replaced this one anyway.
        linkIfAbsent(staged, target);
      } else if (linkIfAbsent(tmp, target)) {
        return { ok: true, hash: hashYaml(data) };
      }
    } catch (error) {
      // Never drop the model on an unexpected error: put it back first, or
      // leave it aside for recoverStaleModel if even that fails.
      try {
        linkIfAbsent(staged, target);
      } catch {
        keepStaged = true;
      }
      throw error;
    } finally {
      if (!keepStaged && existsSync(staged)) unlinkSync(staged);
    }
    // Read the conflict after removing our own aside link. A previous
    // publisher may still hold its temp link to the restored model.
    return conflict(target);
  } catch (error) {
    if (error instanceof ModelBusyError) return conflict(target);
    throw error;
  } finally {
    unlinkIfPresent(tmp);
  }
}

/**
 * Read a model file, or `null` when it does not exist. Retries briefly on
 * ENOENT, since a concurrent {@link compareAndSwapFileSync} moves the file
 * aside for an instant.
 */
export function readModelText(target: string): string | null {
  return withModelFile(target, () => readFileSync(target, "utf8"));
}

/** True for an ordinary file, retrying through the same swap window as readers. */
export function isModelFileSync(target: string): boolean {
  return withModelFile(target, () => true) === true;
}

// Callers resolve the parent first; check the leaf again on each retry before
// reading bytes, including immediately after any stale-aside recovery.
function withModelFile<T>(target: string, load: () => T): T | null {
  let result: T | null = null;
  const read = (): boolean => retryOnMissing(() => {
    const kind = inspectEntry(target, false);
    if (kind === "missing") throw Object.assign(new Error("model not found"), { code: "ENOENT" });
    if (kind === "file") result = load();
  });
  return read() || (recoverStaleModel(target) && read()) ? result : null;
}

/**
 * Temp file holding new content before it is published. Hidden and named
 * `.<file>.tmp-<pid>-<uuid>` so the server's watcher can ignore it.
 */
export function tempPath(target: string): string {
  return join(dirname(target), `.${basename(target)}.tmp-${process.pid}-${randomUUID()}`);
}

/**
 * Where a swap moves the current model while it compares hashes:
 * `.<file>.aside-<pid>-<uuid>`. Kept apart from {@link tempPath} because after
 * a crash the aside file is the last committed content and must be restored,
 * while a temp file holds a write that never published.
 */
export function asidePath(target: string): string {
  return join(dirname(target), `.${basename(target)}.aside-${process.pid}-${randomUUID()}`);
}

/**
 * A swap file older than this was left by a crashed writer: a live swap keeps
 * its files for microseconds.
 */
export const STALE_SWAP_MS = 10_000;
/**
 * Minimum age before a swap file whose writer pid is not running counts as
 * stale. The pid check alone is not enough: the HTTP server can run in a
 * container while the MCP server runs on the host, so a live writer's pid may
 * not exist in this process's pid namespace.
 */
export const DEAD_WRITER_SWAP_MS = 1_000;

/**
 * True when the swap file at `path` was left by a writer that is gone: older
 * than {@link STALE_SWAP_MS}, or older than {@link DEAD_WRITER_SWAP_MS} with no
 * live process under its pid. Age is from ctime, which a rename updates (the
 * mtime of an aside file is the model's own, possibly days old). False when
 * the file no longer exists or the name is not a swap file.
 */
export function isStaleSwapFile(path: string, now = Date.now()): boolean {
  const parsed = parseSwapFileName(basename(path));
  if (!parsed || !isModelFilename(parsed.original)) return false;
  const stats = lstatSync(path, { throwIfNoEntry: false });
  if (!stats?.isFile() || stats.nlink !== 1) return false;
  const age = now - stats.ctimeMs;
  return age > STALE_SWAP_MS || (age > DEAD_WRITER_SWAP_MS && !processAlive(parsed.pid));
}

/**
 * If `target` is missing because a writer crashed with it moved aside, put the
 * stale aside file back. Publishes with `link`, like a swap, so it never
 * replaces a file another writer created meanwhile. True when `target` exists
 * afterwards because of it or of a writer or reader that got there first.
 */
export function recoverStaleModel(target: string, now = Date.now()): boolean {
  return restoreAsides(dirname(target), basename(target), now).length > 0;
}

/**
 * Run {@link recoverStaleModel} for every model in `dir` (not recursive) that
 * a crashed writer left moved aside, so a directory listing taken afterwards
 * includes it. Returns the base names now present again.
 */
export function recoverStaleModels(dir: string, now = Date.now()): string[] {
  return restoreAsides(dir, null, now);
}

function restoreAsides(dir: string, only: string | null, now: number): string[] {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return [];
    throw error;
  }
  const present = new Set(entries);
  const restored: string[] = [];
  for (const entry of entries) {
    const parsed = parseSwapFileName(entry);
    if (parsed?.kind !== "aside" || !isModelFilename(parsed.original) ||
        (only !== null && parsed.original !== only)) continue;
    if (present.has(parsed.original)) continue;
    const aside = join(dir, entry);
    if (!isStaleSwapFile(aside, now)) continue;
    try {
      // false (EEXIST): someone else already put a model back; leave this one.
      if (linkIfAbsent(aside, join(dir, parsed.original))) unlinkIfPresent(aside);
    } catch (error) {
      // Another reader restored and removed this aside file first.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      if (!existsSync(join(dir, parsed.original))) continue;
    }
    present.add(parsed.original);
    restored.push(parsed.original);
  }
  return restored;
}

function unlinkIfPresent(path: string): void {
  try {
    unlinkSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

/** False only when no process has `pid` (in this pid namespace). */
function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/**
 * Backoff (ms) while a file is missing. A swap keeps the file aside for
 * microseconds, but the writer can be descheduled in that window, so allow
 * about half a second before calling the file gone.
 */
const MISSING_BACKOFF_MS = [1, 2, 4, 8, 16, 32, 64, 128, 256];
const sleeper = new Int32Array(new SharedArrayBuffer(4));

// libuv's UV_FS_O_TEMPORARY (_O_TEMPORARY) maps to FILE_FLAG_DELETE_ON_CLOSE.
// Node accepts this flag but does not expose it on fs.constants in Node 22.
const WINDOWS_DELETE_ON_CLOSE = 0x0040;

export class ModelBusyError extends Error {
  override name = "ModelBusyError";
}

/** Move a model aside without another Mechflow writer taking the same inode. */
export function renameModelAsideSync(source: string, staged: string): void {
  withModelNameGuard(source, () => renameSync(source, staged));
}

/** Publish a newly created or moved model without displacing a staged model. */
export function linkModelIfVacantSync(source: string, target: string): boolean {
  return withVacantModelNameSync(target, () => linkIfAbsent(source, target));
}

/** Create an exclusive directory at an approved path, respecting staged models. */
export function createDirectoryIfVacantSync(target: string): boolean {
  return withVacantModelNameSync(target, () => {
    try {
      mkdirSync(target);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw error;
    }
  });
}

/** Create missing parents for an approved path without occupying staged model names. */
export function ensureModelDirectorySync(directory: string): boolean {
  const kind = inspectEntry(directory, false);
  if (kind !== "missing") return kind === "directory";
  const parent = dirname(directory);
  if (parent === directory || !ensureModelDirectorySync(parent)) return false;
  return createDirectoryIfVacantSync(directory) || inspectEntry(directory, false) === "directory";
}

/** Coordinate exclusive publication at names that could hold models.
 * The publisher itself must also refuse to replace an existing entry. */
export function withVacantModelNameSync(target: string, publish: () => boolean): boolean {
  if (!isModelFilename(basename(target))) return publish();
  try {
    return withModelNameGuard(target, () => {
      if (lstatSync(target, { throwIfNoEntry: false })) return false;
      // No new aside can appear until we release the guard. An existing
      // aside may be restored or published meanwhile; link refuses to replace
      // that canonical name. Check aliases using the filesystem's own casing.
      const dir = dirname(target);
      const prefix = `.${basename(target)}`;
      for (const name of readdirSync(dir)) {
        const swap = parseSwapFileName(name);
        if (swap?.kind !== "aside") continue;
        const aside = join(dir, prefix + name.slice(swap.original.length + 1));
        if (lstatSync(aside, { throwIfNoEntry: false })) return false;
      }
      return publish();
    });
  } catch (error) {
    if (error instanceof ModelBusyError) return false;
    throw error;
  }
}

function withModelNameGuard<T>(target: string, action: () => T): T {
  // Windows also needs this to prevent two concurrent renames of the same
  // source reporting success. Reuse the private swap name on both platforms.
  const guard = join(dirname(target), `.${basename(target)}.tmp-0-0`);
  const autoRemove = process.platform === "win32";
  const flags = constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY |
    (autoRemove ? WINDOWS_DELETE_ON_CLOSE : 0);
  let fd: number;
  for (let attempt = 0; ; attempt++) {
    try {
      fd = openSync(guard, flags);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const delay = MISSING_BACKOFF_MS[attempt];
      if (delay === undefined) throw new ModelBusyError("model write in progress");
      Atomics.wait(sleeper, 0, 0, delay);
    }
  }
  try {
    return action();
  } finally {
    try { closeSync(fd); }
    finally { if (!autoRemove) unlinkIfPresent(guard); }
  }
}

/**
 * Run `op`, retrying with backoff while it fails with ENOENT (the file may be
 * moved aside by another writer's swap). False if the file stayed missing.
 */
function retryOnMissing(op: () => void): boolean {
  for (let attempt = 0; ; attempt++) {
    try {
      op();
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const delay = MISSING_BACKOFF_MS[attempt];
      if (delay === undefined) return false;
      Atomics.wait(sleeper, 0, 0, delay);
    }
  }
}

/** Hard-link `source` to `target`; false if `target` already exists. */
function linkIfAbsent(source: string, target: string): boolean {
  try {
    linkSync(source, target);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
}

function conflict(target: string): SwapResult {
  const current = readModelText(target);
  return { ok: false, hash: current === null ? null : hashYaml(current), current };
}
