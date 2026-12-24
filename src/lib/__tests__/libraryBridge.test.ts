import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { initLibraryBridge } from "../libraryBridge";
import { useLibraryStore } from "@/stores/libraryStore";
import type { Transcript } from "../types";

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

const ONE_OF_EACH = {
  "transcription:started": 1,
  "transcription:complete": 1,
  "transcription:error": 1,
  "transcription:cancelled": 1,
  "recording:status": 1,
  "recording:error": 1,
};

const listRequests = () =>
  invokeMock.mock.calls.filter(([command]) => command === "list_transcripts");

const row = (id: string): Transcript => ({
  id,
  title: `Transcript ${id}`,
  createdAt: 1,
  updatedAt: 1,
  isStarred: false,
  isDeleted: false,
  speakerCount: 1,
  wordCount: 1,
  metadata: {},
});

// Long enough for the debounce to fire and the refresh to finish.
const settle = () => vi.advanceTimersByTimeAsync(1_000);

describe("libraryBridge", () => {
  let disposers: Array<() => void>;

  async function init() {
    const dispose = await initLibraryBridge();
    disposers.push(dispose);
    return dispose;
  }

  beforeEach(() => {
    vi.useFakeTimers();
    disposers = [];
    listeners.clear();
    listenMock.mockReset().mockImplementation(register);
    invokeMock.mockReset().mockResolvedValue({ items: [row("new"), row("old")], total: 2 });
    useLibraryStore.setState({
      transcripts: [row("old")],
      total: 1,
      page: 0,
      isLoading: false,
      error: null,
    });
  });

  afterEach(() => {
    disposers.forEach((dispose) => dispose());
    vi.useRealTimers();
  });

  it("refreshes_on_transcription_complete", async () => {
    await init();

    emit("transcription:complete", { jobId: "job-1", transcriptId: "new" });
    await settle();

    expect(useLibraryStore.getState().transcripts.map((t) => t.id)).toEqual(["new", "old"]);
    expect(useLibraryStore.getState().isLoading).toBe(false);
  });

  // A file job's row exists from the moment it starts.
  it("refreshes_on_transcription_started", async () => {
    await init();

    emit("transcription:started", { jobId: "job-1", transcriptId: "new" });
    await settle();

    expect(useLibraryStore.getState().transcripts.map((t) => t.id)).toEqual(["new", "old"]);
  });

  it.each(["transcription:error", "transcription:cancelled", "recording:error"])(
    "refreshes on %s",
    async (event) => {
      await init();

      emit(event);
      await settle();

      expect(listRequests()).toHaveLength(1);
    }
  );

  it("refreshes once a recording has stopped, not while it runs", async () => {
    await init();

    for (const status of ["recording", "paused", "stopping"]) {
      emit("recording:status", { status });
    }
    await settle();
    expect(listRequests()).toHaveLength(0);

    emit("recording:status", { status: "idle", recordingId: null });
    await settle();
    expect(listRequests()).toHaveLength(1);
  });

  it("answers a burst of events with one refresh", async () => {
    await init();

    emit("recording:status", { status: "idle" });
    emit("transcription:error");
    emit("transcription:complete");
    expect(listRequests()).toHaveLength(0);
    await settle();

    expect(listRequests()).toHaveLength(1);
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

    emit("transcription:complete");
    second();
    await settle();

    expect(Object.values(listenerCounts()).every((count) => count === 0)).toBe(true);
    // A refresh that had not started yet is dropped with the listeners.
    expect(listRequests()).toHaveLength(0);
  });

  it("leaves no listener behind when setup fails, and can be set up again", async () => {
    listenMock
      .mockImplementationOnce(register)
      .mockImplementationOnce(() => Promise.reject(new Error("ipc down")));

    await expect(initLibraryBridge()).rejects.toThrow("ipc down");
    expect(Object.values(listenerCounts()).every((count) => count === 0)).toBe(true);

    await init();
    expect(listenerCounts()).toEqual(ONE_OF_EACH);
  });
});
