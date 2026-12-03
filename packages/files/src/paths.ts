import { readdirSync } from "node:fs";
import { join } from "node:path";
import { canonicalModelRoot, inspectEntry, isModelFilename, isPortableName, modelPathId, type EntryKind } from "./path-policy.js";
import { recoverStaleModels } from "./swap.js";

export interface RootPath {
  /** Validated root-relative ID, with forward slashes on all hosts. */
  path: string;
  absolute: string;
  kind: EntryKind;
  /** False if one or more parents would need to be created. */
  parentExists: boolean;
}

/** Resolve an existing entry or a safe location for a new entry. No IO beyond metadata. */
export function resolveRootPath(modelsRoot: string, input: string): RootPath | null {
  const path = modelPathId(input);
  if (path === null) return null;
  let absolute = canonicalModelRoot(modelsRoot);
  if (absolute === null) return null;
  const parts = path.split("/");
  for (const [index, part] of parts.entries()) {
    absolute = join(absolute, part);
    const kind = inspectEntry(absolute);
    if (kind === null) return null;
    const leaf = index === parts.length - 1;
    if (kind === "missing") {
      return { path, absolute: join(absolute, ...parts.slice(index + 1)), kind, parentExists: leaf };
    }
    if (leaf) return { path, absolute, kind, parentExists: true };
    if (kind !== "directory") return null;
  }
  return null;
}

/** The same location rules as folders/archives, with model file type validation. */
export function resolveModelPath(modelsRoot: string, input: string): RootPath | null {
  if (!isModelFilename(input.split(/[\\/]/).at(-1)!)) return null;
  const entry = resolveRootPath(modelsRoot, input);
  return entry?.kind === "directory" ? null : entry;
}

/** Share one filesystem walk between HTTP and MCP. Never descend through links. */
export function listModelPaths(modelsRoot: string): { models: string[]; folders: string[] } {
  const models: string[] = [];
  const folders: string[] = [];
  const root = canonicalModelRoot(modelsRoot);
  if (root === null) return { models, folders };
  const pending = [{ directory: root, prefix: "", visible: true }];
  for (let next = pending.pop(); next; next = pending.pop()) {
    const { directory, prefix, visible } = next;
    if (inspectEntry(directory) !== "directory") continue;
    let names: string[];
    try {
      // Normal stale-swap recovery still runs, but only in an approved directory.
      recoverStaleModels(directory);
      names = readdirSync(directory);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!isPortableName(name)) continue;
      const absolute = join(directory, name);
      const id = prefix + name;
      const kind = inspectEntry(absolute);
      if (kind === "directory") {
        const show = visible && !name.startsWith(".");
        if (show) folders.push(id);
        pending.push({ directory: absolute, prefix: `${id}/`, visible: show });
      } else if (kind === "file" && isModelFilename(name)) {
        models.push(id);
      }
    }
  }
  return { models: models.sort(), folders: folders.sort() };
}
