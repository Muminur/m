/**
 * The paths that start a transcription on their own, on a build without the
 * speech engine: none may try, and none may raise an error each time.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

type Handler = (event: { payload: unknown }) => void;

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  listen: vi.fn(),
  listeners: new Map<string, Handler>(),
  toast: { info: vi.fn(), error: vi.fn(), success: vi.fn(), warning: vi.fn() },
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: mocks.listen }));
vi.mock("sonner", () => ({ toast: mocks.toast }));

const WINDOWS = {
  os: "windows",
  transcription: false,
  translation: false,
  secureStorage: false,
};

const SAVED = "The audio was saved. Transcription is not available on Windows in this version.";

let answer: Promise<unknown>;

/** Fresh modules: the bridges and the store keep state between calls. */
async function load() {
  vi.resetModules();
  const { startTranscriptionInBackground } = await import("@/lib/autoTranscribe");
  const { handleRecordingStopped } = await import("@/lib/onRecordingStopped");
  const { initWatchFolderBridge } = await import("@/lib/watchFolderBridge");
  const { usePlatformStore } = await import("@/stores/platformStore");
  const { useTranscriptionJobStore } = await import("@/stores/transcriptionJobStore");
  const { useTranscribingStore } = await import("@/stores/transcribingStore");
  return {
    startTranscriptionInBackground,
    handleRecordingStopped,
    initWatchFolderBridge,
    platform: usePlatformStore,
    jobs: () => useTranscriptionJobStore.getState().jobsByTranscript,
    transcribing: () => useTranscribingStore.getState().pending,
  };
}

const commands = () => mocks.invoke.mock.calls.map(([command]) => command as string);
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

function detect(name: string) {
  mocks.listeners.get("watch:file-detected")?.({
    payload: {
      eventId: `event-${name}`,
      folderPath: "/watched",
      filePath: `/watched/${name}`,
      fileName: name,
      status: "detected",
    },
  });
}

beforeEach(() => {
  answer = Promise.resolve(WINDOWS);
  mocks.listeners.clear();
  mocks.invoke.mockReset().mockImplementation((command: string) => {
    if (command === "get_platform_support") return answer;
    return Promise.reject(new Error(`Unexpected command: ${command}`));
  });
  mocks.listen.mockReset().mockImplementation((event: string, handler: Handler) => {
    mocks.listeners.set(event, handler);
    return Promise.resolve(() => {});
  });
  Object.values(mocks.toast).forEach((toast) => toast.mockReset());
});

describe("a recording that stops without a speech engine", () => {
  it("is shown, not transcribed, and says so calmly", async () => {
    const app = await load();
    await app.platform.getState().load();
    const navigate = vi.fn();

    app.handleRecordingStopped(navigate, {
      recordingId: "rec",
      transcriptId: "t1",
      audioPath: "/rec/a.wav",
    } as never);
    await settle();

    expect(navigate).toHaveBeenCalledWith("/library/t1");
    expect(commands()).toEqual(["get_platform_support"]);
    expect(mocks.toast.info).toHaveBeenCalledExactlyOnceWith(SAVED, expect.anything());
    expect(mocks.toast.error).not.toHaveBeenCalled();
    expect(app.jobs()).toEqual({});
    expect(app.transcribing()).toEqual({});
  });

  it("replaces its own message instead of stacking one per recording", async () => {
    const app = await load();
    await app.platform.getState().load();

    await app.startTranscriptionInBackground("/rec/a.wav", "t1");
    await app.startTranscriptionInBackground("/rec/b.wav", "t2");

    const ids = mocks.toast.info.mock.calls.map(([, options]) => options?.id);
    expect(ids).toHaveLength(2);
    expect(ids[0]).toBeTruthy();
    expect(ids[1]).toBe(ids[0]);
  });

  it("waits for the answer when it stops before the answer is in", async () => {
    let reply!: (value: unknown) => void;
    answer = new Promise((resolve) => {
      reply = resolve;
    });
    const app = await load();
    void app.platform.getState().load();

    const started = app.startTranscriptionInBackground("/rec/a.wav", "t1");
    await settle();
    expect(commands()).toEqual(["get_platform_support"]);
    reply(WINDOWS);

    await expect(started).resolves.toEqual({ status: "unavailable" });
    expect(commands()).toEqual(["get_platform_support"]);
    expect(mocks.toast.error).not.toHaveBeenCalled();
    expect(app.jobs()).toEqual({});
  });
});

describe("a watched folder without a speech engine", () => {
  it.each([
    ["after", true],
    ["before", false],
  ])("queues nothing and says so once, %s the answer is in", async (_when, answered) => {
    const app = await load();
    await app.initWatchFolderBridge();
    if (answered) await app.platform.getState().load();

    detect("one.wav");
    detect("two.wav");
    await settle();

    // No model list, no transcription, and no "queued" record for the files.
    expect(commands()).toEqual(["get_platform_support"]);
    expect(mocks.toast.info).toHaveBeenCalledExactlyOnceWith(
      "one.wav was not transcribed. Watch folders cannot transcribe on Windows in this version.",
      expect.anything()
    );
    expect(mocks.toast.error).not.toHaveBeenCalled();
  });
});
