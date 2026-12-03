import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { request as httpRequest, type ServerResponse } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, PACKAGE } from "../src/index.js";
import {
  handleCreateFolder,
  handleDeleteModel,
  handleGetModel,
  handleListModels,
  handlePutModel,
  handleRenameFolder,
  handleRenameModel,
  handleReport,
  restoreStaged,
  stageModel,
} from "../src/api.js";
import { hashYaml, listModelPaths, resolveModelPath } from "@mechflow/files";

const VALID_MODEL = `version: 1
name: Test Model
properties: []
subsystems:
  - id: core
    name: Core
    tier: core
nodes:
  - id: a
    kind: pool
    name: A
    subsystem: core
    start: 1
  - id: b
    kind: pool
    name: B
    subsystem: core
    start: 0
edges:
  - id: a_to_b
    kind: flow
    from: a
    to: b
    rate: "1"
noInteraction: []
invariants: []
`;

// Edge references a node that does not exist -> validation error.
const INVALID_MODEL = `version: 1
name: Bad Model
properties: []
subsystems: []
nodes:
  - id: a
    kind: pool
    name: A
    start: 1
edges:
  - id: e
    kind: flow
    from: a
    to: missing
noInteraction: []
invariants: []
`;

let modelsRoot: string;
let webDist: string;
let server: ReturnType<typeof createServer>;
let base: string;

beforeAll(async () => {
  modelsRoot = mkdtempSync(join(tmpdir(), "mechflow-models-"));
  webDist = mkdtempSync(join(tmpdir(), "mechflow-web-"));
  mkdirSync(join(modelsRoot, "sub"), { recursive: true });
  writeFileSync(join(modelsRoot, "valid.yaml"), VALID_MODEL);
  writeFileSync(join(modelsRoot, "invalid.yaml"), INVALID_MODEL);
  writeFileSync(join(modelsRoot, "sub", "nested.yaml"), VALID_MODEL);

  writeFileSync(join(webDist, "index.html"), "<!doctype html><html><body>mechflow</body></html>");
  mkdirSync(join(webDist, "assets"), { recursive: true });
  writeFileSync(join(webDist, "assets", "app.js"), "console.log('mechflow');");

  server = createServer({ modelsRoot, webDist });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  base = `http://127.0.0.1:${port}`;
});

afterAll(() => {
  server.close();
  rmSync(modelsRoot, { recursive: true, force: true });
  rmSync(webDist, { recursive: true, force: true });
});

/** Minimal ServerResponse capture for calling handlers directly. */
function captureRes() {
  let status = 0;
  let body = "";
  const res = {
    writeHead(code: number) {
      status = code;
    },
    end(payload: string) {
      body = payload;
    },
  } as unknown as ServerResponse;
  return { res, getStatus: () => status, getBody: () => body };
}

async function request(
  method: string,
  path: string,
  body?: string,
): Promise<{ status: number; body: string; json: unknown }> {
  const res = await fetch(base + path, {
    method,
    body: body === undefined ? undefined : body,
    headers: body === undefined ? undefined : { "content-type": "text/plain" },
  });
  const text = await res.text();
  let json: unknown = undefined;
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch {
    json = undefined;
  }
  return { status: res.status, body: text, json };
}

