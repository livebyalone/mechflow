import {
  createReadStream,
  linkSync,
  readdirSync,
  rmdirSync,
  unlinkSync,
} from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, sep } from "node:path";
import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { analyzeModel, parseModelYaml, serializeModelYaml, type Model } from "@mechflow/core";
import { renameDirectoryIfVacant, resolveFolderPath, resolveStaticPath } from "./paths.js";
import { ArchiveError, exportArchive, importArchive, MAX_ARCHIVE_BYTES } from "./archive.js";
import {
  asidePath,
  compareAndSwapFileSync,
  createDirectoryIfVacantSync,
  ensureModelDirectorySync,
  hashYaml,
  hashesMatch,
  isModelFilename,
  linkModelIfVacantSync,
  listModelPaths,
  ModelBusyError,
  modelPathId,
  normalizeModelHash,
  readModelText,
  renameModelAsideSync,
  resolveModelPath,
  resolveRootPath,
  type RootPath,
} from "@mechflow/files";

/**
 * Request handlers for the mechflow server.
 *
 * The router lives in {@link createRequestHandler}; these helpers each own one
 * concern (list / read / write / report / static) and are exported so tests can
 * exercise them directly. Model paths are authorized by @mechflow/files.
 */

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".txt": "text/plain; charset=utf-8",
};

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body, null, 2);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

function sendError(res: ServerResponse, status: number, message: string, code?: string): void {
  sendJson(res, status, { error: message, code });
}

function sendVersionConflict(res: ServerResponse, loaded: string, yaml: string | null, recoveryPath?: string | null): void {
  sendJson(res, 409, {
    code: "VERSION_CONFLICT", conflict: true, loaded, hash: yaml === null ? null : hashYaml(yaml), yaml, recoveryPath,
  });
}

function invalidVersion(res: ServerResponse): void {
  sendError(res, 400, "send either a concrete If-Match hash or (for PUT create) only If-None-Match: *", "INVALID_VERSION");
}

function requireSourceVersion(res: ServerResponse, ifMatch?: string, ifNoneMatch?: string): ifMatch is string {
  if (ifNoneMatch !== undefined || (ifMatch !== undefined && normalizeModelHash(ifMatch) === null)) {
    invalidVersion(res);
    return false;
  }
  if (ifMatch === undefined) {
    sendError(res, 428, "read the source model and send its hash in If-Match", "VERSION_REQUIRED");
    return false;
  }
  return true;
}

const MAX_HTTP_BODY_BYTES = 8 * 1024 * 1024;

class RequestBodyError extends Error {
  constructor(readonly status: 400 | 413, readonly code: string, message: string) { super(message); }
}

async function readBodyBytes(
  req: IncomingMessage, limit: number, overflowCode: string, overflowMessage: string,
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  // Do not destroy the socket when leaving the iterator early: the caller
  // still needs to send a 413 before closing the connection.
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    if (chunk.length > limit - bytes) throw new RequestBodyError(413, overflowCode, overflowMessage);
    bytes += chunk.length;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, bytes);
}

/** Decode once, after counting the original body bytes. Preserve a YAML BOM. */
export async function readBody(req: IncomingMessage): Promise<string> {
  const body = await readBodyBytes(req, MAX_HTTP_BODY_BYTES, "REQUEST_BODY_TOO_LARGE", "request body is too large");
  try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(body); }
  catch { throw new RequestBodyError(400, "INVALID_UTF8", "request body is not valid UTF-8"); }
}

/** Reduce an HTTP header to a single string, or undefined when absent. */
function normalizeHeader(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return value[0];
  return value;
}

/** List every model under `modelsRoot`. */
export function handleListModels(modelsRoot: string, res: ServerResponse): void {
  sendJson(res, 200, listModelPaths(modelsRoot));
}

/** Create a folder (and any missing parents) under the root. 409 when it already exists. */
export function handleCreateFolder(modelsRoot: string, folderPath: string, res: ServerResponse): void {
  const entry = resolveFolderPath(modelsRoot, folderPath);
  if (!entry) return sendError(res, 400, "invalid folder path");
  if (entry.kind === "file") return sendError(res, 409, "a file is in the way", "TARGET_EXISTS");
  if (!ensureModelDirectorySync(dirname(entry.absolute)) || !createDirectoryIfVacantSync(entry.absolute)) {
    return sendError(res, 409, "folder path already exists or is in use", "TARGET_EXISTS");
  }
  sendJson(res, 201, { ok: true, path: entry.path });
}

