/**
 * The paths that start work on their own wait to hear what the build can do. A
 * backend that never says must not stop them.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppSettings } from "@/lib/types";

type Handler = (event: { payload: unknown }) => void;

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  listeners: new Map<string, Handler>(),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: (event: string, handler: Handler) => {
    mocks.listeners.set(event, handler);
    return Promise.resolve(() => {});
  },
}));
vi.mock("sonner", () => ({
  toast: { info: vi.fn(), error: vi.fn(), success: vi.fn(), warning: vi.fn() },
}));

const SETTINGS = {
  autoTranslate: true,
  autoTranslateTargetLang: "ben_Beng",
  watchFolders: [{ path: "/watched", enabled: true }],
} as unknown as AppSettings;

/** Fresh modules: the bridges and the store keep state between calls. */
async function load() {
  vi.resetModules();
  const { handleRecordingStopped } = await import("@/lib/onRecordingStopped");
  const { initWatchFolderBridge } = await import("@/lib/watchFolderBridge");
  const { initAutoTranslate } = await import("@/lib/autoTranslate");
  const { useSettingsStore } = await import("@/stores/settingsStore");
  const { PLATFORM_ANSWER_TIMEOUT_MS } = await import("@/stores/platformStore");
  useSettingsStore.setState({ settings: SETTINGS });
  return {
    handleRecordingStopped,
    initWatchFolderBridge,
    initAutoTranslate,
    wait: () => vi.advanceTimersByTimeAsync(PLATFORM_ANSWER_TIMEOUT_MS),
  };
}

const commands = () => mocks.invoke.mock.calls.map(([command]) => command as string);
const emit = (event: string, payload: unknown) => mocks.listeners.get(event)?.({ payload });

beforeEach(() => {
  vi.useFakeTimers();
  mocks.listeners.clear();
  mocks.invoke.mockReset().mockImplementation((command: string) => {
    if (command === "get_platform_support") return new Promise(() => {});
    if (command === "list_models") {
      return Promise.resolve([
        { id: "base", displayName: "Base", isDownloaded: true, isDefault: true },
      ]);
    }
    if (command === "transcribe_file") {
      return Promise.resolve({ jobId: "job", transcriptId: "t1" });
    }
    if (command === "get_transcript") return Promise.resolve({ transcript: { language: "en" } });
    if (command === "list_translation_models") return Promise.resolve([{ isDownloaded: true }]);
    return Promise.resolve();
  });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("when the platform answer never arrives", () => {
  it("sends a stopped recording for transcription after the wait", async () => {
    const app = await load();

    app.handleRecordingStopped(vi.fn(), {
      recordingId: "rec",
      transcriptId: "t1",
      audioPath: "/rec/a.wav",
    } as never);
    await app.wait();

    expect(commands()).toContain("transcribe_file");
  });

  it("queues a watched file after the wait", async () => {
    const app = await load();
    await app.initWatchFolderBridge();

    emit("watch:file-detected", {
      eventId: "event",
      folderPath: "/watched",
      filePath: "/watched/one.wav",
      fileName: "one.wav",
      status: "detected",
    });
    await app.wait();

    expect(mocks.invoke).toHaveBeenCalledWith(
      "update_watch_folder_event_status",
      expect.objectContaining({ eventId: "event", status: "queued" })
    );
    expect(commands()).toContain("transcribe_file");
  });

  it("translates a finished transcription after the wait", async () => {
    const app = await load();
    await app.initAutoTranslate();

    emit("transcription:complete", { transcriptId: "t1" });
    await app.wait();

    expect(mocks.invoke).toHaveBeenCalledWith("translate_transcript", {
      transcriptId: "t1",
      targetLang: "ben_Beng",
    });
  });
});
