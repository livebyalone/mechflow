import { lstatSync, mkdirSync, renameSync, rmdirSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { modelPathId, resolveRootPath, withVacantModelNameSync, type RootPath } from "@mechflow/files";

/** Folder-management routes operate only on visible directory names. */
export function folderPathId(input: string): string | null {
  const id = modelPathId(input);
  return id !== null && id.split("/").every((part) => !part.startsWith(".")) ? id : null;
}

export function resolveFolderPath(root: string, input: string): RootPath | null {
  const id = folderPathId(input);
  return id !== null ? resolveRootPath(root, id) : null;
}

/** Publish into a new directory name, never replace an existing empty folder or a staged model. */
export function renameDirectoryIfVacant(source: string, target: string): boolean {
  return withVacantModelNameSync(target, () => {
    if (process.platform === "win32") {
      // Windows' rename will not replace a directory, even an empty one.
      try {
        renameSync(source, target);
        return true;
      } catch (error) {
        if (lstatSync(target, { throwIfNoEntry: false })) return false;
        throw error;
      }
    }
    // POSIX rename may replace an empty directory. Reserve the name first;
    // HTTP folder management is synchronous in the same server process.
    try { mkdirSync(target); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw error;
    }
    try {
      renameSync(source, target);
      return true;
    } catch (error) {
      try { rmdirSync(target); } catch { /* populated while reserved; keep its files */ }
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOTEMPTY" || code === "EEXIST") return false;
      throw error;
    }
  });
}

/** Static assets are served from a separate, operator-controlled build directory. */
export function resolveStaticPath(webDist: string, pathname: string): string | null {
  if (isAbsolute(pathname)) return null;
  const absolute = resolve(webDist, pathname);
  const rel = relative(webDist, absolute);
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
  try {
    return statSync(absolute).isFile() ? absolute : null;
  } catch {
    return null;
  }
}