/** Verify a subtree before moving it, or collect empty directories for removal. */
function folderTree(root: string, entry: RootPath, directoriesOnly: boolean): string[] | null {
  const directories = [entry.absolute];
  const pending = [entry];
  for (let current = pending.pop(); current; current = pending.pop()) {
    for (const name of readdirSync(current.absolute)) {
      if (modelPathId(name) !== name) return null;
      const child = resolveRootPath(root, `${current.path}/${name}`);
      if (!child || child.kind === "missing") return null;
      if (child.kind === "directory") {
        directories.push(child.absolute);
        pending.push(child);
      } else if (directoriesOnly || !isModelFilename(name)) return null;
    }
  }
  return directories;
}

/** Move an allowed folder without replacing an existing destination. */
export function handleRenameFolder(modelsRoot: string, from: string, to: string, res: ServerResponse): void {
  const source = resolveFolderPath(modelsRoot, from);
  if (source?.kind !== "directory") return sendError(res, 404, "folder not found");
  const target = resolveFolderPath(modelsRoot, to);
  if (!target) return sendError(res, 400, "invalid folder path");
  const move = relative(source.absolute, target.absolute);
  if (move === "" || (!isAbsolute(move) && move !== ".." && !move.startsWith(`..${sep}`))) {
    return sendError(res, 400, "a folder cannot move inside itself");
  }
  if (target.kind !== "missing") return sendError(res, 409, "destination already exists", "TARGET_EXISTS");
  if (!folderTree(modelsRoot, source, false)) return sendError(res, 409, "folder contains unsupported entries");
  if (!ensureModelDirectorySync(dirname(target.absolute)) || !renameDirectoryIfVacant(source.absolute, target.absolute)) {
    return sendError(res, 409, "destination already exists", "TARGET_EXISTS");
  }
  sendJson(res, 200, { ok: true, path: target.path });
}

