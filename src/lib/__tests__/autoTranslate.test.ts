import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from "vitest";

// ── Mocks ────────────────────────────────────────────────────────────────────
const invokeMock = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

const listenMock = vi.fn();
vi.mock("@tauri-apps/api/event", () => ({
  listen: (...args: unknown[]) => listenMock(...args),
}));

const toastWarning = vi.fn();
const toastError = vi.fn();
vi.mock("sonner", () => ({
  toast: {
    warning: (...a: unknown[]) => toastWarning(...a),
    error: (...a: unknown[]) => toastError(...a),
  },
}));

const MAC_AGENT = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15";
const WINDOWS_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Edg/140.0";
let userAgent: MockInstance | undefined;

function runningOn(agent: string) {
  userAgent = vi.spyOn(window.navigator, "userAgent", "get").mockReturnValue(agent);
}

let currentSettings: {
  autoTranslate?: boolean;
  autoTranslateTargetLang?: string;
} | null = null;
vi.mock("@/stores/settingsStore", () => ({
  useSettingsStore: {
    getState: () => ({ settings: currentSettings }),
  },
}));

// Capture registered listeners by event name so we can invoke them directly.
const listenerMap = new Map<string, (e: { payload: unknown }) => void>();

async function loadModule() {
  vi.resetModules();
  listenerMap.clear();
  listenMock.mockReset();
  listenMock.mockImplementation((event: string, cb: (e: { payload: unknown }) => void) => {
    listenerMap.set(event, cb);
    return Promise.resolve(() => {});
  });
  const mod = await import("../autoTranslate");
  await mod.initAutoTranslate();
  return mod;
}

/** Fire the transcription:complete listener and let its async body settle. */
async function fireComplete(transcriptId: string) {
  listenerMap.get("transcription:complete")?.({ payload: { transcriptId } });
  // Flush the microtask chain inside handleTranscriptionComplete.
  await new Promise((r) => setTimeout(r, 0));
}

