import { describe, it, expect, vi, beforeEach } from "vitest";
import { useModelStore } from "@/stores/modelStore";
import type { WhisperModel } from "@/lib/types";

const mockInvoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => mockInvoke(...args),
}));

// Capture listen callbacks for testing event handling
const eventCallbacks: Record<string, (event: { payload: unknown }) => void> = {};
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn((eventName: string, callback: (event: { payload: unknown }) => void) => {
    eventCallbacks[eventName] = callback;
    return Promise.resolve(() => {});
  }),
  emit: vi.fn(() => Promise.resolve()),
}));

const makeModel = (id: string, overrides?: Partial<WhisperModel>): WhisperModel => ({
  id,
  displayName: `Model ${id}`,
  fileSizeMb: 100,
  downloadUrl: `https://example.com/${id}`,
  isDownloaded: false,
  isDefault: false,
  supportsTdrz: false,
  supportsEnOnly: false,
  createdAt: 1700000000,
  ...overrides,
});

describe("modelStore", () => {
  beforeEach(() => {
    mockInvoke.mockReset();
    useModelStore.setState({
      models: [],
      downloadProgress: {},
      isLoading: false,
      error: null,
    });
  });

  describe("loadModels", () => {
    it("fetches models and updates state", async () => {
      const models = [makeModel("base"), makeModel("small", { isDownloaded: true })];
      mockInvoke.mockResolvedValue(models);

      await useModelStore.getState().loadModels();

      expect(mockInvoke).toHaveBeenCalledWith("list_models");
      expect(useModelStore.getState().models).toEqual(models);
      expect(useModelStore.getState().isLoading).toBe(false);
    });

    it("sets error on failure", async () => {
      mockInvoke.mockRejectedValue("load error");

      await useModelStore.getState().loadModels();

      expect(useModelStore.getState().error).toBe("load error");
      expect(useModelStore.getState().isLoading).toBe(false);
    });
  });

  describe("downloadModel", () => {
    it("calls invoke with modelId", async () => {
      mockInvoke.mockResolvedValue(undefined);

      await useModelStore.getState().downloadModel("base");

      expect(mockInvoke).toHaveBeenCalledWith("download_model", { modelId: "base" });
    });

    it("sets error on failure", async () => {
      mockInvoke.mockRejectedValue("download failed");

      await useModelStore.getState().downloadModel("base");

      expect(useModelStore.getState().error).toBe("download failed");
    });
  });

  describe("cancelDownload", () => {
    it("calls invoke and removes progress entry", async () => {
      useModelStore.setState({
        downloadProgress: {
          base: { modelId: "base", bytesDownloaded: 50, totalBytes: 100, percentage: 50 },
        },
      });
      mockInvoke.mockResolvedValue(undefined);

      await useModelStore.getState().cancelDownload("base");

      expect(mockInvoke).toHaveBeenCalledWith("cancel_model_download", { modelId: "base" });
      expect(useModelStore.getState().downloadProgress).not.toHaveProperty("base");
    });

    const rejection = (code: string, message: string) => ({
      kind: "ModelError",
      detail: { code, message },
    });
    /** What the backend answers when no download of the model is running. */
    const nothingToCancel = rejection("NotFound", "No active download for model 'base'");
    const downloading = () =>
      useModelStore.setState({
        downloadProgress: {
          base: { modelId: "base", bytesDownloaded: 50, totalBytes: 100, percentage: 50 },
        },
      });

    it("shows no error for a second cancel that follows at once", async () => {
      downloading();
      mockInvoke.mockResolvedValueOnce(undefined).mockRejectedValueOnce(nothingToCancel);
      const { cancelDownload } = useModelStore.getState();

      await Promise.all([cancelDownload("base"), cancelDownload("base")]);

      expect(useModelStore.getState().error).toBeNull();
      expect(useModelStore.getState().downloadProgress).not.toHaveProperty("base");
    });

    it("drops the progress of a download it finds gone, but reports other failures", async () => {
      downloading();
      mockInvoke.mockRejectedValueOnce(rejection("DownloadFailed", "Could not stop the download"));

      await useModelStore.getState().cancelDownload("base");

      expect(useModelStore.getState().error).toBe("Could not stop the download");
      expect(useModelStore.getState().downloadProgress).toHaveProperty("base");

      useModelStore.setState({ error: null });
      mockInvoke.mockRejectedValueOnce(nothingToCancel);
      await useModelStore.getState().cancelDownload("base");

      expect(useModelStore.getState().error).toBeNull();
      expect(useModelStore.getState().downloadProgress).not.toHaveProperty("base");
    });
  });

  describe("deleteModel", () => {
    it("calls invoke and reloads models", async () => {
      mockInvoke.mockImplementation((cmd: string) => {
        if (cmd === "list_models") return Promise.resolve([]);
        return Promise.resolve();
      });

      await useModelStore.getState().deleteModel("base");

      expect(mockInvoke).toHaveBeenCalledWith("delete_model", { modelId: "base" });
    });
  });

  describe("setDefaultModel", () => {
    it("calls invoke and updates isDefault in state", async () => {
      useModelStore.setState({
        models: [
          makeModel("base", { isDefault: true, isDownloaded: true }),
          makeModel("small", { isDownloaded: true }),
        ],
      });
      mockInvoke.mockResolvedValue(undefined);

      await useModelStore.getState().setDefaultModel("small");

      expect(mockInvoke).toHaveBeenCalledWith("set_default_model", { modelId: "small" });
      const models = useModelStore.getState().models;
      expect(models.find((m) => m.id === "base")!.isDefault).toBe(false);
      expect(models.find((m) => m.id === "small")!.isDefault).toBe(true);
    });

    it("answers with the reason when it fails, and keeps the default", async () => {
      useModelStore.setState({
        models: [
          makeModel("base", { isDefault: true, isDownloaded: true }),
          makeModel("small", { isDownloaded: true }),
        ],
      });
      mockInvoke.mockResolvedValueOnce(undefined);
      await expect(useModelStore.getState().setDefaultModel("base")).resolves.toBeNull();
      mockInvoke.mockRejectedValueOnce("database is locked");

      await expect(useModelStore.getState().setDefaultModel("small")).resolves.toBe(
        "database is locked"
      );

      const { models, error } = useModelStore.getState();
      expect(models.find((m) => m.id === "base")!.isDefault).toBe(true);
      expect(models.find((m) => m.id === "small")!.isDefault).toBe(false);
      expect(error).toBe("database is locked");
    });
  });

  describe("event listeners", () => {
    it("updates downloadProgress on download-progress event", async () => {
      mockInvoke.mockResolvedValue([]);
      await useModelStore.getState().loadModels();

      // Simulate event
      eventCallbacks["model:download-progress"]?.({
        payload: {
          modelId: "base",
          bytesDownloaded: 50000,
          totalBytes: 100000,
          percentage: 50,
        },
      });

      expect(useModelStore.getState().downloadProgress["base"]).toEqual({
        modelId: "base",
        bytesDownloaded: 50000,
        totalBytes: 100000,
        percentage: 50,
      });
    });

    it("clears progress on download-complete event", async () => {
      mockInvoke.mockResolvedValue([]);
      await useModelStore.getState().loadModels();

      useModelStore.setState({
        downloadProgress: {
          base: { modelId: "base", bytesDownloaded: 100, totalBytes: 100, percentage: 100 },
        },
      });

      eventCallbacks["model:download-complete"]?.({
        payload: { modelId: "base" },
      });

      expect(useModelStore.getState().downloadProgress).not.toHaveProperty("base");
    });

    it("clears progress and sets error on download-error event", async () => {
      mockInvoke.mockResolvedValue([]);
      await useModelStore.getState().loadModels();

      useModelStore.setState({
        downloadProgress: {
          base: { modelId: "base", bytesDownloaded: 50, totalBytes: 100, percentage: 50 },
        },
      });

      eventCallbacks["model:download-error"]?.({
        payload: { modelId: "base", error: "network failure" },
      });

      expect(useModelStore.getState().downloadProgress).not.toHaveProperty("base");
      expect(useModelStore.getState().error).toBe("network failure");
    });

    it.each([
      [true, "Model error: Download cancelled", null],
      [false, "Download failed: connection reset", "Download failed: connection reset"],
    ])(
      "on download-error with cancelled: %s, clears the progress and reports accordingly",
      async (cancelled, error, reported) => {
        mockInvoke.mockResolvedValue([]);
        await useModelStore.getState().loadModels();
        useModelStore.setState({
          downloadProgress: {
            base: { modelId: "base", bytesDownloaded: 50, totalBytes: 100, percentage: 50 },
          },
        });

        eventCallbacks["model:download-error"]?.({
          payload: { modelId: "base", error, cancelled },
        });

        expect(useModelStore.getState().downloadProgress).not.toHaveProperty("base");
        expect(useModelStore.getState().error).toBe(reported);
      }
    );
  });
});
