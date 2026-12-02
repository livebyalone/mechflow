import { compareAndSwapFileSync, hashYaml, readModelText, resolveModelPath, writeFileAtomicSync } from "@mechflow/files";

/**
 * Thrown when the shared model file policy does not allow a tool path.
 */
export class PathEscapeError extends Error {
  override name = "PathEscapeError";
}

/** Resolve an allowed model path, or throw a diagnostic without filesystem details. */
export function resolveWithin(root: string, relative: string): string {
  const entry = resolveModelPath(root, relative);
  if (!entry) throw new PathEscapeError("invalid or inaccessible model path");
  return entry.absolute;
}

/** Read a model file's raw YAML text. Throws an ENOENT error if it is missing. */
export function readModelFile(absPath: string): string {
  const text = readModelText(absPath);
  if (text === null) {
    throw Object.assign(new Error("model not found"), { code: "ENOENT" });
  }
  return text;
}

/**
 * Write a model file atomically: write a sibling temp file then rename over the
 * target. A crash mid-write leaves the original file untouched. Unconditional:
 * use {@link updateModelFile} for a read-modify-write.
 */
export function writeModelFileAtomic(absPath: string, content: string): void {
  writeFileAtomicSync(absPath, content);
}

/**
 * Thrown when a model kept changing under {@link updateModelFile} (another
 * writer, such as the browser, saved it on every attempt).
 */
export class ModelConflictError extends Error {
  override name = "ModelConflictError";
  constructor(readonly path: string) {
    super(`model "${path}" kept changing on disk while it was being updated; try again`);
  }
}

/** Client-visible counterpart to errors from filesystem operations. */
export function modelFileError(error: unknown): string {
  if (error instanceof PathEscapeError || error instanceof ModelConflictError) return error.message;
  if ((error as NodeJS.ErrnoException | undefined | null)?.code === "ENOENT") return "model not found";
  return "model file operation failed";
}

/** How many times {@link updateModelFile} re-reads after losing a race. */
export const UPDATE_ATTEMPTS = 5;

/**
 * Read-modify-write a model file without losing a concurrent write: `transform`
 * maps the current text to the new text, which is published only if the file
 * still holds what was read (compare-and-swap). On a lost race the file is
 * re-read and `transform` runs again on the newer text. Returns the written text.
 */
export function updateModelFile(
  absPath: string,
  rel: string,
  transform: (text: string) => string,
): string {
  for (let attempt = 0; attempt < UPDATE_ATTEMPTS; attempt++) {
    const text = readModelFile(absPath);
    const next = transform(text);
    if (compareAndSwapFileSync(absPath, next, hashYaml(text)).ok) return next;
  }
  throw new ModelConflictError(rel);
}
