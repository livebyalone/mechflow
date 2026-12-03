import { once } from "node:events";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { createServer, serve } from "../src/index.js";
import {
  createWatcher,
  type ModelWatchEvent,
  type WatcherHandle,
} from "../src/watch.js";
import { attachWebSocketServer } from "../src/ws.js";

const MODEL = `version: 1
name: Watched Model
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
edges: []
noInteraction: []
invariants: []
`;

const DEBOUNCE_MS = 100;

let dir: string;
let watchers: WatcherHandle[] = [];

async function watch(events: ModelWatchEvent[]): Promise<WatcherHandle> {
  const watcher = createWatcher(dir, (e) => events.push(e));
  watchers.push(watcher);
  await watcher.ready;
  return watcher;
}

afterAll(() => {
  for (const watcher of watchers) watcher.close();
  watchers = [];
  rmSync(dir, { recursive: true, force: true });
});

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "mechflow-watch-"));
});

/** Resolve once `target` events have fired, or reject on timeout. */
async function waitEvents(
  events: ModelWatchEvent[],
  target: number,
  timeout = 4000,
): Promise<void> {
  const start = Date.now();
  while (events.length < target) {
    if (Date.now() - start > timeout) {
      throw new Error(`expected ${target} events, only ${events.length} fired`);
    }
    await new Promise((r) => setTimeout(r, 15));
  }
}

const sleep = (ms: number): Promise<void> =>
  new Promise((r) => setTimeout(r, ms));

describe("createWatcher", () => {
  it("emits exactly one model-changed after the debounce", async () => {
    const events: ModelWatchEvent[] = [];
    await watch(events);

    writeFileSync(join(dir, "a.yaml"), MODEL);

    await waitEvents(events, 1);
    // Give any (erroneously) coalesced duplicate a chance to appear.
    await sleep(DEBOUNCE_MS + 50);

    const changed = events.filter((e) => e.type === "model-changed");
    expect(changed).toHaveLength(1);
    expect(changed[0]).toMatchObject({ path: "a.yaml" });
    expect(typeof (changed[0] as { hash: string }).hash).toBe("string");
  });

  it("coalesces rapid writes to a single event", async () => {
    const events: ModelWatchEvent[] = [];
    await watch(events);

    for (let i = 0; i < 5; i++) {
      writeFileSync(join(dir, "b.yaml"), `${MODEL}\n# ${i}`);
    }

    await waitEvents(events, 1);
    await sleep(DEBOUNCE_MS + 50);

    const changed = events.filter(
      (e) => e.type === "model-changed" && e.path === "b.yaml",
    );
    expect(changed).toHaveLength(1);
  });

  it("ignores atomic-write temp files", async () => {
    const events: ModelWatchEvent[] = [];
    await watch(events);

    writeFileSync(join(dir, ".b.yaml.tmp-1234-abcd1234"), "temp");
    await sleep(DEBOUNCE_MS + 100);

    expect(events).toHaveLength(0);
  });

  it("does not publish changes through an alias or from a non-model file", async () => {
    const project = join(dir, "watched-project");
    mkdirSync(project);
    symlinkSync(project, join(dir, "watched-alias"), process.platform === "win32" ? "junction" : "dir");
    const events: ModelWatchEvent[] = [];
    await watch(events);
    writeFileSync(join(project, "notes.txt"), MODEL);
    writeFileSync(join(project, "stock.yml"), MODEL);
    await waitEvents(events, 1);
    await sleep(DEBOUNCE_MS + 100);
    expect(events.map((event) => event.path)).toEqual(["watched-project/stock.yml"]);
  });

  it("emits model-removed when a file is deleted", async () => {
    const events: ModelWatchEvent[] = [];
    await watch(events);

    const p = join(dir, "del.yaml");
    writeFileSync(p, MODEL);
    await waitEvents(events, 1);

    events.length = 0;
    rmSync(p);
    await waitEvents(events, 1);

    expect(events[0]).toEqual({ type: "model-removed", path: "del.yaml" });
  });
});

it("uses HTTP model IDs and hashes for nested WebSocket notifications", async () => {
  const modelsRoot = mkdtempSync(join(tmpdir(), "mechflow-watch-ws-"));
  const id = "经济 模型/第一章/库存.YML";
  const otherId = "Other/第一章/库存.YML";
  for (const name of [id, otherId]) {
    const file = join(modelsRoot, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, MODEL);
  }

  const server = createServer({ modelsRoot });
  const broadcaster = attachWebSocketServer(server);
  const watcher = createWatcher(modelsRoot, (event) => broadcaster.sendAll(event));
  const signal = AbortSignal.timeout(8_000);
  let socket: WebSocket | undefined;
  try {
    await watcher.ready;
    server.listen(0, "127.0.0.1");
    await once(server, "listening", { signal });
    const { port } = server.address() as AddressInfo;
    socket = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    await once(socket, "open", { signal });

    const get = async (route: string) => {
      const response = await fetch(`http://127.0.0.1:${port}${route}`, { signal });
      expect(response.status).toBe(200);
      return response.json();
    };
    expect((await get("/api/models")).models).toEqual([otherId, id]);

    const file = join(modelsRoot, id);
    const yaml = MODEL.replace("Watched Model", "库存更新");
    writeFileSync(file, yaml);
    const [changed] = await once(socket, "message", { signal });
    const loaded = await get(`/api/models/${id.split("/").map(encodeURIComponent).join("/")}`);
    expect(loaded).toMatchObject({ yaml, errors: null });
    expect(JSON.parse(changed.toString())).toEqual({
      type: "model-changed", path: id, hash: loaded.hash,
    });

    rmSync(file);
    const [removed] = await once(socket, "message", { signal });
    expect(JSON.parse(removed.toString())).toEqual({ type: "model-removed", path: id });
    expect((await get("/api/models")).models).toEqual([otherId]);
  } finally {
    if (socket) {
      socket.on("error", () => undefined);
      socket.terminate();
    }
    watcher.close();
    await broadcaster.close();
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(modelsRoot, { recursive: true, force: true });
  }
}, 10_000);

it("closes live WebSockets when the HTTP server is stopped", async () => {
  const modelsRoot = mkdtempSync(join(tmpdir(), "mechflow-ws-close-"));
  const handle = await serve({ modelsRoot });
  const signal = AbortSignal.timeout(2_000);
  let socket: WebSocket | undefined;
  let stopping: Promise<void> | undefined;
  try {
    handle.server.listen(0, "127.0.0.1");
    await once(handle.server, "listening", { signal });
    socket = new WebSocket(`ws://127.0.0.1:${(handle.server.address() as AddressInfo).port}/ws`);
    await once(socket, "open", { signal });
    const disconnected = once(socket, "close", { signal });
    stopping = handle.close();
    await disconnected;
    await stopping;
    expect(handle.server.listening).toBe(false);
  } finally {
    socket?.on("error", () => undefined);
    socket?.terminate();
    if (stopping) await stopping;
    else if (handle.server.listening) await handle.close();
    rmSync(modelsRoot, { recursive: true, force: true });
  }
});
