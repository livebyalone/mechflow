import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { analyzeModel, hashModel, parseModelYaml, serializeModelYaml, type Model } from "@mechflow/core";
import { App } from "../src/App.js";
import { useAppStore } from "../src/state/store.js";
import { useEditorStore } from "../src/state/editor.js";
import { useRunStore } from "../src/state/run.js";

class ResizeObserverPolyfill {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
(globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= ResizeObserverPolyfill;

class FakeWebSocket {
  static instance: FakeWebSocket;
  private listeners = new Map<string, (event: { data: string }) => void>();
  constructor() { FakeWebSocket.instance = this; }
  addEventListener(type: string, listener: (event: { data: string }) => void): void { this.listeners.set(type, listener); }
  removeEventListener(type: string): void { this.listeners.delete(type); }
  close(): void { this.dispatch("close"); }
  emit(data: unknown): void { this.dispatch("message", JSON.stringify(data)); }
  dispatch(type: string, data = ""): void { this.listeners.get(type)?.({ data }); }
}

const initial: Model = {
  version: 1, name: "Existing", properties: [], subsystems: [], nodes: [],
  edges: [], noInteraction: [], invariants: [],
};
let files: Map<string, string>;
let calls: { path: string; method: string; headers: Headers }[];
let failNextModelFetch = false;
let saveBarrier: Promise<void> | null = null;
let readBarrier: Promise<void> | null = null;

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function json(body: unknown, status = 200): Response {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as Response;
}

beforeEach(() => {
  files = new Map([["existing.yaml", serializeModelYaml(initial)]]);
  calls = [];
  failNextModelFetch = false;
  saveBarrier = null;
  readBarrier = null;
  useAppStore.getState().reset();
  useEditorStore.getState().reset();
  vi.stubGlobal("WebSocket", FakeWebSocket);
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    calls.push({ path: url, method, headers });
    if (url.startsWith("/api/archive")) {
      if (method === "GET") return { ok: true, status: 200, blob: async () => new Blob(["zip"]) } as Response;
      files.set("Other/Economy/imported.yaml", serializeModelYaml(initial));
      return json({ path: "Other/Economy" }, 201);
    }
    if (url === "/api/models") return json({ models: [...files.keys()].sort() });
    const rest = decodeURIComponent(url.slice("/api/models/".length));
    if (method === "GET" && failNextModelFetch && !rest.endsWith("/report")) {
      failNextModelFetch = false;
      return json({ error: "temporary failure" }, 503);
    }
    if (rest.endsWith("/report")) {
      const yaml = files.get(rest.slice(0, -"/report".length));
      if (!yaml) return json({ error: "not found" }, 404);
      if (headers.get("if-match") !== `"hash-${yaml.length}"`) return json({ code: "REPORT_VERSION_CHANGED" }, 412);
      const parsed = parseModelYaml(yaml);
      return parsed.ok ? json(analyzeModel(parsed.model)) : json({ errors: parsed.errors }, 422);
    }
    if (rest.endsWith("/rename") && method === "POST") {
      const source = rest.slice(0, -"/rename".length);
      const destination = (JSON.parse(String(init?.body)) as { path: string }).path;
      const yaml = files.get(source);
      if (!yaml || files.has(destination)) return json({ error: "conflict" }, 409);
      files.delete(source);
      files.set(destination, yaml);
      return json({ ok: true, path: destination });
    }
    if (method === "DELETE") {
      files.delete(rest);
      return json({ ok: true });
    }
    if (method === "PUT") {
      if (headers.get("if-none-match") === "*" && files.has(rest)) return json({ error: "exists" }, 409);
      if (saveBarrier) {
        const barrier = saveBarrier;
        saveBarrier = null;
        await barrier;
      }
      const yaml = String(init?.body);
      const parsed = parseModelYaml(yaml);
      if (!parsed.ok) return json({ errors: parsed.errors }, 422);
      const current = files.get(rest);
      const expected = headers.get("if-match");
      if (current && expected && expected !== `hash-${current.length}`) {
        return json({ conflict: true, loaded: expected, hash: `hash-${current.length}`, yaml: current }, 409);
      }
      files.set(rest, yaml);
      return json({ ok: true, model: parsed.model, hash: `hash-${yaml.length}` });
    }
    if (readBarrier) {
      const barrier = readBarrier;
      readBarrier = null;
      await barrier;
    }
    const yaml = files.get(rest);
    if (!yaml) return json({ error: "not found" }, 404);
    const parsed = parseModelYaml(yaml);
    return json({ yaml, model: parsed.ok ? parsed.model : null,
      errors: parsed.ok ? null : parsed.errors, hash: `hash-${yaml.length}` });
  }));
});

