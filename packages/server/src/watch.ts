import { relative, sep } from "node:path";
import { watch as chokidarWatch, type FSWatcher } from "chokidar";
import { canonicalModelRoot, hashYaml, modelPathId, readModelText, resolveModelPath, resolveRootPath } from "@mechflow/files";

/**
 * File watching for the models directory.
 *
 * Wraps chokidar to produce a small, coalesced stream of model events:
 * - `model-changed` after a 100 ms debounce (rapid writes collapse to one),
 * - `model-removed` when a file is deleted.
 *
 * Swap files (`.<name>.tmp-<pid>-<uuid>`, `.<name>.aside-<pid>-<uuid>`) are
 * ignored so a PUT never surfaces as a spurious change.
 */

export type ModelWatchEvent =
  | { type: "model-changed"; path: string; hash: string }
  | { type: "model-removed"; path: string };

export interface WatcherHandle {
  close(): void;
  /** Resolves once the initial scan completes, so callers can write after
   * watching starts without the new file being treated as pre-existing. */
  ready: Promise<void>;
}

/** Debounce window for coalescing rapid writes to the same model. */
export const DEBOUNCE_MS = 100;

/**
 * Watch `modelsRoot`, invoking `onChange` once per debounced change/removal
 * with the model's repo-relative path. Returns a handle whose `close` stops
 * watching and clears pending timers.
 */
export function createWatcher(
  modelsRoot: string,
  onChange: (event: ModelWatchEvent) => void,
): WatcherHandle {
  const root = canonicalModelRoot(modelsRoot);
  if (!root) return { ready: Promise.resolve(), close: () => undefined };
  const timers = new Map<string, ReturnType<typeof setTimeout>>();

  const schedule = (absolute: string): void => {
    const rel = relative(root, absolute);
    const id = rel.split(sep).join("/");
    if (modelPathId(id) !== id || !resolveModelPath(root, id)) return;
    const existing = timers.get(rel);
    if (existing) clearTimeout(existing);
    timers.set(
      rel,
      setTimeout(() => {
        timers.delete(rel);
        emit(rel);
      }, DEBOUNCE_MS),
    );
  };

  const emit = (rel: string): void => {
    const entry = resolveModelPath(root, rel);
    if (!entry) return;
    const yaml = entry.parentExists ? readModelText(entry.absolute) : null;
    if (yaml !== null) {
      onChange({ type: "model-changed", path: rel, hash: hashYaml(yaml) });
    } else {
      onChange({ type: "model-removed", path: rel });
    }
  };

  const watcher: FSWatcher = chokidarWatch(root, {
    ignoreInitial: true,
    followSymlinks: false,
    ignored: (p: string) => {
      const id = relative(root, p).split(sep).join("/");
      return id !== "" && (modelPathId(id) !== id || !resolveRootPath(root, id));
    },
  });

  // Resolve once the initial scan finishes so callers can write a file after
  // watching starts without it being swallowed as a pre-existing entry.
  const ready = new Promise<void>((resolve) => {
    watcher.once("ready", () => resolve());
  });

  watcher.on("add", schedule);
  watcher.on("change", schedule);
  // Debounced like the others: a compare-and-swap write (`@mechflow/files`)
  // moves the file aside for an instant, so an unlink is often followed at
  // once by the new file. `emit` decides changed vs removed when it fires.
  watcher.on("unlink", schedule);

  return {
    ready,
    close: () => {
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      watcher.close();
    },
  };
}
