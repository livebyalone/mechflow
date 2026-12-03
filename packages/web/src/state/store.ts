import { create } from "zustand";
import type { Model, Report, SchemaError } from "@mechflow/core";
import { fetchModel, fetchModels, fetchReport, ModelReadError } from "../api/models.js";

/** Everything the server returns for an opened model. */
export interface LoadedModel {
  model: Model | null;
  /** Validation errors, or null when the model parsed. */
  errors: (string | SchemaError)[] | null;
  /** Content hash the server reported (used as If-Match on the next save). */
  hash: string | null;
  yaml: string;
}

/**
 * Application state for the viewer/editor shell.
 *
 * Kept framework-lean (zustand): the sidebar reads `models`, opening a model
 * populates `selectedPath` + `loaded` + `report`, and live `/ws` updates call
 * {@link modelOnDiskChanged} to reload the open model.
 */
export interface AppState {
  /** Repo-relative model paths from `GET /api/models`. */
  models: string[];
  /** Every folder under the models root, empty ones too (see folders.ts). */
  folders: string[];
  loadingModels: boolean;
  listError: string | null;
  loadError: string | null;
  /** The open model vanished from disk. Keep its last reviewed snapshot for the draft. */
  fileMissing: boolean;

  /** Identity of this selection; a path reopened after another model is a new session. */
  selectionId: number;
  selectedPath: string | null;
  loaded: LoadedModel | null;
  report: Report | null;
  loadingSelected: boolean;

  /** Fetch and populate the model list. */
  loadModels: () => Promise<void>;
  /** Open a model: parse it, fetch its report, clear prior state. Resolves false if superseded. */
  selectModel: (path: string) => Promise<boolean>;
  /** Re-open the currently selected model (used on live reload). */
  reload: () => Promise<void>;
  clearSelection: () => void;
  /** Reconcile a watch notification, including removal (no content hash). */
  modelOnDiskChanged: (path: string, hash?: string) => void;
  /** Clear all state (tests). */
  reset: () => void;
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

let selectionSequence = 0;
let readSequence = 0;
let listSequence = 0;
let pendingWatch: { path: string; hash: string | undefined; read: number } | null = null;

export const useAppStore = create<AppState>((set, get) => ({
  models: [],
  folders: [],
  loadingModels: false,
  listError: null,
  loadError: null,
  fileMissing: false,
  selectionId: 0,
  selectedPath: null,
  loaded: null,
  report: null,
  loadingSelected: false,

  loadModels: async () => {
    const list = ++listSequence;
    set({ loadingModels: true, listError: null });
    try {
      const { models, folders = [] } = await fetchModels();
      if (list === listSequence) set({ models, folders, loadingModels: false });
    } catch (error) {
      if (list === listSequence) set({ loadingModels: false, listError: errorMessage(error) });
    }
  },

  selectModel: async (path) => {
    const previous = get();
    const samePath = previous.selectedPath === path && previous.loaded !== null;
    const selectionId = previous.selectedPath === path ? previous.selectionId : ++selectionSequence;
    const read = ++readSequence;
    const isCurrent = () => get().selectionId === selectionId && get().selectedPath === path && read === readSequence;
    set({
      selectionId,
      selectedPath: path,
      loadingSelected: !samePath,
      loadError: null,
      fileMissing: samePath && previous.fileMissing,
      loaded: samePath ? previous.loaded : null,
      report: samePath ? previous.report : null,
    });
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        const opened = await fetchModel(path);
        if (!isCurrent()) return false;
        let report: Report | null;
        try {
          report = opened.model ? await fetchReport(path, opened.hash) : null;
        } catch (error) {
          if (!isCurrent()) return false;
          if (error instanceof ModelReadError && (error.status === 412 || error.status === 404)) continue;
          throw error;
        }
        if (!isCurrent()) return false;
        set({
          loaded: { model: opened.model as Model | null, errors: opened.errors, hash: opened.hash, yaml: opened.yaml },
          report,
          fileMissing: false,
          loadingSelected: false,
        });
        return true;
      }
      throw new Error("Model changed while opening. Reopen it to try again.");
    } catch (error) {
      if (isCurrent()) {
        const missing = error instanceof ModelReadError && error.status === 404;
        set({
          loadingSelected: false,
          fileMissing: missing || get().fileMissing,
          loadError: missing ? "Model not found on disk. Any open edits are kept." : errorMessage(error),
        });
      }
      return false;
    }
  },

  reload: async () => {
    const path = get().selectedPath;
    if (path) await get().selectModel(path);
  },

  clearSelection: () => {
    set({ selectionId: ++selectionSequence, selectedPath: null, loaded: null, report: null, loadingSelected: false, loadError: null, fileMissing: false });
  },

  modelOnDiskChanged: (path, hash) => {
    if (get().selectedPath === path) {
      if (pendingWatch?.path === path && pendingWatch.hash === hash && pendingWatch.read === readSequence) return;
      // Treat removal as a hint too: the file may already have been recreated.
      const loading = get().reload();
      const request = pendingWatch = { path, hash, read: readSequence };
      void loading.finally(() => { if (pendingWatch === request) pendingWatch = null; });
    }
    void get().loadModels();
  },

  reset: () => {
    listSequence++;
    pendingWatch = null;
    set({
      models: [],
      folders: [],
      loadingModels: false,
      listError: null,
      loadError: null,
      fileMissing: false,
      selectionId: ++selectionSequence,
      selectedPath: null,
      loaded: null,
      report: null,
      loadingSelected: false,
    });
  },
}));