describe("HTTP request body budget", () => {
  function requestChunks(method: string, path: string, chunks: Buffer[]): Promise<{ status: number; text: string }> {
    return new Promise((resolve, reject) => {
      const req = httpRequest(base + path, { method }, (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => { text += chunk; });
        res.on("end", () => resolve({ status: res.statusCode!, text }));
        res.on("error", reject);
      });
      req.on("error", reject);
      for (const chunk of chunks) req.write(chunk);
      req.end();
    });
  }

  it("keeps CRLF and multibyte YAML text across raw body chunks", async () => {
    const yaml = VALID_MODEL.replace("Test Model", "库存").replace(/\r?\n/g, "\r\n");
    const bytes = Buffer.from(yaml);
    const split = bytes.indexOf(Buffer.from("库")) + 1;
    const file = join(modelsRoot, "chunked.yaml");
    try {
      const res = await requestChunks("PUT", "/api/models/chunked.yaml", [bytes.subarray(0, split), bytes.subarray(split)]);
      expect(res.status).toBe(200);
      expect(readFileSync(file)).toEqual(bytes);
    } finally { rmSync(file, { force: true }); }
  });

  it("keeps a multibyte JSON folder path across raw body chunks", async () => {
    const path = "chunked-json/库存";
    const bytes = Buffer.from(JSON.stringify({ path }));
    const split = bytes.indexOf(Buffer.from("库")) + 1;
    try {
      const res = await requestChunks("POST", "/api/folders", [bytes.subarray(0, split), bytes.subarray(split)]);
      expect(res.status).toBe(201);
      expect(JSON.parse(res.text)).toMatchObject({ path });
      expect(existsSync(join(modelsRoot, path))).toBe(true);
    } finally { rmSync(join(modelsRoot, "chunked-json"), { recursive: true, force: true }); }
  });

  it("rejects invalid UTF-8 without creating the model", async () => {
    const raw = Buffer.concat([Buffer.from(VALID_MODEL + "# "), Buffer.from([0xff])]);
    const res = await fetch(base + "/api/models/invalid-utf8.yaml", { method: "PUT", body: new Uint8Array(raw) });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: "INVALID_UTF8" });
    expect(existsSync(join(modelsRoot, "invalid-utf8.yaml"))).toBe(false);
  });

  it("allows exactly 8 MiB of chunked JSON bytes and refuses one more before mutating", async () => {
    const max = 8 * 1024 * 1024;
    const payload = Buffer.alloc(max + 1, " ");
    const postFolder = (path: string, size: number) => {
      const prefix = payload.write(JSON.stringify({ path, note: "库存" }));
      return requestChunks("POST", "/api/folders", [payload.subarray(0, prefix), payload.subarray(prefix, size)]);
    };
    try {
      expect((await postFolder("BodyLimit", max)).status).toBe(201);
      const res = await postFolder("OverLimit", max + 1);
      expect(res.status).toBe(413);
      expect(JSON.parse(res.text)).toMatchObject({ code: "REQUEST_BODY_TOO_LARGE" });
      expect(res.text).not.toContain("OverLimit");
      expect(existsSync(join(modelsRoot, "OverLimit"))).toBe(false);
    } finally {
      for (const dir of ["BodyLimit", "OverLimit"]) rmSync(join(modelsRoot, dir), { recursive: true, force: true });
    }
  });
});

describe("package", () => {
  it("exposes its package name", () => {
    expect(PACKAGE).toBe("@mechflow/server");
  });
});

describe("path helpers", () => {
  it("rejects traversal and absolute paths", () => {
    expect(resolveModelPath("/root/models", "../package.json")).toBeNull();
    expect(resolveModelPath("/root/models", "..")).toBeNull();
    expect(resolveModelPath("/root/models", "/etc/passwd")).toBeNull();
  });

  it("resolves a normal relative path inside the root", () => {
    const abs = resolveModelPath(modelsRoot, "sub/nested.yaml");
    expect(abs).toMatchObject({ path: "sub/nested.yaml", kind: "file" });
  });

  it("lists models recursively and sorted", () => {
    expect(listModelPaths(modelsRoot).models).toEqual([
      "invalid.yaml",
      "sub/nested.yaml",
      "valid.yaml",
    ]);
  });

  it("returns an empty list for a missing root", () => {
    expect(listModelPaths(join(modelsRoot, "does-not-exist"))).toEqual({ models: [], folders: [] });
  });
});

describe("GET /api/models", () => {
  it("lists every model", async () => {
    const { status, json } = await request("GET", "/api/models");
    expect(status).toBe(200);
    expect(json).toEqual({
      models: ["invalid.yaml", "sub/nested.yaml", "valid.yaml"],
      folders: ["sub"],
    });
  });

  it("rejects non-GET methods", async () => {
    const { status } = await request("POST", "/api/models");
    expect(status).toBe(405);
  });
});