afterEach(() => {
  useAppStore.getState().reset();
  useEditorStore.getState().reset();
  vi.unstubAllGlobals();
});

describe("model sidebar", () => {
  it("exports a game or folder and imports a folder ZIP into the chosen game", async () => {
    files.set("ChainShot/Economy/gold.yaml", serializeModelYaml(initial));
    files.set("Other/base.yaml", serializeModelYaml(initial));
    const previousHash = window.location.hash;
    window.location.hash = "#/ChainShot";
    const previousCreate = URL.createObjectURL;
    const previousRevoke = URL.revokeObjectURL;
    Object.assign(URL, {
      createObjectURL: vi.fn(() => "blob:archive"), revokeObjectURL: vi.fn(),
    });
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    try {
      render(<App />);
      await screen.findByLabelText("ChainShot/Economy/gold.yaml");
      fireEvent.click(screen.getByLabelText("Export game ChainShot"));
      await waitFor(() => expect(calls.some((call) => call.path === "/api/archive?path=ChainShot&kind=game")).toBe(true));
      fireEvent.click(screen.getByLabelText("Export folder ChainShot/Economy"));
      await waitFor(() => expect(calls.some((call) => call.path === "/api/archive?path=ChainShot%2FEconomy&kind=folder")).toBe(true));
      fireEvent.click(screen.getByText("Import ZIP"));
      fireEvent.change(screen.getByLabelText("Choose ZIP archive"), { target: { files: [new File(["zip"], "Economy.zip", { type: "application/zip" })] } });
      fireEvent.change(screen.getByLabelText("Import destination"), { target: { value: "Other" } });
      fireEvent.click(screen.getByText("Import"));
      await screen.findByLabelText("Other/Economy/imported.yaml");
      expect(calls.some((call) => call.path === "/api/archive?game=Other" && call.method === "POST")).toBe(true);
      expect((screen.getByTestId("game-picker") as HTMLSelectElement).value).toBe("Other");
    } finally {
      click.mockRestore();
      window.location.hash = previousHash;
      if (previousCreate) URL.createObjectURL = previousCreate;
      else delete (URL as { createObjectURL?: typeof URL.createObjectURL }).createObjectURL;
      if (previousRevoke) URL.revokeObjectURL = previousRevoke;
      else delete (URL as { revokeObjectURL?: typeof URL.revokeObjectURL }).revokeObjectURL;
    }
  });

  it("creates a valid empty model and opens its canvas", async () => {
    render(<App />);
    await screen.findByLabelText("existing.yaml");
    fireEvent.change(screen.getByTestId("new-model-name"), { target: { value: "My New Model" } });
    fireEvent.click(screen.getByTestId("create-model"));
    await waitFor(() => expect(screen.getByTestId("model-path").textContent).toBe("my-new-model.yaml"));
    expect(screen.getByTestId("graph-empty")).toBeTruthy();
    expect(parseModelYaml(files.get("my-new-model.yaml")!).ok).toBe(true);
    expect(calls.some((call) => call.path.endsWith("/my-new-model.yaml") &&
      call.headers.get("if-none-match") === "*")).toBe(true);
  });

  it("renames and deletes a model using its loaded hash", async () => {
    vi.stubGlobal("confirm", vi.fn(() => true));
    render(<App />);
    await screen.findByLabelText("existing.yaml");
    fireEvent.click(screen.getByLabelText("Rename existing.yaml"));
    fireEvent.change(screen.getByLabelText("New name for existing.yaml"),
      { target: { value: "renamed" } });
    fireEvent.click(screen.getByText("Save name"));
    await screen.findByLabelText("renamed.yaml");
    expect(files.has("existing.yaml")).toBe(false);
    fireEvent.click(screen.getByLabelText("Delete renamed.yaml"));
    await waitFor(() => expect(files.has("renamed.yaml")).toBe(false));
    expect(calls.filter((call) => ["POST", "DELETE"].includes(call.method))
      .every((call) => call.headers.has("if-match"))).toBe(true);
  });

  it("validates a draft and saves valid YAML edits to a valid model", async () => {
    const before = files.get("existing.yaml");
    render(<App />);
    fireEvent.click(await screen.findByLabelText("existing.yaml"));
    await screen.findByTestId("open-model");
    fireEvent.click(screen.getByTestId("yaml-tab"));
    fireEvent.change(screen.getByTestId("yaml-source"), { target: { value: serializeModelYaml({
      ...initial, nodes: [{ id: "p", kind: "pool", name: "Pool", start: 0.5 }],
    }) } });
    expect(screen.getByTestId("file-status").textContent).toBe("File loaded");
    expect((await screen.findByTestId("yaml-errors")).textContent).toContain("nodes.0.start");
    expect(screen.getByTestId("schema-status").textContent).toBe("Draft schema invalid");
    expect((screen.getByTestId("save-yaml") as HTMLButtonElement).disabled).toBe(true);
    expect(files.get("existing.yaml")).toBe(before);
    fireEvent.change(screen.getByTestId("yaml-source"),
      { target: { value: serializeModelYaml({ ...initial, name: "Edited" }) } });
    fireEvent.click(screen.getByTestId("save-yaml"));
    await waitFor(() => expect(screen.getByTestId("model-name").textContent).toBe("Edited"));
    expect(screen.getByTestId("graph-empty")).toBeTruthy();
  });

  it("distinguishes a schema-valid graph from an economy that cannot initialize", async () => {
    const yaml = serializeModelYaml({
      ...initial, nodes: [{ id: "r", kind: "register", name: "Register", formula: "dice(1,0)" }],
    });
    files.set("existing.yaml", yaml);
    render(<App />);
    fireEvent.click(await screen.findByLabelText("existing.yaml"));
    expect((await screen.findByTestId("schema-status")).textContent).toBe("Model schema valid");
    expect(screen.getByTestId("simulation-status").textContent).toBe("Default simulation cannot initialize");
    expect(screen.getByTestId("simulation-diagnostics").textContent).toContain("nodes.0.formula");
    expect(files.get("existing.yaml")).toBe(yaml);
  });

  it("switches core labels without changing the active trace, path or draft", async () => {
    const yaml = serializeModelYaml({ ...initial, nodes: [{ id: "p", kind: "pool", name: "Pool", start: 3 }] });
    files.set("existing.yaml", yaml);
    render(<App />);
    fireEvent.click(await screen.findByLabelText("existing.yaml"));
    fireEvent.click(await screen.findByRole("button", { name: "Step" }));
    const trace = useRunStore.getState().run?.trace;
    expect(trace?.steps).toHaveLength(1);
    fireEvent.change(screen.getByLabelText("Language"), { target: { value: "zh-CN" } });
    expect(screen.getByRole("group", { name: "模拟运行" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "单步" })).toBeTruthy();
    expect(screen.getByTestId("file-status").textContent).toBe("文件已加载");
    expect(screen.getByTestId("model-path").textContent).toBe("existing.yaml");
    expect(useRunStore.getState().run?.trace).toBe(trace);
    fireEvent.click(screen.getByTestId("yaml-tab"));
    const draft = yaml.replace("start: 3", "start: 0.5");
    fireEvent.change(screen.getByTestId("yaml-source"), { target: { value: draft } });
    expect((await screen.findByTestId("yaml-errors")).textContent).toContain("nodes.0.start");
    fireEvent.change(screen.getByLabelText("语言"), { target: { value: "en" } });
    expect(screen.getByTestId("schema-status").textContent).toBe("Draft schema invalid");
    expect((screen.getByTestId("yaml-source") as HTMLTextAreaElement).value).toBe(draft);
    expect(files.get("existing.yaml")).toBe(yaml);
    expect(calls.every((call) => call.method === "GET")).toBe(true);
  });

  it("keeps YAML edits made during save and can save the new draft again", async () => {
    render(<App />);
    fireEvent.click(await screen.findByLabelText("existing.yaml"));
    await screen.findByTestId("open-model");
    fireEvent.click(screen.getByTestId("yaml-tab"));
    const submitted = serializeModelYaml({ ...initial, name: "Submitted" });
    fireEvent.change(screen.getByTestId("yaml-source"), { target: { value: submitted } });
    const barrier = deferred<void>();
    saveBarrier = barrier.promise;
    fireEvent.click(screen.getByTestId("save-yaml"));

    const continued = serializeModelYaml({ ...initial, name: "Continued" });
    fireEvent.change(screen.getByTestId("yaml-source"), { target: { value: continued } });
    await act(async () => { barrier.resolve(); await Promise.resolve(); });
    await waitFor(() => expect((screen.getByTestId("save-yaml") as HTMLButtonElement).disabled).toBe(false));
    expect((screen.getByTestId("yaml-source") as HTMLTextAreaElement).value).toBe(continued);
    expect(screen.getByTestId("yaml-tab").getAttribute("aria-current")).toBe("page");
    expect(screen.queryByTestId("yaml-conflict")).toBeNull();

    fireEvent.click(screen.getByTestId("save-yaml"));
    await waitFor(() => expect(files.get("existing.yaml")).toBe(continued));
    const puts = calls.filter((call) => call.method === "PUT");
    expect(puts).toHaveLength(2);
    expect(puts[0]!.headers.get("if-match")).toBe(`hash-${serializeModelYaml(initial).length}`);
    expect(puts[1]!.headers.get("if-match")).toBe(`hash-${submitted.length}`);
  });

  it.each([false, true])("acknowledges inherited graph edits saved in YAML (YAML also edited: %s)", async (editYaml) => {
    render(<App />);
    fireEvent.click(await screen.findByLabelText("existing.yaml"));
    await screen.findByTestId("open-model");
    await act(async () => useEditorStore.getState().applyCommand({
      apply: (model) => ({ ...model, name: "Graph edit" }),
      revert: (model) => ({ ...model, name: "Existing" }),
    }));
    const savedName = editYaml ? "Edited further in YAML" : "Graph edit";
    const savedYaml = serializeModelYaml({ ...initial, name: savedName });
    fireEvent.click(screen.getByTestId("yaml-tab"));
    if (editYaml) fireEvent.change(screen.getByTestId("yaml-source"), { target: { value: savedYaml } });
    fireEvent.click(screen.getByTestId("save-yaml"));

    await waitFor(() => expect(screen.getByTestId("model-name").textContent).toBe(savedName));
    expect(useEditorStore.getState()).toMatchObject({
      model: { name: savedName }, hash: `hash-${savedYaml.length}`, dirty: false,
    });
    expect(screen.queryByTestId("graph-conflict")).toBeNull();
    if (!editYaml) expect(useEditorStore.getState().undoStack).toHaveLength(1);
  });

  it("does not attach a late YAML save hash to a newly opened YAML draft", async () => {
    vi.stubGlobal("confirm", vi.fn(() => true));
    render(<App />);
    fireEvent.click(await screen.findByLabelText("existing.yaml"));
    await screen.findByTestId("open-model");
    fireEvent.click(screen.getByTestId("yaml-tab"));
    const submitted = serializeModelYaml({ ...initial, name: "Submitted" });
    fireEvent.change(screen.getByTestId("yaml-source"), { target: { value: submitted } });
    const barrier = deferred<void>();
    saveBarrier = barrier.promise;
    fireEvent.click(screen.getByTestId("save-yaml"));

    fireEvent.click(screen.getByTestId("graph-tab"));
    fireEvent.click(screen.getByTestId("yaml-tab"));
    const newDraft = serializeModelYaml({ ...initial, name: "New draft based on the original" });
    fireEvent.change(screen.getByTestId("yaml-source"), { target: { value: newDraft } });
    await act(async () => { barrier.resolve(); });
    await waitFor(() => expect((screen.getByTestId("save-yaml") as HTMLButtonElement).disabled).toBe(false));
    expect((screen.getByTestId("yaml-source") as HTMLTextAreaElement).value).toBe(newDraft);

    fireEvent.click(screen.getByTestId("save-yaml"));
    await screen.findByTestId("yaml-conflict");
    expect(files.get("existing.yaml")).toBe(submitted);
    const puts = calls.filter((call) => call.method === "PUT");
    expect(puts).toHaveLength(2);
    expect(puts[1]!.headers.get("if-match")).toBe(puts[0]!.headers.get("if-match"));
  });

  it("leaves a later graph draft on its original base after a YAML write", async () => {
    vi.stubGlobal("confirm", vi.fn(() => true));
    render(<App />);
    fireEvent.click(await screen.findByLabelText("existing.yaml"));
    await screen.findByTestId("open-model");
    const originalHash = useEditorStore.getState().hash;
    fireEvent.click(screen.getByTestId("yaml-tab"));
    const submitted = serializeModelYaml({ ...initial, name: "Saved YAML" });
    fireEvent.change(screen.getByTestId("yaml-source"), { target: { value: submitted } });
    const barrier = deferred<void>();
    saveBarrier = barrier.promise;
    fireEvent.click(screen.getByTestId("save-yaml"));

    fireEvent.click(screen.getByTestId("graph-tab"));
    await act(async () => useEditorStore.getState().updateModel({ name: "Later graph draft" }));
    await act(async () => { barrier.resolve(); });
    await screen.findByTestId("graph-conflict");
    expect(useEditorStore.getState()).toMatchObject({
      model: { name: "Later graph draft" }, hash: originalHash, dirty: true,
    });
    expect(useEditorStore.getState().undoStack).toHaveLength(1);
    expect(files.get("existing.yaml")).toBe(submitted);
  });

  it("keeps the reviewed watch version when an earlier YAML acknowledgement arrives", async () => {
    render(<App />);
    fireEvent.click(await screen.findByLabelText("existing.yaml"));
    await screen.findByTestId("open-model");
    fireEvent.click(screen.getByTestId("yaml-tab"));
    const barrier = deferred<void>();
    const mockedFetch = vi.mocked(fetch);
    const respond = mockedFetch.getMockImplementation()!;
    mockedFetch.mockImplementationOnce(async (...args) => {
      const reply = await respond(...args); // Write first; delay only its HTTP response.
      await barrier.promise;
      return reply;
    });
    fireEvent.click(screen.getByTestId("save-yaml"));

    const remote = serializeModelYaml({ ...initial, name: "New version from watch" });
    files.set("existing.yaml", remote);
    await act(async () => FakeWebSocket.instance.emit({ type: "model-changed", path: "existing.yaml", hash: `hash-${remote.length}` }));
    await waitFor(() => expect((screen.getByTestId("yaml-source") as HTMLTextAreaElement).value).toBe(remote));
    const draft = serializeModelYaml({ ...initial, name: "Edited the reviewed watch version" });
    fireEvent.change(screen.getByTestId("yaml-source"), { target: { value: draft } });
    await act(async () => { barrier.resolve(); });
    fireEvent.click(screen.getByTestId("save-yaml"));

    const puts = calls.filter((call) => call.method === "PUT");
    expect(puts[1]?.headers.get("if-match")).toBe(`hash-${remote.length}`);
    await waitFor(() => expect(files.get("existing.yaml")).toBe(draft));
  });

  it("does not discard a YAML draft just because another model was clicked", async () => {
    const confirm = vi.fn(() => false);
    vi.stubGlobal("confirm", confirm);
    files.set("other.yaml", serializeModelYaml({ ...initial, name: "Other" }));
    render(<App />);
    fireEvent.click(await screen.findByLabelText("existing.yaml"));
    await screen.findByTestId("open-model");
    fireEvent.click(screen.getByTestId("yaml-tab"));
    const draft = serializeModelYaml({ ...initial, name: "Unsent changes" });
    fireEvent.change(screen.getByTestId("yaml-source"), { target: { value: draft } });

    fireEvent.click(screen.getByLabelText("other.yaml"));
    expect(confirm).toHaveBeenCalledOnce();
    expect(useAppStore.getState().selectedPath).toBe("existing.yaml");
    expect((screen.getByTestId("yaml-source") as HTMLTextAreaElement).value).toBe(draft);
  });

  it.each([200, 409])("ignores an old YAML %s response after switching models", async (status) => {
    vi.stubGlobal("confirm", vi.fn(() => true));
    const otherYaml = serializeModelYaml({ ...initial, name: "Other" });
    files.set("other.yaml", otherYaml);
    render(<App />);
    fireEvent.click(await screen.findByLabelText("existing.yaml"));
    await screen.findByTestId("open-model");
    fireEvent.click(screen.getByTestId("yaml-tab"));
    fireEvent.change(screen.getByTestId("yaml-source"), {
      target: { value: serializeModelYaml({ ...initial, name: "Old request" }) },
    });
    const barrier = deferred<void>();
    saveBarrier = barrier.promise;
    fireEvent.click(screen.getByTestId("save-yaml"));

    fireEvent.click(await screen.findByLabelText("other.yaml"));
    await waitFor(() => expect(screen.getByTestId("model-name").textContent).toBe("Other"));
    if (status === 409) {
      files.set("existing.yaml", serializeModelYaml({ ...initial, name: "Remote" }));
    }
    await act(async () => { barrier.resolve(); await Promise.resolve(); });

    expect(screen.getByTestId("model-name").textContent).toBe("Other");
    expect(useAppStore.getState()).toMatchObject({
      selectedPath: "other.yaml", loaded: { hash: `hash-${otherYaml.length}` },
    });
    expect(screen.queryByTestId("yaml-conflict")).toBeNull();
    expect(screen.queryByTestId("yaml-errors")).toBeNull();
  });

  it("shows invalid v1 YAML and field diagnostics in a read-only view", async () => {
    const yaml = "# legacy stock\n" + serializeModelYaml({
      ...initial, nodes: [{ id: "p", name: "P", kind: "pool", start: 0.5 }],
    });
    files.set("legacy.yaml", yaml);
    render(<App />);
    fireEvent.click(await screen.findByLabelText("legacy.yaml"));
    expect((await screen.findByTestId("validation-errors")).textContent).toContain("nodes.0.start");
    fireEvent.click(screen.getByTestId("yaml-tab"));
    const source = screen.getByTestId("yaml-source") as HTMLTextAreaElement;
    expect(source.value).toBe(yaml);
    expect(source.readOnly).toBe(true);
    expect(screen.getByTestId("validation-errors").textContent).toContain("nodes.0.start");
    expect(screen.queryByTestId("save-yaml")).toBeNull();
    expect(calls.every((call) => call.method === "GET")).toBe(true);
    expect(files.get("legacy.yaml")).toBe(yaml);
  });

  it("stops offering stale graph actions when a watched model becomes invalid", async () => {
    files.set("existing.yaml", serializeModelYaml({
      ...initial, nodes: [{ id: "p", name: "P", kind: "pool", start: 1 }],
    }));
    render(<App />);
    fireEvent.click(await screen.findByLabelText("existing.yaml"));
    await screen.findByTestId("run-step-once");
    const invalid = files.get("existing.yaml")!.replace("start: 1", "start: 0.5");
    files.set("existing.yaml", invalid);
    FakeWebSocket.instance.emit({ type: "model-changed", path: "existing.yaml", hash: "invalid" });
    await screen.findByTestId("validation-errors");
    expect(screen.queryByTestId("run-step-once")).toBeNull();
    fireEvent.keyDown(document.body, { key: "s", ctrlKey: true });
    expect(calls.every((call) => call.method === "GET")).toBe(true);
    expect(files.get("existing.yaml")).toBe(invalid);
  });

  it("preserves the rejected YAML draft until a reload and a new edit", async () => {
    render(<App />);
    await screen.findByLabelText("existing.yaml");
    fireEvent.click(screen.getByLabelText("existing.yaml"));
    await screen.findByTestId("open-model");
    fireEvent.click(screen.getByTestId("yaml-tab"));
    const draft = serializeModelYaml({ ...initial, name: "Local" });
    fireEvent.change(screen.getByTestId("yaml-source"), { target: { value: draft } });
    files.set("existing.yaml", serializeModelYaml({ ...initial, name: "Remote change" }));
    FakeWebSocket.instance.emit({ type: "model-changed", path: "existing.yaml", hash: "remote" });
    await waitFor(() => expect(calls.filter((call) => call.path === "/api/models/existing.yaml" && call.method === "GET").length).toBeGreaterThan(1));
    expect((screen.getByTestId("yaml-source") as HTMLTextAreaElement).value).toBe(draft);
    fireEvent.click(screen.getByTestId("save-yaml"));
    await screen.findByTestId("yaml-conflict");
    expect(screen.getByTestId("schema-status").textContent).toBe("Draft schema valid");
    expect((screen.getByTestId("yaml-source") as HTMLTextAreaElement).value).toBe(draft);
    expect(files.get("existing.yaml")).toContain("Remote change");
    expect(screen.queryByRole("button", { name: "Overwrite" })).toBeNull();
    const afterConflict = calls.filter((call) => call.method === "PUT");
    expect(afterConflict).toHaveLength(1);
    expect(afterConflict[0]!.headers.has("if-match")).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Reload" }));
    await waitFor(() => expect(screen.queryByTestId("yaml-conflict")).toBeNull());
    fireEvent.click(screen.getByTestId("yaml-tab"));
    expect((screen.getByTestId("yaml-source") as HTMLTextAreaElement).value).toContain("Remote change");
    const next = serializeModelYaml({ ...initial, name: "Reviewed" });
    fireEvent.change(screen.getByTestId("yaml-source"), { target: { value: next } });
    fireEvent.click(screen.getByTestId("save-yaml"));
    await waitFor(() => expect(files.get("existing.yaml")).toBe(next));
    const puts = calls.filter((call) => call.method === "PUT");
    expect(puts).toHaveLength(2);
    expect(puts[1]!.headers.get("if-match")).not.toBe(puts[0]!.headers.get("if-match"));
  });

  it("keeps YAML edited while an explicit conflict reload is pending", async () => {
    render(<App />);
    fireEvent.click(await screen.findByLabelText("existing.yaml"));
    await screen.findByTestId("open-model");
    fireEvent.click(screen.getByTestId("yaml-tab"));
    fireEvent.change(screen.getByTestId("yaml-source"), {
      target: { value: serializeModelYaml({ ...initial, name: "Conflicting draft" }) },
    });
    const remote = serializeModelYaml({ ...initial, name: "Remote update" });
    files.set("existing.yaml", remote);
    fireEvent.click(screen.getByTestId("save-yaml"));
    await screen.findByTestId("yaml-conflict");

    const barrier = deferred<void>();
    readBarrier = barrier.promise;
    fireEvent.click(screen.getByRole("button", { name: "Reload" }));
    const draft = serializeModelYaml({ ...initial, name: "Edited after reload started" });
    fireEvent.change(screen.getByTestId("yaml-source"), { target: { value: draft } });
    await act(async () => { barrier.resolve(); });

    expect((screen.getByTestId("yaml-source") as HTMLTextAreaElement).value).toBe(draft);
    fireEvent.click(screen.getByTestId("save-yaml"));
    await screen.findByTestId("yaml-conflict");
    expect(files.get("existing.yaml")).toBe(remote);
  });

  it("keeps inherited graph edits on a YAML conflict and blocks model management", async () => {
    render(<App />);
    await screen.findByLabelText("existing.yaml");
    fireEvent.click(screen.getByLabelText("existing.yaml"));
    await screen.findByTestId("open-model");
    await act(async () => useEditorStore.getState().applyCommand({
      apply: (model) => ({ ...model, name: "Graph edit" }),
      revert: (model) => ({ ...model, name: "Existing" }),
    }));
    fireEvent.click(screen.getByTestId("yaml-tab"));
    expect((screen.getByTestId("yaml-source") as HTMLTextAreaElement).value).toContain("Graph edit");
    fireEvent.click(screen.getByLabelText("Rename existing.yaml"));
    fireEvent.change(screen.getByLabelText("New name for existing.yaml"),
      { target: { value: "lost" } });
    fireEvent.click(screen.getByText("Save name"));
    await screen.findByTestId("management-error");
    expect(files.has("existing.yaml")).toBe(true);
    files.set("existing.yaml", serializeModelYaml({ ...initial, name: "Remote change" }));
    fireEvent.click(screen.getByTestId("save-yaml"));
    await screen.findByTestId("yaml-conflict");
    expect((screen.getByTestId("yaml-source") as HTMLTextAreaElement).value).toContain("Graph edit");
  });

  it("keeps the original hash when returning to YAML after a watch event", async () => {
    render(<App />);
    await screen.findByLabelText("existing.yaml");
    fireEvent.click(screen.getByLabelText("existing.yaml"));
    await screen.findByTestId("open-model");
    await act(async () => useEditorStore.getState().applyCommand({
      apply: (model) => ({ ...model, name: "Local graph" }),
      revert: (model) => ({ ...model, name: "Existing" }),
    }));
    fireEvent.click(screen.getByTestId("yaml-tab"));
    files.set("existing.yaml", serializeModelYaml({ ...initial, name: "Remote graph" }));
    FakeWebSocket.instance.emit({ type: "model-changed", path: "existing.yaml", hash: "remote" });
    await waitFor(() => expect(calls.filter((call) => call.path === "/api/models/existing.yaml" && call.method === "GET").length).toBeGreaterThan(1));
    fireEvent.click(screen.getByTestId("graph-tab"));
    fireEvent.click(screen.getByTestId("yaml-tab"));
    fireEvent.click(screen.getByTestId("save-yaml"));
    await screen.findByTestId("yaml-conflict");
    expect(files.get("existing.yaml")).toContain("Remote graph");
  });

  it("reconciles missed changes and retains the unsaved YAML and its original base on reconnect", async () => {
    const { unmount } = render(<App />);
    fireEvent.click(await screen.findByLabelText("existing.yaml"));
    await screen.findByTestId("open-model");
    const base = useAppStore.getState().loaded!.hash;
    fireEvent.click(screen.getByTestId("yaml-tab"));
    const draft = serializeModelYaml({ ...initial, name: "Unsent local edits" });
    fireEvent.change(screen.getByTestId("yaml-source"), { target: { value: draft } });
    const disconnected = FakeWebSocket.instance;
    disconnected.dispatch("close");
    const remote = serializeModelYaml({ ...initial, name: "New version while disconnected" });
    files.set("existing.yaml", remote);
    files.set("new.yaml", serializeModelYaml(initial));
    await waitFor(() => expect(FakeWebSocket.instance).not.toBe(disconnected), { timeout: 2_000 });
    const reconnected = FakeWebSocket.instance;
    reconnected.dispatch("open");
    await screen.findByLabelText("new.yaml");
    await waitFor(() => expect(screen.getByTestId("model-name").textContent).toBe("New version while disconnected"));
    expect((screen.getByTestId("yaml-source") as HTMLTextAreaElement).value).toBe(draft);
    fireEvent.click(screen.getByTestId("save-yaml"));
    await screen.findByTestId("yaml-conflict");
    expect(calls.find((call) => call.method === "PUT")?.headers.get("if-match")).toBe(base);
    expect(files.get("existing.yaml")).toBe(remote);
    const callsBefore = calls.length;
    unmount();
    reconnected.dispatch("open");
    reconnected.emit({ type: "model-removed", path: "existing.yaml" });
    expect(calls).toHaveLength(callsBefore);
  });

  it("does not replace the disk report with a local graph draft's analysis", async () => {
    render(<App />);
    fireEvent.click(await screen.findByLabelText("existing.yaml"));
    await screen.findByTestId("open-model");
    await act(async () => useEditorStore.getState().applyCommand({
      apply: (model) => ({ ...model, name: "Edited graph" }),
      revert: (model) => model,
    }));
    expect(screen.queryByTestId("report-summary")).toBeNull();
    await screen.findByTestId("report-summary");
    const disk = useAppStore.getState();
    expect(disk.report?.generatedFrom).toBe(hashModel(disk.loaded!.model!));
    expect(disk.report?.modelName).toBe("Existing");
  });

  it("cancels a scheduled reconnect when the view is closed", async () => {
    const { unmount } = render(<App />);
    await screen.findByLabelText("existing.yaml");
    vi.useFakeTimers();
    try {
      const socket = FakeWebSocket.instance;
      socket.dispatch("close");
      unmount();
      vi.advanceTimersByTime(4_000);
      expect(FakeWebSocket.instance).toBe(socket);
    } finally { vi.useRealTimers(); }
  });

  it("keeps a YAML draft after remote deletion until the user closes it", async () => {
    render(<App />);
    fireEvent.click(await screen.findByLabelText("existing.yaml"));
    await screen.findByTestId("open-model");
    fireEvent.click(screen.getByTestId("yaml-tab"));
    fireEvent.change(screen.getByTestId("yaml-source"), { target: { value: "changed" } });
    files.delete("existing.yaml");
    FakeWebSocket.instance.emit({ type: "model-removed", path: "existing.yaml" });
    const close = await screen.findByRole("button", { name: "Close missing model" });
    expect((screen.getByTestId("yaml-source") as HTMLTextAreaElement).value).toBe("changed");
    expect((screen.getByTestId("save-yaml") as HTMLButtonElement).disabled).toBe(true);
    const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValueOnce(true);
    try {
      fireEvent.click(close);
      expect(screen.getByTestId("yaml-source")).toBeTruthy();
      fireEvent.click(close);
      await screen.findByTestId("no-model");
    } finally { confirm.mockRestore(); }
    fireEvent.change(screen.getByTestId("new-model-name"), { target: { value: "Replacement" } });
    fireEvent.click(screen.getByTestId("create-model"));
    await waitFor(() => expect(files.has("replacement.yaml")).toBe(true));
  });

  it("keeps a YAML draft when a background reload fails", async () => {
    render(<App />);
    await screen.findByLabelText("existing.yaml");
    fireEvent.click(screen.getByLabelText("existing.yaml"));
    await screen.findByTestId("open-model");
    fireEvent.click(screen.getByTestId("yaml-tab"));
    const draft = serializeModelYaml({ ...initial, name: "Unsent" });
    fireEvent.change(screen.getByTestId("yaml-source"), { target: { value: draft } });
    failNextModelFetch = true;
    FakeWebSocket.instance.emit({ type: "model-changed", path: "existing.yaml", hash: "remote" });
    await screen.findByTestId("load-error");
    expect((screen.getByTestId("yaml-source") as HTMLTextAreaElement).value).toBe(draft);
    expect(screen.getByTestId("open-model")).toBeTruthy();
  });
});