describe("autoTranslate", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    toastWarning.mockReset();
    toastError.mockReset();
    currentSettings = null;
  });

  afterEach(() => userAgent?.mockRestore());

  it("does nothing when autoTranslate is disabled", async () => {
    currentSettings = { autoTranslate: false, autoTranslateTargetLang: "ben_Beng" };
    await loadModule();
    await fireComplete("tx1");
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it("does nothing when no target language is set", async () => {
    currentSettings = { autoTranslate: true, autoTranslateTargetLang: undefined };
    await loadModule();
    await fireComplete("tx1");
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it("skips translation when source language equals target", async () => {
    currentSettings = { autoTranslate: true, autoTranslateTargetLang: "eng_Latn" };
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "get_transcript") return Promise.resolve({ transcript: { language: "en" } });
      return Promise.resolve([]);
    });
    await loadModule();
    await fireComplete("tx1");
    expect(invokeMock).not.toHaveBeenCalledWith("translate_transcript", expect.anything());
    // Should not even reach list_translation_models.
    expect(invokeMock).not.toHaveBeenCalledWith("list_translation_models");
  });

  it("prompts (no throw) when the model is not downloaded", async () => {
    runningOn(MAC_AGENT);
    currentSettings = { autoTranslate: true, autoTranslateTargetLang: "ben_Beng" };
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "get_transcript") return Promise.resolve({ transcript: { language: "en" } });
      if (cmd === "list_translation_models")
        return Promise.resolve([{ id: "nllb", isDownloaded: false }]);
      return Promise.resolve([]);
    });
    await loadModule();
    await fireComplete("tx1");
    expect(invokeMock).not.toHaveBeenCalledWith("translate_transcript", expect.anything());
    expect(toastWarning).toHaveBeenCalledWith(expect.stringContaining("download it"), {
      duration: 8000,
    });
  });

  it("translates when enabled, model present, and source differs from target", async () => {
    currentSettings = { autoTranslate: true, autoTranslateTargetLang: "ben_Beng" };
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "get_transcript") return Promise.resolve({ transcript: { language: "en" } });
      if (cmd === "list_translation_models")
        return Promise.resolve([{ id: "nllb", isDownloaded: true }]);
      return Promise.resolve([]);
    });
    await loadModule();
    await fireComplete("tx7");
    expect(invokeMock).toHaveBeenCalledWith("translate_transcript", {
      transcriptId: "tx7",
      targetLang: "ben_Beng",
    });
  });

  it("translates when the source language is unknown/empty", async () => {
    currentSettings = { autoTranslate: true, autoTranslateTargetLang: "ben_Beng" };
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "get_transcript") return Promise.resolve({ transcript: { language: null } });
      if (cmd === "list_translation_models")
        return Promise.resolve([{ id: "nllb", isDownloaded: true }]);
      return Promise.resolve([]);
    });
    await loadModule();
    await fireComplete("tx8");
    expect(invokeMock).toHaveBeenCalledWith("translate_transcript", {
      transcriptId: "tx8",
      targetLang: "ben_Beng",
    });
  });

  it("says once that offline translation needs macOS, without suggesting a download", async () => {
    runningOn(WINDOWS_AGENT);
    currentSettings = { autoTranslate: true, autoTranslateTargetLang: "ben_Beng" };
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "get_transcript") return Promise.resolve({ transcript: { language: "en" } });
      if (cmd === "list_translation_models")
        return Promise.resolve([{ id: "nllb", isDownloaded: false }]);
      return Promise.resolve([]);
    });
    await loadModule();
    await fireComplete("tx1");
    await fireComplete("tx2");

    expect(toastWarning).toHaveBeenCalledOnce();
    expect(toastWarning).toHaveBeenCalledWith(expect.stringContaining("only available on macOS"), {
      duration: 8000,
    });
    expect(toastWarning.mock.calls[0][0]).not.toMatch(/download/i);
    expect(invokeMock).not.toHaveBeenCalledWith("translate_transcript", expect.anything());
  });

  it("believes the backend over the browser about offline translation", async () => {
    runningOn(MAC_AGENT);
    currentSettings = { autoTranslate: true, autoTranslateTargetLang: "ben_Beng" };
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "get_platform_support") {
        return Promise.resolve({
          os: "linux",
          transcription: false,
          translation: false,
          secureStorage: false,
        });
      }
      if (cmd === "get_transcript") return Promise.resolve({ transcript: { language: "en" } });
      if (cmd === "list_translation_models")
        return Promise.resolve([{ id: "nllb", isDownloaded: true }]);
      return Promise.resolve([]);
    });
    await loadModule();
    await fireComplete("tx1");
    await fireComplete("tx2");

    expect(invokeMock).not.toHaveBeenCalledWith("translate_transcript", expect.anything());
    expect(toastWarning).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("only available on macOS"),
      { duration: 8000 }
    );
    expect(toastError).not.toHaveBeenCalled();
  });

  it("shows a toast when the translation fails", async () => {
    currentSettings = { autoTranslate: true, autoTranslateTargetLang: "ben_Beng" };
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "get_transcript") return Promise.resolve({ transcript: { language: "xx" } });
      if (cmd === "list_translation_models")
        return Promise.resolve([{ id: "nllb", isDownloaded: true }]);
      return Promise.reject({
        kind: "StorageError",
        detail: { code: "DatabaseError", message: "unsupported translation source language: xx" },
      });
    });
    await loadModule();
    await fireComplete("tx9");

    expect(toastError).toHaveBeenCalledWith(
      "Auto-translate failed: unsupported translation source language: xx",
      { duration: 10000 }
    );
  });

  it("shows a toast when the translation cannot be prepared", async () => {
    currentSettings = { autoTranslate: true, autoTranslateTargetLang: "ben_Beng" };
    invokeMock.mockRejectedValue(new Error("database is locked"));
    await loadModule();
    await fireComplete("tx10");

    expect(toastError).toHaveBeenCalledWith("Auto-translate failed: database is locked", {
      duration: 10000,
    });
  });
});