describe("GET /api/models/<path>", () => {
  it("returns yaml, parsed model, and no errors for a valid model", async () => {
    const { status, json } = await request("GET", "/api/models/valid.yaml");
    expect(status).toBe(200);
    expect(json).toMatchObject({
      model: { name: "Test Model" },
      errors: null,
    });
    expect(typeof (json as { yaml: string }).yaml).toBe("string");
  });

  it("returns the validation errors for an invalid model (still 200)", async () => {
    const { status, json } = await request("GET", "/api/models/invalid.yaml");
    expect(status).toBe(200);
    expect((json as { errors: unknown[] }).errors).toHaveLength(1);
    expect((json as { model: null }).model).toBeNull();
  });

  it("reads legacy stock errors and the exact original YAML without rewriting it", async () => {
    const path = "/api/models/legacy-stock.yaml";
    const file = join(modelsRoot, "legacy-stock.yaml");
    const yaml = ("# keep this comment\n" + VALID_MODEL.replace("start: 1", "start: 0.5"))
      .replace(/\r?\n/g, "\r\n");
    writeFileSync(file, yaml);
    const { status, json } = await request("GET", path);
    expect(status).toBe(200);
    expect(json).toMatchObject({ yaml, model: null, errors: [{ path: "nodes.0.start" }] });
    expect((await request("PUT", path, yaml)).status).toBe(422);
    expect(readFileSync(file, "utf8")).toBe(yaml);
  });

  it("404s a missing model", async () => {
    const { status } = await request("GET", "/api/models/nope.yaml");
    expect(status).toBe(404);
  });

  it("blocks path traversal", async () => {
    const { body } = await request("GET", "/api/models/..%2f..%2fpackage.json");
    expect(body).not.toContain("@mechflow/mechflow");
  });
});

describe("PUT /api/models/<path>", () => {
  it("writes a valid model atomically and it is retrievable", async () => {
    const put = await request("PUT", "/api/models/new.yaml", VALID_MODEL);
    expect(put.status).toBe(200);
    expect((put.json as { ok: boolean }).ok).toBe(true);

    // The file exists on disk with the exact body we wrote.
    const onDisk = readFileSync(join(modelsRoot, "new.yaml"), "utf8");
    expect(onDisk).toBe(VALID_MODEL);

    const get = await request("GET", "/api/models/new.yaml");
    expect(get.json).toMatchObject({ model: { name: "Test Model" } });
  });

  it("rejects an invalid model with 422 and the error list", async () => {
    const { status, json } = await request("PUT", "/api/models/bad.yaml", INVALID_MODEL);
    expect(status).toBe(422);
    expect((json as { errors: unknown[] }).errors).toHaveLength(1);
    // Nothing was written for the rejected model.
    expect(existsSync(join(modelsRoot, "bad.yaml"))).toBe(false);
  });

  it("rejects a traversal path with 400", () => {
    const captured = captureRes();
    handlePutModel(modelsRoot, "../escape.yaml", VALID_MODEL, captured.res);
    expect(captured.getStatus()).toBe(400);
    expect(existsSync(join(modelsRoot, "escape.yaml"))).toBe(false);
  });
});

