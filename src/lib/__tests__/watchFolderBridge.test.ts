import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppSettings, WhisperModel } from "../types";
import i18n from "@/i18n";

// Hoisted: importing the translator above already loads the mocked modules.
const { invokeMock, listenMock } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
  listenMock: vi.fn(),
}));
const toastInfo = vi.fn();
const toastSuccess = vi.fn();
const toastError = vi.fn();
const loadSettings = vi.fn();
type Handler = (event: { payload: unknown }) => void;
/** Every native listener, per event, oldest first. */
const listenerMap = new Map<string, Handler[]>();
const unlistenMocks: ReturnType<typeof vi.fn>[] = [];

let settings: AppSettings | null;
let settingsError: string | null;

vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));
vi.mock("@tauri-apps/api/event", () => ({ listen: listenMock }));
vi.mock("sonner", () => ({
  toast: {
    info: toastInfo,
    success: toastSuccess,
    error: toastError,
  },
}));
vi.mock("@/stores/settingsStore", () => ({
  useSettingsStore: {
    getState: () => ({ settings, error: settingsError, loadSettings }),
  },
}));

const baseModel: WhisperModel = {
  id: "base",
  displayName: "Base",
  fileSizeMb: 142,
  downloadUrl: "https://example.invalid/base.bin",
  isDownloaded: true,
  isDefault: true,
  supportsTdrz: false,
  supportsEnOnly: false,
  createdAt: 1,
};

const smallModel: WhisperModel = {
  ...baseModel,
  id: "small",
  displayName: "Small",
  isDefault: false,
};

function defaultSettings(): AppSettings {
  return {
    theme: "system",
    language: "en",
    networkPolicy: "allow_all",
    logsEnabled: true,
    watchFolders: [
      {
        path: "/watched",
        modelId: "small",
        language: "BN",
        enabled: true,
      },
    ],
    showOnboarding: false,
  };
}

async function emit(event: string, payload: unknown) {
  [...(listenerMap.get(event) ?? [])].forEach((handler) => handler({ payload }));
  await Promise.resolve();
}