/** Delete a folder that holds no files (empty subfolders go with it). */
export function handleDeleteFolder(modelsRoot: string, folderPath: string, res: ServerResponse): void {
  const entry = resolveFolderPath(modelsRoot, folderPath);
  if (entry?.kind !== "directory") return sendError(res, 404, "folder not found");
  const directories = folderTree(modelsRoot, entry, true);
  if (!directories) return sendError(res, 409, "folder not empty");
  try {
    for (const directory of directories.reverse()) rmdirSync(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOTEMPTY") return sendError(res, 409, "folder not empty");
    throw error;
  }
  sendJson(res, 200, { ok: true });
}

/**
 * Return the YAML text, parsed model, and any validation errors for a model.
 * A 404 is returned only when the file does not exist; a file that fails
 * validation still returns 200 with the errors populated (it is a read).
 */
export function handleGetModel(
  modelsRoot: string,
  modelPath: string,
  res: ServerResponse,
): void {
  const entry = resolveModelPath(modelsRoot, modelPath);
  const yaml = entry?.parentExists ? readModelText(entry.absolute) : null;
  if (yaml === null) return sendError(res, 404, "model not found");
  const result = parseModelYaml(yaml);
  if (result.ok) {
    sendJson(res, 200, { yaml, model: result.model, errors: null, hash: hashYaml(yaml) });
  } else {
    sendJson(res, 200, { yaml, model: null, errors: result.errors, hash: hashYaml(yaml) });
  }
}

/**
 * Validate the model before publishing. PUT is create-only unless the client
 * supplies a concrete If-Match version to compare-and-swap.
 */
export function handlePutModel(
  modelsRoot: string,
  modelPath: string,
  body: string,
  res: ServerResponse,
  ifMatch?: string,
  ifNoneMatch?: string,
): void {
  const entry = resolveModelPath(modelsRoot, modelPath);
  if (!entry) {
    return sendError(res, 400, "invalid model path");
  }
  const result = parseModelYaml(body);
  if (!result.ok) {
    return sendJson(res, 422, { errors: result.errors });
  }
  if ((ifMatch !== undefined && (ifNoneMatch !== undefined || normalizeModelHash(ifMatch) === null)) ||
      (ifNoneMatch !== undefined && ifNoneMatch.trim() !== "*")) {
    return invalidVersion(res);
  }
  const swap = compareAndSwapFileSync(entry.absolute, body, ifMatch ?? null);
  if (!swap.ok) {
    if (ifMatch === undefined) {
      return sendError(res, 409, "model path already exists or is in use; read before updating", "TARGET_EXISTS");
    }
    return sendVersionConflict(res, ifMatch, swap.current);
  }
  sendJson(res, 200, { ok: true, model: result.model, hash: swap.hash });
}

/** Move a model without replacing an existing file or following a path outside the root. */
export function handleRenameModel(
  modelsRoot: string,
  modelPath: string,
  destination: string,
  res: ServerResponse,
  ifMatch?: string,
  ifNoneMatch?: string,
): void {
  const sourceEntry = resolveModelPath(modelsRoot, modelPath);
  if (!sourceEntry?.parentExists) return sendError(res, 404, "model not found");
  const source = sourceEntry.absolute;
  const target = resolveModelPath(modelsRoot, destination);
  if (!target) return sendError(res, 400, "invalid destination path");
  if (relative(source, target.absolute) === "") return sendError(res, 400, "destination matches source");
  if (!target.parentExists) return sendError(res, 400, "destination directory not found");
  const yaml = readModelText(source);
  if (yaml === null) return sendError(res, 404, "model not found");
  if (!requireSourceVersion(res, ifMatch, ifNoneMatch)) return;
  const hash = hashYaml(yaml);
  if (!hashesMatch(hash, ifMatch)) return sendVersionConflict(res, ifMatch, yaml);
  if (target.kind !== "missing") return sendError(res, 409, "destination already exists", "TARGET_EXISTS");
  const staged = stageMatchedModel(source, yaml, ifMatch, res);
  if (staged === null) return;
  let moved: boolean;
  try {
    moved = linkModelIfVacantSync(staged, target.absolute);
  } catch (error) {
    restoreStaged(source, staged);
    throw error;
  }
  if (!moved) {
    const recoveryPath = restoreStaged(source, staged);
    return sendJson(res, 409, { code: "TARGET_EXISTS", error: "destination already exists or is in use", recoveryPath });
  }
  unlinkSync(staged);
  sendJson(res, 200, { ok: true, path: target.path, hash });
}

/** Remove a model only if it matches the client's loaded version. */
export function handleDeleteModel(
  modelsRoot: string,
  modelPath: string,
  res: ServerResponse,
  ifMatch?: string,
  ifNoneMatch?: string,
): void {
  const entry = resolveModelPath(modelsRoot, modelPath);
  if (!entry?.parentExists) return sendError(res, 404, "model not found");
  const source = entry.absolute;
  const yaml = readModelText(source);
  if (yaml === null) return sendError(res, 404, "model not found");
  if (!requireSourceVersion(res, ifMatch, ifNoneMatch)) return;
  if (!hashesMatch(hashYaml(yaml), ifMatch)) return sendVersionConflict(res, ifMatch, yaml);
  const staged = stageMatchedModel(source, yaml, ifMatch, res);
  if (staged === null) return;
  unlinkSync(staged);
  sendJson(res, 200, { ok: true });
}

/** Recheck the bytes after the rename so the source cannot change before commit. */
function stageMatchedModel(source: string, yaml: string, ifMatch: string, res: ServerResponse): string | null {
  let staged: string;
  try {
    staged = stageModel(source);
  } catch (error) {
    if (!(error instanceof ModelBusyError) && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    sendVersionConflict(res, ifMatch, readModelText(source));
    return null;
  }
  if (readModelText(staged) === yaml) return staged;
  const recoveryPath = restoreStaged(source, staged);
  sendVersionConflict(res, ifMatch, readModelText(source), recoveryPath);
  return null;
}

/** Analyze the same bytes whose version is checked, never a second read. */
export function handleReport(
  modelsRoot: string,
  modelPath: string,
  res: ServerResponse,
  ifMatch?: string,
): void {
  if (ifMatch !== undefined && normalizeModelHash(ifMatch) === null) {
    return sendError(res, 400, "If-Match must be a concrete model hash", "INVALID_VERSION");
  }
  const entry = resolveModelPath(modelsRoot, modelPath);
  const yaml = entry?.parentExists ? readModelText(entry.absolute) : null;
  if (yaml === null) return sendError(res, 404, "model not found");
  if (ifMatch !== undefined && !hashesMatch(hashYaml(yaml), ifMatch)) {
    return sendError(res, 412, "model changed before analysis; read it again", "REPORT_VERSION_CHANGED");
  }
  const result = parseModelYaml(yaml);
  if (!result.ok) {
    return sendJson(res, 422, { errors: result.errors });
  }
  const report = analyzeModel(result.model);
  sendJson(res, 200, report);
}

/** Atomically remove the source pathname while retaining its inode for a safe decision. */
export function stageModel(source: string): string {
  const staged = asidePath(source);
  renameModelAsideSync(source, staged);
  return staged;
}

/** Restore a failed move without replacing an intervening writer's model. */
export function restoreStaged(source: string, staged: string): string | null {
  try {
    linkSync(staged, source);
    unlinkSync(staged);
    return null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const recovered = join(dirname(source), `${basename(source, extname(source))}-recovered-${randomUUID()}${extname(source)}`);
    linkSync(staged, recovered);
    unlinkSync(staged);
    return basename(recovered);
  }
}

function serveFile(abs: string, res: ServerResponse): void {
  const type = CONTENT_TYPES[extname(abs)] ?? "application/octet-stream";
  res.writeHead(200, { "content-type": type });
  createReadStream(abs).pipe(res);
}

/**
 * Serve a file from `webDist`, falling back to the SPA entrypoint
 * (`index.html`) for any path that is not a real file.
 */
export function handleStatic(webDist: string, pathname: string, res: ServerResponse): void {
  const entry = resolveStaticPath(webDist, pathname.replace(/^\//, "")) ?? resolveStaticPath(webDist, "index.html");
  if (entry) {
    serveFile(entry, res);
  } else {
    sendError(res, 404, "not found");
  }
}

/**
 * Turn a PUT body into YAML. A body sent as `application/json` is `{ model }`,
 * the same model object GET returns, and is serialized with the core
 * serializer; any other body is YAML text and passes through. Validation
 * happens afterwards in {@link handlePutModel}, so a well-formed JSON body
 * holding an invalid model still 422s.
 */
export function putBodyToYaml(
  body: string,
  contentType: string | undefined,
): { yaml: string } | { error: string } {
  if (!contentType?.toLowerCase().startsWith("application/json")) return { yaml: body };
  let payload: unknown;
  try { payload = JSON.parse(body); } catch {
    return { error: "invalid JSON body" };
  }
  const model = (payload as { model?: unknown } | null)?.model;
  if (typeof model !== "object" || model === null || Array.isArray(model)) {
    return { error: "model required" };
  }
  return { yaml: serializeModelYaml(model as Model) };
}

const API_MODELS_PREFIX = "/api/models/";

/**
 * The router. API routes live under `/api/models` and `/api/folders`; everything else is served
 * as static files from `webDist` with SPA fallback. Unknown methods get 405.
 */
export function createRequestHandler(
  modelsRoot: string,
  webDist: string,
): (req: IncomingMessage, res: ServerResponse) => void | Promise<void> {
  return async (req, res) => {
    try {
      const method = req.method ?? "GET";
      // Keep the raw path until the shared policy sees it: URL parsing would
      // otherwise collapse its dot segments before we can reject them.
      const target = req.url ?? "/";
      const question = target.indexOf("?");
      const rawPath = question === -1 ? target : target.slice(0, question);
      let pathname: string;
      try { pathname = decodeURIComponent(rawPath); }
      catch { return sendError(res, 400, "invalid request path"); }
      const query = new URLSearchParams(question === -1 ? "" : target.slice(question + 1));

      if (pathname === "/api/archive") {
        if (method === "GET") {
          const path = query.get("path") ?? "";
          const kind = query.get("kind");
          if (kind !== "game" && kind !== "folder") return sendError(res, 400, "archive kind required");
          try {
            const zip = exportArchive(modelsRoot, path, kind);
            res.writeHead(200, {
              "content-type": "application/zip",
              "content-disposition": `attachment; filename="${basename(path).replace(/[^a-zA-Z0-9._-]/g, "_")}.zip"`,
              "content-length": zip.byteLength,
            });
            res.end(zip);
          } catch (error) {
            if (error instanceof ArchiveError) return sendError(res, error.status, error.message);
            throw error;
          }
          return;
        }
        if (method === "POST") {
          const body = await readBodyBytes(req, MAX_ARCHIVE_BYTES, "ARCHIVE_UPLOAD_TOO_LARGE", "archive is too large");
          const path = importArchive(modelsRoot, body, query.get("game") ?? undefined);
          sendJson(res, 201, { path });
          return;
        }
        return sendError(res, 405, "method not allowed");
      }

      if (pathname === "/api/models") {
        if (method === "GET") {
          handleListModels(modelsRoot, res);
          return;
        }
        return sendError(res, 405, "method not allowed");
      }

      // POST /api/folders {path} creates; /rename {path, to} renames or
      // moves; /delete {path} deletes an empty folder.
      if (pathname === "/api/folders" || pathname === "/api/folders/rename" || pathname === "/api/folders/delete") {
        if (method !== "POST") return sendError(res, 405, "method not allowed");
        const body = await readBody(req);
        let payload: unknown;
        try { payload = JSON.parse(body); } catch {
          return sendError(res, 400, "invalid JSON body");
        }
        const { path: folder, to } = (payload ?? {}) as { path?: unknown; to?: unknown };
        if (typeof folder !== "string") return sendError(res, 400, "path required");
        if (pathname.endsWith("/rename")) {
          if (typeof to !== "string") return sendError(res, 400, "to required");
          handleRenameFolder(modelsRoot, folder, to, res);
        } else if (pathname.endsWith("/delete")) {
          handleDeleteFolder(modelsRoot, folder, res);
        } else {
          handleCreateFolder(modelsRoot, folder, res);
        }
        return;
      }

      if (pathname.startsWith(API_MODELS_PREFIX)) {
        const rest = pathname.slice(API_MODELS_PREFIX.length);
        if (method === "POST" && rest.endsWith("/rename")) {
          const base = rest.slice(0, -"/rename".length);
          const body = await readBody(req);
          let payload: unknown;
          try { payload = JSON.parse(body); } catch {
            return sendError(res, 400, "invalid JSON body");
          }
          const destination = (payload as { path?: unknown } | null)?.path;
          if (typeof destination !== "string") return sendError(res, 400, "path required");
          handleRenameModel(modelsRoot, base, destination, res,
            normalizeHeader(req.headers["if-match"]), normalizeHeader(req.headers["if-none-match"]));
          return;
        }
        if (method === "GET" && rest.endsWith("/report")) {
          handleReport(modelsRoot, rest.slice(0, -"/report".length), res, normalizeHeader(req.headers["if-match"]));
          return;
        }
        if (rest === "") {
          return sendError(res, 400, "model path required");
        }
        if (method === "GET") {
          handleGetModel(modelsRoot, rest, res);
          return;
        }
        if (method === "PUT") {
          const body = putBodyToYaml(await readBody(req), normalizeHeader(req.headers["content-type"]));
          if ("error" in body) return sendError(res, 400, body.error);
          const ifMatch = normalizeHeader(req.headers["if-match"]);
          handlePutModel(modelsRoot, rest, body.yaml, res, ifMatch, normalizeHeader(req.headers["if-none-match"]));
          return;
        }
        if (method === "DELETE") {
          handleDeleteModel(modelsRoot, rest, res,
            normalizeHeader(req.headers["if-match"]), normalizeHeader(req.headers["if-none-match"]));
          return;
        }
        return sendError(res, 405, "method not allowed");
      }

      handleStatic(webDist, pathname, res);
    } catch (error) {
      if (error instanceof RequestBodyError) {
        if (error.status === 413) res.setHeader("connection", "close");
        return sendError(res, error.status, error.message, error.code);
      }
      if (error instanceof ArchiveError) return sendError(res, error.status, error.message, error.code);
      sendError(res, 500, "internal error");
    }
  };
}