describe("model management API", () => {
  it("publishes a create exclusively and preserves an intervening source replacement", () => {
    const target = join(modelsRoot, "exclusive.yaml");
    writeFileSync(target, "existing contents");
    const captured = captureRes();
    handlePutModel(modelsRoot, "exclusive.yaml", VALID_MODEL, captured.res, undefined, "*");
    expect(captured.getStatus()).toBe(409);
    expect(readFileSync(target, "utf8")).toBe("existing contents");

    const source = join(modelsRoot, "racy.yaml");
    writeFileSync(source, "original contents");
    const staged = stageModel(source);
    writeFileSync(source, "replacement contents");
    const recovered = restoreStaged(source, staged);
    expect(readFileSync(source, "utf8")).toBe("replacement contents");
    expect(recovered).toBeTruthy();
    expect(readFileSync(join(modelsRoot, recovered!), "utf8")).toBe("original contents");
  });
  it("creates only when absent, renames, and deletes a model through HTTP", async () => {
    const create = await fetch(`${base}/api/models/managed.yaml`, {
      method: "PUT", headers: { "if-none-match": "*" }, body: VALID_MODEL,
    });
    expect(create.status).toBe(200);
    const duplicate = await fetch(`${base}/api/models/managed.yaml`, {
      method: "PUT", headers: { "if-none-match": "*" }, body: VALID_MODEL.replace("Test Model", "Overwrite"),
    });
    expect(duplicate.status).toBe(409);
    expect(readFileSync(join(modelsRoot, "managed.yaml"), "utf8")).toBe(VALID_MODEL);

    const opened = await (await fetch(`${base}/api/models/managed.yaml`)).json() as { hash: string };
    const rename = await fetch(`${base}/api/models/managed.yaml/rename`, {
      method: "POST", headers: { "content-type": "application/json", "if-match": opened.hash },
      body: JSON.stringify({ path: "renamed.yaml" }),
    });
    expect(rename.status).toBe(200);
    expect(existsSync(join(modelsRoot, "managed.yaml"))).toBe(false);
    expect(readFileSync(join(modelsRoot, "renamed.yaml"), "utf8")).toBe(VALID_MODEL);

    const staleDelete = await fetch(`${base}/api/models/renamed.yaml`, {
      method: "DELETE", headers: { "if-match": "0".repeat(40) },
    });
    expect(staleDelete.status).toBe(409);
    expect(existsSync(join(modelsRoot, "renamed.yaml"))).toBe(true);
    const deleted = await fetch(`${base}/api/models/renamed.yaml`, {
      method: "DELETE", headers: { "if-match": opened.hash },
    });
    expect(deleted.status).toBe(200);
    expect(existsSync(join(modelsRoot, "renamed.yaml"))).toBe(false);
  });

  it("requires the source version for move and delete and refuses stale operations", async () => {
    const url = `${base}/api/models/valid.yaml`;
    const move = (headers: Record<string, string> = {}) => fetch(`${url}/rename`, {
      method: "POST", headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({ path: "not-moved.yaml" }),
    });
    const remove = (headers?: Record<string, string>) => fetch(url, { method: "DELETE", headers });
    const source = join(modelsRoot, "valid.yaml");
    const before = readFileSync(source);
    for (const mutate of [move, remove]) {
      const missing = await mutate();
      expect(missing.status).toBe(428);
      expect(await missing.json()).toMatchObject({ code: "VERSION_REQUIRED" });
      const wildcard = await mutate({ "if-match": "*" });
      expect(wildcard.status).toBe(400);
      expect(await wildcard.json()).toMatchObject({ code: "INVALID_VERSION" });
      const stale = await mutate({ "if-match": "0".repeat(40) });
      expect(stale.status).toBe(409);
      expect(await stale.json()).toMatchObject({ code: "VERSION_CONFLICT", yaml: before.toString("utf8") });
    }
    expect(readFileSync(source)).toEqual(before);
    expect(existsSync(join(modelsRoot, "not-moved.yaml"))).toBe(false);
  });

  it("rejects rename collisions, traversal, and invalid destinations", async () => {
    const url = `${base}/api/models/valid.yaml`;
    const { hash } = await (await fetch(url)).json() as { hash: string };
    const target = join(modelsRoot, "sub", "nested.yaml");
    const before = readFileSync(target);
    const post = (path: string) => fetch(`${url}/rename`, {
      method: "POST", headers: { "content-type": "application/json", "if-match": hash },
      body: JSON.stringify({ path }),
    });
    const collision = await post("sub/nested.yaml");
    expect(collision.status).toBe(409);
    expect(await collision.json()).toMatchObject({ code: "TARGET_EXISTS" });
    expect((await post("../escape.yaml")).status).toBe(400);
    expect((await post("bad.txt")).status).toBe(400);
    expect(readFileSync(target)).toEqual(before);
    expect(existsSync(join(modelsRoot, "valid.yaml"))).toBe(true);
  });

  it.each(["create", "move"])("does not %s a folder onto a staged model name", (action) => {
    const root = mkdtempSync(join(tmpdir(), "mechflow-folder-collision-"));
    try {
      const target = join(root, "occupied.yaml");
      writeFileSync(target, VALID_MODEL);
      const staged = stageModel(target);
      const response = captureRes();
      if (action === "create") handleCreateFolder(root, "occupied.yaml", response.res);
      else {
        mkdirSync(join(root, "origin"));
        handleRenameFolder(root, "origin", "occupied.yaml", response.res);
        expect(existsSync(join(root, "origin"))).toBe(true);
      }
      expect(response.getStatus()).toBe(409);
      expect(JSON.parse(response.getBody())).toMatchObject({ code: "TARGET_EXISTS" });
      expect(existsSync(target)).toBe(false);
      expect(readFileSync(staged)).toEqual(Buffer.from(VALID_MODEL));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not move onto a temporarily staged destination", () => {
    const source = join(modelsRoot, "move-source.yaml");
    const destination = join(modelsRoot, "move-destination.yaml");
    writeFileSync(source, VALID_MODEL);
    writeFileSync(destination, "destination bytes\n");
    const staged = stageModel(destination);
    try {
      const response = captureRes();
      const hash = hashYaml(VALID_MODEL);
      handleRenameModel(modelsRoot, "move-source.yaml", "move-destination.yaml", response.res, hash);
      expect(response.getStatus()).toBe(409);
      expect(JSON.parse(response.getBody())).toMatchObject({ code: "TARGET_EXISTS" });
      expect(readFileSync(source)).toEqual(Buffer.from(VALID_MODEL));
      expect(readFileSync(staged)).toEqual(Buffer.from("destination bytes\n"));
      expect(existsSync(destination)).toBe(false);
    } finally {
      restoreStaged(destination, staged);
    }
  });
});

describe("model path policy across handlers", () => {
  it("returns the same nested ID that it accepts for reading", async () => {
    const folder = join(modelsRoot, "经济 模型");
    mkdirSync(folder);
    try {
      const id = "经济 模型/库存.YML";
      const url = `/api/models/${id.split("/").map(encodeURIComponent).join("/")}`;
      expect((await request("PUT", url, VALID_MODEL)).status).toBe(200);
      expect((await request("GET", "/api/models")).json).toMatchObject({ models: expect.arrayContaining([id]) });
      expect((await request("GET", url)).json).toMatchObject({ yaml: VALID_MODEL });
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it("keeps unapproved entries out of lists, reads, reports and mutations", () => {
    const folder = join(modelsRoot, "managed-policy");
    const project = join(folder, "project");
    const model = join(project, "model.yaml");
    mkdirSync(project, { recursive: true });
    try {
      writeFileSync(model, VALID_MODEL);
      writeFileSync(join(folder, "notes.txt"), VALID_MODEL);
      symlinkSync(project, join(folder, "shortcut"), process.platform === "win32" ? "junction" : "dir");
      const alias = "managed-policy/shortcut/model.yaml";
      const list = captureRes();
      handleListModels(modelsRoot, list.res);
      expect((JSON.parse(list.getBody()) as { models: string[] }).models.filter((id) => id.startsWith("managed-policy/")))
        .toEqual(["managed-policy/project/model.yaml"]);
      const get = captureRes();
      handleGetModel(modelsRoot, alias, get.res);
      expect(get.getStatus()).toBe(404);
      expect(JSON.parse(get.getBody())).toEqual({ error: "model not found" });
      const report = captureRes();
      handleReport(modelsRoot, alias, report.res);
      expect(report.getStatus()).toBe(404);
      const put = captureRes();
      handlePutModel(modelsRoot, alias, VALID_MODEL.replace("Test Model", "Changed"), put.res);
      expect(put.getStatus()).toBe(400);
      const move = captureRes();
      handleRenameModel(modelsRoot, "managed-policy/project/model.yaml", "managed-policy/shortcut/new.yaml", move.res);
      expect(move.getStatus()).toBe(400);
      const del = captureRes();
      handleDeleteModel(modelsRoot, alias, del.res);
      expect(del.getStatus()).toBe(404);
      const notes = captureRes();
      handleGetModel(modelsRoot, "managed-policy/notes.txt", notes.res);
      expect(notes.getStatus()).toBe(404);
      expect(readFileSync(model, "utf8")).toBe(VALID_MODEL);
      expect(existsSync(join(project, "new.yaml"))).toBe(false);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });
});

describe("GET /api/models/<path>/report", () => {
  it("returns the analysis report for a valid model", async () => {
    const { status, json } = await request("GET", "/api/models/valid.yaml/report");
    expect(status).toBe(200);
    const report = json as {
      modelName: string;
      generatedFrom: string;
      summary: { errors: number; warnings: number; infos: number };
    };
    expect(report.modelName).toBe("Test Model");
    expect(report.generatedFrom).toMatch(/^[0-9a-f]{8}$/);
    expect(report.summary).toMatchObject({ errors: 0, warnings: 0, infos: 0 });
  });

  it("only returns a version-conditioned report for the requested YAML snapshot", async () => {
    const path = "/api/models/report-version.yaml";
    const file = join(modelsRoot, "report-version.yaml");
    const reportAt = (hash: string) => fetch(`${base}${path}/report`, {
      headers: { "if-match": `"${hash}"` },
    });
    writeFileSync(file, VALID_MODEL);
    try {
      const first = await (await fetch(base + path)).json();
      const report = await reportAt(first.hash);
      expect(report.status).toBe(200);
      expect(await report.json()).toMatchObject({ modelName: "Test Model" });
      writeFileSync(file, VALID_MODEL.replace("Test Model", "New version"));
      const stale = await reportAt(first.hash);
      expect(stale.status).toBe(412);
      expect(await stale.json()).toMatchObject({ code: "REPORT_VERSION_CHANGED" });
      const latest = await (await fetch(base + path)).json();
      expect(await (await reportAt(latest.hash)).json()).toMatchObject({ modelName: "New version" });
    } finally { rmSync(file, { force: true }); }
  });

  it("422s an invalid model", async () => {
    const { status, json } = await request("GET", "/api/models/invalid.yaml/report");
    expect(status).toBe(422);
    expect((json as { errors: unknown[] }).errors).toHaveLength(1);
  });
});

describe("POST /api/folders", () => {
  const post = async (body: unknown) => {
    const res = await fetch(`${base}/api/folders`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as unknown };
  };

  it("creates a nested folder, missing parents included, and lists it while empty", async () => {
    expect(await post({ path: "GameA/Economy" })).toEqual({ status: 201, json: { ok: true, path: "GameA/Economy" } });
    const { json } = await request("GET", "/api/models");
    expect((json as { folders: string[] }).folders).toEqual(expect.arrayContaining(["GameA", "GameA/Economy"]));
  });

  it("keeps same-named models in different games apart", async () => {
    await post({ path: "GameB/Economy" });
    const put = (path: string) => fetch(`${base}/api/models/${path}`, {
      method: "PUT", headers: { "content-type": "text/plain", "if-none-match": "*" }, body: VALID_MODEL,
    });
    expect((await put("GameA/Economy/graph.yaml")).status).toBe(200);
    expect((await put("GameB/Economy/graph.yaml")).status).toBe(200);
    const { json } = await request("GET", "/api/models");
    expect((json as { models: string[] }).models).toEqual(
      expect.arrayContaining(["GameA/Economy/graph.yaml", "GameB/Economy/graph.yaml"]),
    );
  });

  it("rejects a folder that exists, escapes the root, or is hidden", async () => {
    expect((await post({ path: "sub" })).status).toBe(409);
    expect((await post({ path: "sub/nested.yaml" })).status).toBe(409);
    expect((await post({ path: "../outside" })).status).toBe(400);
    expect((await post({ path: "GameA/.secret" })).status).toBe(400);
    expect((await post({ path: "" })).status).toBe(400);
    expect((await post({})).status).toBe(400);
  });

  it("refuses to create a folder through a symlink that leaves the root", async () => {
    const outside = mkdtempSync(join(tmpdir(), "mechflow-outside-"));
    const escape = join(modelsRoot, "escape");
    try {
      symlinkSync(outside, escape, process.platform === "win32" ? "junction" : "dir");
      expect((await post({ path: "escape/inner" })).status).toBe(400);
      expect(existsSync(join(outside, "inner"))).toBe(false);
    } finally {
      rmSync(escape, { force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe("POST /api/folders/rename and /delete", () => {
  const post = async (route: string, body: unknown) => {
    const res = await fetch(`${base}/api/folders${route}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as unknown };
  };
  const models = async () => ((await request("GET", "/api/models")).json as { models: string[]; folders: string[] });

  beforeAll(() => {
    mkdirSync(join(modelsRoot, "Move", "Old", "Deep"), { recursive: true });
    writeFileSync(join(modelsRoot, "Move", "Old", "m.yaml"), VALID_MODEL);
    mkdirSync(join(modelsRoot, "Move", "Taken"), { recursive: true });
    mkdirSync(join(modelsRoot, "Hollow", "Inner"), { recursive: true });
  });

  it("renames a folder with its models, and moves one into a new parent", async () => {
    expect(await post("/rename", { path: "Move/Old", to: "Move/New" })).toEqual({ status: 200, json: { ok: true, path: "Move/New" } });
    expect((await models()).models).toContain("Move/New/m.yaml");
    expect((await post("/rename", { path: "Move/New", to: "Elsewhere/Sub/New" })).status).toBe(200);
    const after = await models();
    expect(after.models).toContain("Elsewhere/Sub/New/m.yaml");
    expect(after.folders).toEqual(expect.arrayContaining(["Elsewhere/Sub/New/Deep"]));
  });

  it("refuses a rename onto an existing path, into itself, out of the root, or of a missing folder", async () => {
    expect((await post("/rename", { path: "Elsewhere", to: "Move/Taken" })).status).toBe(409);
    expect((await post("/rename", { path: "Elsewhere", to: "Elsewhere/Sub/Inside" })).status).toBe(400);
    expect((await post("/rename", { path: "Elsewhere", to: "../out" })).status).toBe(400);
    expect((await post("/rename", { path: "Nope", to: "Fine" })).status).toBe(404);
    expect((await post("/rename", { path: "valid.yaml", to: "Fine" })).status).toBe(404);
    expect((await post("/rename", { path: "Elsewhere" })).status).toBe(400);
  });

  it("deletes a folder holding only empty folders, and refuses one with files", async () => {
    expect((await post("/delete", { path: "Elsewhere" })).status).toBe(409);
    expect(existsSync(join(modelsRoot, "Elsewhere", "Sub", "New", "m.yaml"))).toBe(true);
    expect(await post("/delete", { path: "Hollow" })).toEqual({ status: 200, json: { ok: true } });
    expect(existsSync(join(modelsRoot, "Hollow"))).toBe(false);
    expect((await post("/delete", { path: "Hollow" })).status).toBe(404);
    expect((await post("/delete", { path: "../" })).status).toBe(404);
  });
});

describe("static serving", () => {
  it("serves index.html for the SPA root", async () => {
    const { status, body } = await request("GET", "/");
    expect(status).toBe(200);
    expect(body).toContain("<!doctype html>");
  });

  it("serves static assets with a content type", async () => {
    const { status, body } = await request("GET", "/assets/app.js");
    expect(status).toBe(200);
    expect(body).toContain("mechflow");
  });

  it("falls back to index.html for unknown client routes", async () => {
    const { status } = await request("GET", "/graph");
    expect(status).toBe(200);
  });
});
