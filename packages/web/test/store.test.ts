import { afterEach, describe, expect, it, vi } from "vitest";
import type { Model, Report } from "@mechflow/core";
import { useAppStore } from "../src/state/store.js";

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void } {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

function response(body: unknown): Response {
  return { ok: true, status: 200, json: async () => body } as Response;
}

function model(name: string): Model {
  return {
    version: 1, name, properties: [], subsystems: [], nodes: [], edges: [],
    noInteraction: [], invariants: [],
  };
}

function report(name: string): Report {
  return {
    modelName: name,
    generatedFrom: `${name}-source`,
    summary: { errors: 0, warnings: 0, infos: 0, byCheck: {} },
    findings: [],
    matrix: { ids: [], cells: [] },
    ghostEdges: [],
  };
}

function opened(name: string, hash: string): unknown {
  return { yaml: `name: ${name}\n`, model: model(name), errors: null, hash };
}

afterEach(() => {
  useAppStore.getState().reset();
  vi.unstubAllGlobals();
});

describe("model read generations", () => {
  it("re-reads the model after a version-mismatched report instead of combining snapshots", async () => {
    let reads = 0;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/models/a.yaml") {
        return response(++reads === 1 ? opened("Old", "old") : opened("Current", "current"));
      }
      if (url === "/api/models/a.yaml/report") {
        const base = new Headers(init?.headers).get("if-match");
        if (base === '"old"') return { status: 412, ok: false } as Response;
        if (base === '"current"') return response(report("Current"));
        return response(report("Unconditioned"));
      }
      throw new Error(`unexpected request: ${url}`);
    }));
    await useAppStore.getState().selectModel("a.yaml");
    expect(useAppStore.getState()).toMatchObject({
      loaded: { hash: "current", model: { name: "Current" } },
      report: { modelName: "Current" },
    });
  });

  it("coalesces duplicate watch hints and ignores a superseded list response", async () => {
    const oldList = deferred<Response>();
    const pending = deferred<Response>();
    const fetch = vi.fn((url: string) => {
      if (url === "/api/models") {
        const requests = fetch.mock.calls.filter(([path]) => path === url).length;
        return requests === 1 ? oldList.promise : Promise.resolve(response({ models: ["a.yaml"] }));
      }
      if (url.endsWith("/report")) return Promise.resolve(response(report("Current")));
      return pending.promise;
    });
    vi.stubGlobal("fetch", fetch);
    const store = useAppStore.getState();
    const listing = store.loadModels();
    useAppStore.setState({ selectedPath: "a.yaml" });
    store.modelOnDiskChanged("a.yaml", "new");
    store.modelOnDiskChanged("a.yaml", "new");
    pending.resolve(response(opened("Current", "new")));
    await vi.waitFor(() => expect(useAppStore.getState().loaded?.hash).toBe("new"));
    oldList.resolve(response({ models: ["obsolete.yaml"] }));
    await listing;
    expect(useAppStore.getState().models).toEqual(["a.yaml"]);
    expect(fetch.mock.calls.filter(([path]) => path === "/api/models/a.yaml")).toHaveLength(1);
  });

  it("ignores an old A read after switching A → B → A", async () => {
    const firstA = deferred<Response>();
    const middleB = deferred<Response>();
    const latestA = deferred<Response>();
    let aReads = 0;
    vi.stubGlobal("fetch", vi.fn((url: string) => {
      if (url === "/api/models/a.yaml") return (++aReads === 1 ? firstA : latestA).promise;
      if (url === "/api/models/b.yaml") return middleB.promise;
      if (url.endsWith("/report")) {
        const name = url.includes("/a.yaml/") ? "Latest A" : "B";
        return Promise.resolve(response(report(name)));
      }
      throw new Error(`unexpected request: ${url}`);
    }));

    const first = useAppStore.getState().selectModel("a.yaml");
    const middle = useAppStore.getState().selectModel("b.yaml");
    const latest = useAppStore.getState().selectModel("a.yaml");
    latestA.resolve(response(opened("Latest A", "a-new")));
    await latest;
    expect(useAppStore.getState()).toMatchObject({
      selectedPath: "a.yaml",
      loaded: { hash: "a-new", model: { name: "Latest A" } },
      report: { modelName: "Latest A" },
      loadError: null,
    });

    middleB.resolve(response(opened("B", "b-old")));
    firstA.resolve(response(opened("Old A", "a-old")));
    await Promise.all([first, middle]);
    expect(useAppStore.getState()).toMatchObject({
      selectedPath: "a.yaml",
      loaded: { hash: "a-new", model: { name: "Latest A" } },
      report: { modelName: "Latest A" },
      loadError: null,
    });
  });

  it("does not let an old read failure replace the current selection's status", async () => {
    const oldRead = deferred<Response>();
    vi.stubGlobal("fetch", vi.fn((url: string) => {
      if (url === "/api/models/a.yaml") return oldRead.promise;
      if (url === "/api/models/b.yaml") return Promise.resolve(response(opened("B", "b-current")));
      if (url.endsWith("/report")) return Promise.resolve(response(report("B")));
      throw new Error(`unexpected request: ${url}`);
    }));

    const oldSelection = useAppStore.getState().selectModel("a.yaml");
    const currentSelection = useAppStore.getState().selectModel("b.yaml");
    await currentSelection;
    oldRead.reject(new Error("old read failed"));
    await oldSelection;

    expect(useAppStore.getState()).toMatchObject({
      selectedPath: "b.yaml",
      loaded: { hash: "b-current", model: { name: "B" } },
      loadError: null,
      loadingSelected: false,
    });
  });
});
