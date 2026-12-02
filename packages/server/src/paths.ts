import { statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { modelPathId, resolveRootPath, type RootPath } from "@mechflow/files";

/** Folder-management routes operate only on visible directory names. */
export function folderPathId(input: string): string | null {
  const id = modelPathId(input);
  return id !== null && id.split("/").every((part) => !part.startsWith(".")) ? id : null;
}

export function resolveFolderPath(root: string, input: string): RootPath | null {
  const id = folderPathId(input);
  return id !== null ? resolveRootPath(root, id) : null;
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
