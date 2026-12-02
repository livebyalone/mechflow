import { compareAndSwapFileSync, hashYaml, normalizeModelHash, readModelText, resolveModelPath } from "@mechflow/files";

/** Thrown when the shared model file policy does not allow a tool path. */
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
  if (text === null) throw Object.assign(new Error("model not found"), { code: "ENOENT" });
  return text;
}

export class ModelWriteError extends Error {
  override name = "ModelWriteError";
  constructor(
    readonly code: "VERSION_REQUIRED" | "INVALID_VERSION" | "VERSION_CONFLICT" | "TARGET_EXISTS" | "MODEL_NOT_FOUND",
    message: string,
    readonly hash?: string | null,
  ) { super(message); }
}

/** Client-visible counterpart to errors from filesystem operations. */
export function modelFileError(error: unknown): string {
  if (error instanceof PathEscapeError) return error.message;
  if ((error as NodeJS.ErrnoException | undefined | null)?.code === "ENOENT") return "model not found";
  return "model file operation failed";
}

function concreteVersion(expectedHash: string): string {
  const version = normalizeModelHash(expectedHash);
  if (version === null) throw new ModelWriteError("INVALID_VERSION", "expectedHash must be a concrete content hash from read_model");
  return version;
}

function versionConflict(hash: string | null): ModelWriteError {
  return new ModelWriteError("VERSION_CONFLICT", "model changed or is no longer available; re-read it and review the change before retrying", hash);
}

/** Omit the expected hash only for an exclusive creation. */
export function writeModelFile(absPath: string, content: string, expectedHash: string | undefined): string {
  const version = expectedHash === undefined ? null : concreteVersion(expectedHash);
  const swap = compareAndSwapFileSync(absPath, content, version);
  if (swap.ok) return swap.hash;
  if (version !== null) throw versionConflict(swap.hash);
  throw new ModelWriteError("TARGET_EXISTS", "model already exists or is in use; read it before updating");
}

/** Transform only the bytes the caller reviewed and never reapply after a conflict. */
export function updateModelFile(
  absPath: string,
  expectedHash: string | undefined,
  transform: (text: string) => string,
): { serialized: string; hash: string } {
  if (expectedHash === undefined) {
    throw new ModelWriteError("VERSION_REQUIRED", "read the model and send its hash in expectedHash");
  }
  const version = concreteVersion(expectedHash);
  const text = readModelText(absPath);
  if (text === null) throw new ModelWriteError("MODEL_NOT_FOUND", "model not found");
  const hash = hashYaml(text);
  if (hash !== version) throw versionConflict(hash);
  const serialized = transform(text);
  return { serialized, hash: writeModelFile(absPath, serialized, version) };
}
