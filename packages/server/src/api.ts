import {
  createReadStream,
  linkSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmdirSync,
  unlinkSync,
} from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, sep } from "node:path";
import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { analyzeModel, parseModelYaml, serializeModelYaml, type Model } from "@mechflow/core";
import { resolveFolderPath, resolveStaticPath } from "./paths.js";
import { ArchiveError, exportArchive, importArchive, MAX_ARCHIVE_BYTES } from "./archive.js";
import {
  asidePath,
  compareAndSwapFileSync,
  hashYaml,
  hashesMatch,
  isModelFilename,
  listModelPaths,
  modelPathId,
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

function sendError(res: ServerResponse, status: number, message: string): void {
  sendJson(res, status, { error: message });
}

/** Read the full request body as UTF-8 text. */
export function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (chunk) => {
      data += chunk;
    });
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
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
  if (entry.kind === "file") return sendError(res, 409, "a file is in the way");
  if (entry.kind === "directory") return sendError(res, 409, "folder already exists");
  mkdirSync(entry.absolute, { recursive: true });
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
  if (target.kind !== "missing") return sendError(res, 409, "destination already exists");
  if (!folderTree(modelsRoot, source, false)) return sendError(res, 409, "folder contains unsupported entries");
  if (!target.parentExists) mkdirSync(dirname(target.absolute), { recursive: true });
  renameSync(source.absolute, target.absolute);
  sendJson(res, 200, { ok: true, path: target.path });
}

/** Delete a folder that holds no files (empty subfolders go with it). */
export function handleDeleteFolder(modelsRoot: string, folderPath: string, res: ServerResponse): void {
  const entry = resolveFolderPath(modelsRoot, folderPath);
  if (entry?.kind !== "directory") return sendError(res, 404, "folder not found");
  const directories = folderTree(modelsRoot, entry, true);
  if (!directories) return sendError(res, 409, "folder not empty");
  for (const directory of directories.reverse()) rmdirSync(directory);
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
 * Validate a PUT body with `parseModelYaml` and, when valid, write it
 * atomically. Invalid input is rejected with 422 and the validation error list.
 *
 * When `ifMatch` is provided (the hash the client loaded), a file that has
 * changed on disk since that hash is rejected with 409 and the current YAML so
 * the client can offer reload/overwrite instead of clobbering a remote edit.
 * The check and the write are one compare-and-swap ({@link compareAndSwapFileSync}),
 * so a write by another process (the MCP server) cannot slip in between.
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
  const swap = compareAndSwapFileSync(entry.absolute, body, ifNoneMatch === "*" ? null : ifMatch);
  if (!swap.ok) {
    if (ifNoneMatch === "*") return sendError(res, 409, "model already exists");
    return sendJson(res, 409, {
      conflict: true,
      loaded: ifMatch,
      hash: swap.hash,
      yaml: swap.current,
    });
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
): void {
  const sourceEntry = resolveModelPath(modelsRoot, modelPath);
  if (!sourceEntry?.parentExists) return sendError(res, 404, "model not found");
  const source = sourceEntry.absolute;
  const target = resolveModelPath(modelsRoot, destination);
  if (!target) return sendError(res, 400, "invalid destination path");
  if (relative(source, target.absolute) === "") return sendError(res, 400, "destination matches source");
  if (!target.parentExists) return sendError(res, 400, "destination directory not found");
  if (target.kind !== "missing") return sendError(res, 409, "destination already exists");
  const yaml = readModelText(source);
  if (yaml === null) return sendError(res, 404, "model not found");
  if (ifMatch !== undefined && !hashesMatch(hashYaml(yaml), ifMatch)) {
    return sendJson(res, 409, { conflict: true, hash: hashYaml(yaml), yaml });
  }
  const staged = stageModel(source);
  const stagedYaml = readModelText(staged);
  if (stagedYaml !== yaml) {
    return sendJson(res, 409, { conflict: true, recoveryPath: restoreStaged(source, staged) });
  }
  try {
    linkSync(staged, target.absolute);
  } catch (error) {
    const recoveryPath = restoreStaged(source, staged);
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      return sendJson(res, 409, { error: "destination already exists", recoveryPath });
    }
    throw error;
  }
  unlinkSync(staged);
  sendJson(res, 200, { ok: true, path: target.path, hash: hashYaml(yaml) });
}

/** Remove a model, checking the loaded hash when supplied. */
export function handleDeleteModel(
  modelsRoot: string,
  modelPath: string,
  res: ServerResponse,
  ifMatch?: string,
): void {
  const entry = resolveModelPath(modelsRoot, modelPath);
  if (!entry?.parentExists) return sendError(res, 404, "model not found");
  const abs = entry.absolute;
  const yaml = readModelText(abs);
  if (yaml === null) return sendError(res, 404, "model not found");
  if (ifMatch !== undefined && !hashesMatch(hashYaml(yaml), ifMatch)) {
    return sendJson(res, 409, { conflict: true, hash: hashYaml(yaml), yaml });
  }
  const staged = stageModel(abs);
  if (readModelText(staged) !== yaml) {
    return sendJson(res, 409, { conflict: true, recoveryPath: restoreStaged(abs, staged) });
  }
  unlinkSync(staged);
  sendJson(res, 200, { ok: true });
}

/** Analyze a model and return the combined report. */
export function handleReport(
  modelsRoot: string,
  modelPath: string,
  res: ServerResponse,
): void {
  const entry = resolveModelPath(modelsRoot, modelPath);
  const yaml = entry?.parentExists ? readModelText(entry.absolute) : null;
  if (yaml === null) return sendError(res, 404, "model not found");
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

function readArchiveBody(req: IncomingMessage): Promise<Uint8Array | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    req.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes <= MAX_ARCHIVE_BYTES) chunks.push(chunk);
    });
    req.on("end", () => resolve(bytes > MAX_ARCHIVE_BYTES ? null : Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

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
          const body = await readArchiveBody(req);
          if (body === null) return sendError(res, 413, "archive is too large");
          try {
            const path = importArchive(modelsRoot, body, query.get("game") ?? undefined);
            sendJson(res, 201, { path });
          } catch (error) {
            if (error instanceof ArchiveError) return sendError(res, error.status, error.message);
            throw error;
          }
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
        let payload: unknown;
        try { payload = JSON.parse(await readBody(req)); } catch {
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
          let payload: unknown;
          try { payload = JSON.parse(await readBody(req)); } catch {
            return sendError(res, 400, "invalid JSON body");
          }
          const destination = (payload as { path?: unknown } | null)?.path;
          if (typeof destination !== "string") return sendError(res, 400, "path required");
          handleRenameModel(modelsRoot, base, destination, res, normalizeHeader(req.headers["if-match"]));
          return;
        }
        if (method === "GET" && rest.endsWith("/report")) {
          handleReport(modelsRoot, rest.slice(0, -"/report".length), res);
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
          handleDeleteModel(modelsRoot, rest, res, normalizeHeader(req.headers["if-match"]));
          return;
        }
        return sendError(res, 405, "method not allowed");
      }

      handleStatic(webDist, pathname, res);
    } catch {
      sendError(res, 500, "internal error");
    }
  };
}