describe("watchFolderBridge", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
    vi.resetModules();
    vi.clearAllMocks();
    listenerMap.clear();
    unlistenMocks.length = 0;
    settings = defaultSettings();
    settingsError = null;

    listenMock.mockImplementation((event: string, callback: Handler) => {
      listenerMap.set(event, [...(listenerMap.get(event) ?? []), callback]);
      const unlisten = vi.fn(() => {
        const rest = (listenerMap.get(event) ?? []).filter((handler) => handler !== callback);
        listenerMap.set(event, rest);
      });
      unlistenMocks.push(unlisten);
      return Promise.resolve(unlisten);
    });
    invokeMock.mockImplementation((command: string) => {
      if (command === "list_models") return Promise.resolve([baseModel, smallModel]);
      if (command === "transcribe_file") {
        return Promise.resolve({ jobId: "job-1", transcriptId: "transcript-1" });
      }
      return Promise.resolve(undefined);
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("shares one native listener set across multiple lifecycle consumers", async () => {
    const { initWatchFolderBridge } = await import("../watchFolderBridge");
    const disposeFirst = await initWatchFolderBridge();
    const disposeSecond = await initWatchFolderBridge();

    expect(listenMock).toHaveBeenCalledTimes(4);
    disposeFirst();
    expect(unlistenMocks.every((unlisten) => !unlisten.mock.calls.length)).toBe(true);

    disposeSecond();
    expect(unlistenMocks.every((unlisten) => unlisten.mock.calls.length === 1)).toBe(true);
  });

  it("uses the folder model and language and reports completion without navigating", async () => {
    const { initWatchFolderBridge } = await import("../watchFolderBridge");
    const dispose = await initWatchFolderBridge();

    // Rust currently serializes this event with snake_case fields; the bridge
    // accepts that native payload as well as camelCase for forward compatibility.
    await emit("watch:file-detected", {
      folder_path: "/watched",
      file_path: "/watched/interview.MP3",
      file_name: "interview.MP3",
      status: "detected",
    });

    await vi.waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("transcribe_file", {
        audioPath: "/watched/interview.MP3",
        modelId: "small",
        params: expect.objectContaining({ language: "bn" }),
        existingTranscriptId: null,
      });
    });
    expect(toastInfo).toHaveBeenCalledWith(
      expect.stringContaining("Transcribing interview.MP3 with Small"),
      expect.any(Object)
    );

    await emit("transcription:complete", {
      jobId: "job-1",
      transcriptId: "transcript-1",
    });
    expect(toastSuccess).toHaveBeenCalledWith(
      expect.stringContaining("Finished transcribing interview.MP3"),
      expect.any(Object)
    );

    dispose();
  });

  it("falls back to the downloaded default when the configured model is unavailable", async () => {
    const { initWatchFolderBridge } = await import("../watchFolderBridge");
    const dispose = await initWatchFolderBridge();
    invokeMock.mockImplementation((command: string) => {
      if (command === "list_models") return Promise.resolve([baseModel]);
      if (command === "transcribe_file") {
        return Promise.resolve({ jobId: "job-1", transcriptId: "transcript-1" });
      }
      return Promise.resolve(undefined);
    });

    await emit("watch:file-detected", {
      folderPath: "/watched",
      filePath: "/watched/fallback.wav",
      fileName: "fallback.wav",
      status: "detected",
    });

    await vi.waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith(
        "transcribe_file",
        expect.objectContaining({ modelId: "base" })
      );
    });
    expect(toastInfo).toHaveBeenCalledWith(
      '[small] is unavailable for watch folder "/watched". Using "Base" instead.',
      { duration: 8_000 }
    );
    dispose();
  });

  it("uses the selected language for lifecycle notifications", async () => {
    await i18n.changeLanguage("nl");
    const { initWatchFolderBridge } = await import("../watchFolderBridge");
    const dispose = await initWatchFolderBridge();

    await emit("watch:file-detected", {
      folderPath: "/watched",
      filePath: "/watched/interview.wav",
      fileName: "interview.wav",
      status: "detected",
    });

    await vi.waitFor(() => {
      expect(toastInfo).toHaveBeenCalledWith("interview.wav wordt met Small getranscribeerd…", {
        duration: 4_000,
      });
    });
    dispose();
  });

  it("serializes detected files and suppresses duplicate in-flight paths", async () => {
    const { initWatchFolderBridge } = await import("../watchFolderBridge");
    const dispose = await initWatchFolderBridge();
    let nextJob = 0;
    invokeMock.mockImplementation((command: string) => {
      if (command === "list_models") return Promise.resolve([baseModel, smallModel]);
      if (command === "transcribe_file") {
        nextJob += 1;
        return Promise.resolve({
          jobId: `job-${nextJob}`,
          transcriptId: `transcript-${nextJob}`,
        });
      }
      return Promise.resolve(undefined);
    });

    const first = {
      folderPath: "/watched",
      filePath: "/watched/one.wav",
      fileName: "one.wav",
      status: "detected",
    };
    await emit("watch:file-detected", first);
    await emit("watch:file-detected", first);
    await emit("watch:file-detected", {
      ...first,
      filePath: "/watched/two.wav",
      fileName: "two.wav",
    });

    await vi.waitFor(() => {
      expect(
        invokeMock.mock.calls.filter(([command]) => command === "transcribe_file")
      ).toHaveLength(1);
    });

    await emit("transcription:complete", {
      jobId: "job-1",
      transcriptId: "transcript-1",
    });
    await vi.waitFor(() => {
      expect(
        invokeMock.mock.calls.filter(([command]) => command === "transcribe_file")
      ).toHaveLength(2);
    });
    expect(invokeMock).toHaveBeenLastCalledWith(
      "transcribe_file",
      expect.objectContaining({ audioPath: "/watched/two.wav" })
    );
    dispose();
  });

  it("ignores unsupported files and reports missing-model failures", async () => {
    const { initWatchFolderBridge } = await import("../watchFolderBridge");
    const dispose = await initWatchFolderBridge();

    await emit("watch:file-detected", {
      folderPath: "/watched",
      filePath: "/watched/notes.txt",
      fileName: "notes.txt",
      status: "detected",
    });
    expect(invokeMock).not.toHaveBeenCalled();

    invokeMock.mockImplementation((command: string) => {
      if (command === "list_models") return Promise.resolve([]);
      return Promise.resolve(undefined);
    });
    await emit("watch:file-detected", {
      folderPath: "/watched",
      filePath: "/watched/audio.oga",
      fileName: "audio.oga",
      status: "detected",
    });

    await vi.waitFor(() => {
      expect(toastError).toHaveBeenCalledWith(
        expect.stringContaining("No transcription model is downloaded"),
        expect.any(Object)
      );
    });
    expect(invokeMock.mock.calls.some(([command]) => command === "transcribe_file")).toBe(false);
    dispose();
  });

  it("recording_is_not_starved_by_watch_queue", async () => {
    vi.useFakeTimers();
    // One transcription slot, as in the backend.
    let slot: string | null = null;
    let jobCount = 0;
    const accepted: string[] = [];
    invokeMock.mockImplementation((command: string, args?: Record<string, string>) => {
      if (command === "list_models") return Promise.resolve([baseModel, smallModel]);
      if (command !== "transcribe_file") return Promise.resolve(undefined);
      if (slot) {
        return Promise.reject({
          kind: "TranscriptionError",
          detail: { message: "A transcription job is already running" },
        });
      }
      slot = `job-${++jobCount}`;
      accepted.push(args?.audioPath ?? "");
      return Promise.resolve({ jobId: slot, transcriptId: args?.existingTranscriptId ?? slot });
    });
    const settle = () => vi.advanceTimersByTimeAsync(0);
    /** End a job; each listener handles the event in turn, the watch bridge's first. */
    async function finish(jobId: string, transcriptId: string) {
      slot = null;
      for (const handler of [...(listenerMap.get("transcription:complete") ?? [])]) {
        handler({ payload: { jobId, transcriptId } });
        await settle();
      }
    }
    const detected = (name: string) => ({
      folderPath: "/watched",
      filePath: `/watched/${name}`,
      fileName: name,
      status: "detected",
    });

    const { initWatchFolderBridge } = await import("../watchFolderBridge");
    const { startTranscriptionInBackground } = await import("../autoTranscribe");
    const dispose = await initWatchFolderBridge();
    await emit("watch:file-detected", detected("one.wav"));
    await emit("watch:file-detected", detected("two.wav"));
    await settle();

    // A recording stops while the first watch file is being transcribed.
    await startTranscriptionInBackground("/rec/talk.wav", "rec-1");
    await finish("job-1", "job-1");

    expect(accepted).toEqual(["/watched/one.wav", "/rec/talk.wav"]);

    await finish("job-2", "rec-1");
    await vi.advanceTimersByTimeAsync(1_000);

    expect(accepted).toEqual(["/watched/one.wav", "/rec/talk.wav", "/watched/two.wav"]);
    dispose();
  });

  it("backs off while another job holds the slot and resumes when that job ends", async () => {
    vi.useFakeTimers();
    let busy = true;
    invokeMock.mockImplementation((command: string) => {
      if (command === "list_models") return Promise.resolve([baseModel, smallModel]);
      if (command !== "transcribe_file") return Promise.resolve(undefined);
      return busy
        ? Promise.reject("A transcription job is already running")
        : Promise.resolve({ jobId: "job-1", transcriptId: "transcript-1" });
    });
    const attempts = () =>
      invokeMock.mock.calls.filter(([command]) => command === "transcribe_file").length;
    const { initWatchFolderBridge } = await import("../watchFolderBridge");
    const dispose = await initWatchFolderBridge();

    await emit("watch:file-detected", {
      folderPath: "/watched",
      filePath: "/watched/one.wav",
      fileName: "one.wav",
      status: "detected",
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(attempts()).toBe(1);
    for (const seconds of [1, 2, 4, 8, 16, 30, 30]) {
      const before = attempts();
      await vi.advanceTimersByTimeAsync(seconds * 1000 - 1);
      expect(attempts()).toBe(before);
      await vi.advanceTimersByTimeAsync(1);
      expect(attempts()).toBe(before + 1);
    }

    busy = false;
    await emit("transcription:complete", { jobId: "other-job", transcriptId: "other" });
    await vi.advanceTimersByTimeAsync(100);

    expect(toastInfo).toHaveBeenCalledWith(
      expect.stringContaining("Transcribing one.wav"),
      expect.any(Object)
    );
    dispose();
  });

  it("shows the fallback-model toast once per file, not once per busy retry", async () => {
    vi.useFakeTimers();
    let busy = true;
    let jobCount = 0;
    invokeMock.mockImplementation((command: string) => {
      if (command === "list_models") return Promise.resolve([baseModel]);
      if (command !== "transcribe_file") return Promise.resolve(undefined);
      if (busy) return Promise.reject("A transcription job is already running");
      jobCount += 1;
      return Promise.resolve({ jobId: `job-${jobCount}`, transcriptId: `transcript-${jobCount}` });
    });
    const fallbackToasts = () =>
      toastInfo.mock.calls.filter(([message]) => String(message).includes("is unavailable"));
    const attempts = () =>
      invokeMock.mock.calls.filter(([command]) => command === "transcribe_file").length;
    const { initWatchFolderBridge } = await import("../watchFolderBridge");
    const dispose = await initWatchFolderBridge();

    for (const name of ["one.wav", "two.wav"]) {
      await emit("watch:file-detected", {
        folderPath: "/watched",
        filePath: `/watched/${name}`,
        fileName: name,
        status: "detected",
      });
    }
    await vi.advanceTimersByTimeAsync(3_000);
    expect(attempts()).toBeGreaterThan(2);
    expect(fallbackToasts()).toHaveLength(1);

    busy = false;
    await emit("transcription:complete", { jobId: "other-job", transcriptId: "other" });
    await vi.advanceTimersByTimeAsync(100);
    await emit("transcription:complete", { jobId: "job-1", transcriptId: "transcript-1" });
    await vi.advanceTimersByTimeAsync(0);

    // The second file is told about its own fallback.
    expect(jobCount).toBe(2);
    expect(fallbackToasts()).toHaveLength(2);
    dispose();
  });

  it("gives the failure toast the job's id", async () => {
    const { initWatchFolderBridge } = await import("../watchFolderBridge");
    const dispose = await initWatchFolderBridge();

    await emit("watch:file-detected", {
      folderPath: "/watched",
      filePath: "/watched/broken.wav",
      fileName: "broken.wav",
      status: "detected",
    });
    await vi.waitFor(() => expect(toastInfo).toHaveBeenCalled());
    await emit("transcription:error", {
      jobId: "job-1",
      transcriptId: "transcript-1",
      error: "decoder failed",
    });

    expect(toastError).toHaveBeenCalledWith("Could not transcribe broken.wav: decoder failed", {
      duration: 10_000,
      id: "transcription-error-job-1",
    });
    dispose();
  });

  it.each([
    ["transcription:error", { error: "decoder failed" }],
    ["transcription:cancelled", {}],
  ])("records no transcript id for the watch event after %s", async (event, extra) => {
    const { initWatchFolderBridge } = await import("../watchFolderBridge");
    const dispose = await initWatchFolderBridge();

    await emit("watch:file-detected", {
      eventId: "event-1",
      folderPath: "/watched",
      filePath: "/watched/broken.wav",
      fileName: "broken.wav",
      status: "detected",
    });
    await vi.waitFor(() => {
      expect(toastInfo).toHaveBeenCalledWith(
        expect.stringContaining("Transcribing broken.wav"),
        expect.any(Object)
      );
    });
    await emit(event, { jobId: "job-1", transcriptId: "transcript-1", ...extra });

    expect(invokeMock).toHaveBeenCalledWith("update_watch_folder_event_status", {
      eventId: "event-1",
      status: "failed",
      transcriptId: null,
      errorMessage: expect.any(String),
    });
    dispose();
  });
});
