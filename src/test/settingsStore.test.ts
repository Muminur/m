import { describe, it, expect, vi, beforeEach } from "vitest";
import { toast } from "sonner";
import { useSettingsStore } from "@/stores/settingsStore";
import type { AppSettings } from "@/lib/types";

const mockInvoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => mockInvoke(...args),
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn() } }));

const DEFAULT_SETTINGS: AppSettings = {
  theme: "system",
  language: "en",
  defaultModelId: "base",
  networkPolicy: "allow_all",
  logsEnabled: true,
  watchFolders: [],
  showOnboarding: false,
};

const BACKEND_SETTINGS = {
  theme: "system" as const,
  language: "en",
  default_model_id: "base",
  network_policy: "allow_all" as const,
  logs_enabled: true,
  watch_folders: [],
  show_onboarding: false,
  global_shortcut_transcribe: undefined,
  global_shortcut_dictate: undefined,
  acceleration_backend: "auto" as const,
  auto_translate: true,
  auto_translate_target_lang: "ben_Beng",
};

describe("settingsStore", () => {
  beforeEach(() => {
    mockInvoke.mockReset();
    useSettingsStore.setState({
      settings: null,
      isLoading: false,
      error: null,
    });
  });

  describe("loadSettings", () => {
    it("sets isLoading then populates settings on success", async () => {
      mockInvoke.mockResolvedValue(BACKEND_SETTINGS);

      const promise = useSettingsStore.getState().loadSettings();
      expect(useSettingsStore.getState().isLoading).toBe(true);
      expect(useSettingsStore.getState().error).toBeNull();

      await promise;

      expect(useSettingsStore.getState().settings).toEqual({
        ...DEFAULT_SETTINGS,
        accelerationBackend: "auto",
        autoTranslate: true,
        autoTranslateTargetLang: "ben_Beng",
        globalShortcutTranscribe: undefined,
        globalShortcutDictate: undefined,
      });
      expect(useSettingsStore.getState().isLoading).toBe(false);
      expect(mockInvoke).toHaveBeenCalledWith("get_settings");
    });

    it("sets error on failure", async () => {
      mockInvoke.mockRejectedValue("backend error");

      await useSettingsStore.getState().loadSettings();

      expect(useSettingsStore.getState().error).toBe("backend error");
      expect(useSettingsStore.getState().isLoading).toBe(false);
      expect(useSettingsStore.getState().settings).toBeNull();
    });
  });

  describe("updateSettings", () => {
    it("maps camelCase keys to snake_case and updates state", async () => {
      const updatedSettings = { ...DEFAULT_SETTINGS, theme: "dark" as const };
      mockInvoke.mockResolvedValue(updatedSettings);

      await useSettingsStore.getState().updateSettings({ theme: "dark" });

      expect(mockInvoke).toHaveBeenCalledWith("update_settings", {
        updates: { theme: "dark" },
      });
      expect(useSettingsStore.getState().settings).toEqual(updatedSettings);
    });

    it("maps defaultModelId to default_model_id", async () => {
      mockInvoke.mockResolvedValue({ ...DEFAULT_SETTINGS, defaultModelId: "large" });

      await useSettingsStore.getState().updateSettings({ defaultModelId: "large" });

      expect(mockInvoke).toHaveBeenCalledWith("update_settings", {
        updates: { default_model_id: "large" },
      });
    });

    it("maps accelerationBackend to acceleration_backend", async () => {
      mockInvoke.mockResolvedValue({ ...DEFAULT_SETTINGS, accelerationBackend: "metal" });

      await useSettingsStore.getState().updateSettings({ accelerationBackend: "metal" });

      expect(mockInvoke).toHaveBeenCalledWith("update_settings", {
        updates: { acceleration_backend: "metal" },
      });
    });

    it("sends null when clearing an optional persisted setting", async () => {
      mockInvoke.mockResolvedValue({ ...BACKEND_SETTINGS, global_shortcut_dictate: null });

      await useSettingsStore.getState().updateSettings({ globalShortcutDictate: undefined });

      expect(mockInvoke).toHaveBeenCalledWith("update_settings", {
        updates: { global_shortcut_dictate: null },
      });
      expect(useSettingsStore.getState().settings?.globalShortcutDictate).toBeUndefined();
    });

    it("maps nested watch-folder model IDs in both directions", async () => {
      mockInvoke.mockResolvedValue({
        ...BACKEND_SETTINGS,
        watch_folders: [{ path: "/audio", model_id: "large", language: "bn", enabled: true }],
      });

      await useSettingsStore.getState().updateSettings({
        watchFolders: [{ path: "/audio", modelId: "large", language: "bn", enabled: true }],
      });

      expect(mockInvoke).toHaveBeenCalledWith("update_settings", {
        updates: {
          watch_folders: [{ path: "/audio", model_id: "large", language: "bn", enabled: true }],
        },
      });
      expect(useSettingsStore.getState().settings?.watchFolders).toEqual([
        { path: "/audio", modelId: "large", language: "bn", enabled: true },
      ]);
    });

    it("filters out unknown keys", async () => {
      mockInvoke.mockResolvedValue(DEFAULT_SETTINGS);

      await useSettingsStore
        .getState()
        .updateSettings({ unknownKey: "value" } as Partial<AppSettings>);

      expect(mockInvoke).toHaveBeenCalledWith("update_settings", {
        updates: {},
      });
    });

    it("sets error on failure", async () => {
      mockInvoke.mockRejectedValue("update failed");

      await expect(useSettingsStore.getState().updateSettings({ theme: "dark" })).rejects.toBe(
        "update failed"
      );

      expect(useSettingsStore.getState().error).toBe("update failed");
    });
  });

  describe("a save that fails", () => {
    it("is told to the user under one id, leaves the settings, and still rejects", async () => {
      vi.mocked(toast.error).mockClear();
      mockInvoke.mockResolvedValueOnce(BACKEND_SETTINGS);
      await useSettingsStore.getState().loadSettings();
      const inEffect = useSettingsStore.getState().settings;
      const held = { kind: "StorageError", detail: { code: "IoError", message: "File in use" } };
      mockInvoke.mockRejectedValue(held);

      await expect(useSettingsStore.getState().updateSettings({ theme: "dark" })).rejects.toBe(
        held
      );
      await expect(useSettingsStore.getState().updateSettings({ language: "de" })).rejects.toBe(
        held
      );

      expect(useSettingsStore.getState().settings).toBe(inEffect);
      expect(vi.mocked(toast.error).mock.calls).toEqual(
        Array(2).fill([
          "Your change could not be saved: File in use",
          { id: "settings-save-failed", duration: 8000 },
        ])
      );
    });

    it("says nothing when the save works", async () => {
      vi.mocked(toast.error).mockClear();
      mockInvoke.mockResolvedValueOnce(BACKEND_SETTINGS);

      await useSettingsStore.getState().updateSettings({ theme: "dark" });

      expect(toast.error).not.toHaveBeenCalled();
    });
  });
});
