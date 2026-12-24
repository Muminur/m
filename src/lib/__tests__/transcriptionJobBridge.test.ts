import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { initTranscriptionJobBridge } from "../transcriptionJobBridge";
import { useTranscriptionJobStore } from "@/stores/transcriptionJobStore";
import { DEFAULT_PARAMS } from "@/components/transcription/transcriptionParams";

type Handler = (event: { payload: unknown }) => void;

const invokeMock = vi.fn();
const listenMock = vi.fn();
const listeners = new Map<string, Set<Handler>>();

vi.mock("@tauri-apps/api/core", () => ({ invoke: (...args: unknown[]) => invokeMock(...args) }));
vi.mock("@tauri-apps/api/event", () => ({ listen: (...args: unknown[]) => listenMock(...args) }));

function register(event: string, handler: Handler) {
  const handlers = listeners.get(event) ?? new Set<Handler>();
  listeners.set(event, handlers.add(handler));
  return Promise.resolve(() => void handlers.delete(handler));
}

function emit(event: string, payload: unknown = {}) {
  listeners.get(event)?.forEach((handler) => handler({ payload }));
}

const listenerCounts = () =>
  Object.fromEntries([...listeners].map(([event, handlers]) => [event, handlers.size]));

const noListeners = () => Object.values(listenerCounts()).every((count) => count === 0);

const ONE_OF_EACH = {
  "transcription:started": 1,
  "transcription:progress": 1,
  "transcription:complete": 1,
  "transcription:error": 1,
  "transcription:cancelled": 1,
  "youtube:download-progress": 1,
};

const IDS = { jobId: "job-1", transcriptId: "tx-1" };

const jobs = () => useTranscriptionJobStore.getState();

/** Start a file job the way the Transcribe page does. */
async function startJob() {
  jobs().selectFile({ path: "/audio/talk.wav", name: "talk.wav" });
  await jobs().startFileJob("base", DEFAULT_PARAMS);
}

describe("transcriptionJobBridge", () => {
  let disposers: Array<() => void>;

  async function init() {
    const dispose = await initTranscriptionJobBridge();
    disposers.push(dispose);
    return dispose;
  }

  beforeEach(() => {
    disposers = [];
    listeners.clear();
    listenMock.mockReset().mockImplementation(register);
    invokeMock.mockReset().mockImplementation((command: string) => {
      if (command === "transcribe_file") return Promise.resolve(IDS);
      return Promise.resolve();
    });
    useTranscriptionJobStore.setState({
      selectedFile: null,
      fileJob: null,
      youtubeImport: null,
      viewers: 0,
    });
  });

  afterEach(() => {
    disposers.forEach((dispose) => dispose());
  });

  it("init_twice_registers_one_listener", async () => {
    // Both calls start before either resolves, as under React StrictMode.
    await Promise.all([init(), init()]);

    expect(listenerCounts()).toEqual(ONE_OF_EACH);
  });

  it("dispose_removes_listeners", async () => {
    const first = await init();
    const second = await init();

    first();
    first(); // A repeated dispose must not release the other consumer.
    expect(listenerCounts()).toEqual(ONE_OF_EACH);

    second();
    expect(noListeners()).toBe(true);
  });

  it("leaves no listener behind when setup fails, and can be set up again", async () => {
    listenMock
      .mockImplementationOnce(register)
      .mockImplementationOnce(() => Promise.reject(new Error("ipc down")));

    await expect(initTranscriptionJobBridge()).rejects.toThrow("ipc down");
    expect(noListeners()).toBe(true);

    await init();
    expect(listenerCounts()).toEqual(ONE_OF_EACH);
  });

  it("follows the job and the import with no page mounted", async () => {
    await init();
    await startJob();
    emit("transcription:progress", { jobId: "job-1", progress: 0.25 });
    expect(jobs().fileJob).toMatchObject({ ...IDS, status: "running", progress: 0.25 });

    emit("transcription:complete", IDS);
    expect(jobs().fileJob).toMatchObject({ status: "complete", transcriptId: "tx-1" });
    expect(jobs().selectedFile).toBeNull();

    invokeMock.mockImplementation(() => new Promise(() => {}));
    void jobs().importYouTube("https://youtu.be/abc");
    emit("youtube:download-progress", { percent: 42, eta: null, speed: null });
    expect(jobs().youtubeImport).toMatchObject({ status: "importing", percent: 42 });
  });
});
