import { create } from "zustand";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { WhisperModel } from "@/lib/types";
import { formatError } from "@/lib/formatError";

interface DownloadProgress {
  modelId: string;
  bytesDownloaded: number;
  totalBytes: number;
  percentage: number;
}

interface ModelState {
  models: WhisperModel[];
  downloadProgress: Record<string, DownloadProgress>;
  isLoading: boolean;
  error: string | null;

  loadModels: () => Promise<void>;
  downloadModel: (modelId: string) => Promise<void>;
  cancelDownload: (modelId: string) => Promise<void>;
  deleteModel: (modelId: string) => Promise<void>;
  /** Resolves to why it failed, or to null. The reason is in `error` too. */
  setDefaultModel: (modelId: string) => Promise<string | null>;
  initEventListeners: () => void;
}

let listenersInitialized = false;

/** `cancel_model_download` fails this way when no download of the model is running. */
function isNothingToCancel(error: unknown): boolean {
  const { kind, detail } = (error ?? {}) as { kind?: string; detail?: { code?: string } };
  return kind === "ModelError" && detail?.code === "NotFound";
}

export const useModelStore = create<ModelState>((set, get) => ({
  models: [],
  downloadProgress: {},
  isLoading: false,
  error: null,

  loadModels: async () => {
    get().initEventListeners();
    set({ isLoading: true, error: null });
    try {
      const models = await invoke<WhisperModel[]>("list_models");
      set({ models, isLoading: false });
    } catch (err) {
      set({ error: formatError(err), isLoading: false });
    }
  },

  downloadModel: async (modelId: string) => {
    try {
      await invoke("download_model", { modelId });
    } catch (err) {
      set({ error: formatError(err) });
    }
  },

  cancelDownload: async (modelId: string) => {
    try {
      await invoke("cancel_model_download", { modelId });
    } catch (err) {
      // A second cancel, or one that comes after the download has ended, finds
      // nothing to stop. That is what was asked for, so it is no error.
      if (!isNothingToCancel(err)) {
        set({ error: formatError(err) });
        return;
      }
    }
    set((s) => {
      const progress = { ...s.downloadProgress };
      delete progress[modelId];
      return { downloadProgress: progress };
    });
  },

  deleteModel: async (modelId: string) => {
    try {
      await invoke("delete_model", { modelId });
      await get().loadModels();
    } catch (err) {
      set({ error: formatError(err) });
    }
  },

  setDefaultModel: async (modelId: string) => {
    try {
      await invoke("set_default_model", { modelId });
      set((s) => ({
        models: s.models.map((m) => ({ ...m, isDefault: m.id === modelId })),
      }));
      return null;
    } catch (err) {
      const error = formatError(err);
      set({ error });
      return error;
    }
  },

  initEventListeners: () => {
    if (listenersInitialized) return;
    listenersInitialized = true;

    listen<DownloadProgress>("model:download-progress", (event) => {
      const { modelId, bytesDownloaded, totalBytes, percentage } = event.payload;
      set((s) => ({
        downloadProgress: {
          ...s.downloadProgress,
          [modelId]: { modelId, bytesDownloaded, totalBytes, percentage },
        },
      }));
    });

    listen<{ modelId: string }>("model:download-complete", (event) => {
      const { modelId } = event.payload;
      set((s) => {
        const progress = { ...s.downloadProgress };
        delete progress[modelId];
        return { downloadProgress: progress };
      });
      get().loadModels();
    });

    listen<{ modelId: string; error: string; cancelled?: boolean }>(
      "model:download-error",
      (event) => {
        const { modelId, error, cancelled } = event.payload;
        set((s) => {
          const progress = { ...s.downloadProgress };
          delete progress[modelId];
          // A cancel the user asked for also ends the download here, but is no failure.
          return cancelled === true
            ? { downloadProgress: progress }
            : { downloadProgress: progress, error };
        });
      }
    );
  },
}));
