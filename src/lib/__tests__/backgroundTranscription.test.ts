import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/*
 * The background transcription flow against the real stores and a backend
 * that, like the real one, runs a single job at a time.
 */

type Handler = (event: { payload: unknown }) => void;

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  listen: vi.fn(),
  toast: { error: vi.fn(), info: vi.fn(), success: vi.fn(), warning: vi.fn() },
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: (...args: unknown[]) => mocks.invoke(...args) }));
vi.mock("@tauri-apps/api/event", () => ({ listen: (...args: unknown[]) => mocks.listen(...args) }));
vi.mock("sonner", () => ({ toast: mocks.toast }));

const MODEL = { id: "small.en", displayName: "Small English", isDownloaded: true, isDefault: true };

const listeners = new Map<string, Set<Handler>>();

function register(event: string, handler: Handler) {
  const handlers = listeners.get(event) ?? new Set<Handler>();
  listeners.set(event, handlers.add(handler));
  return Promise.resolve(() => void handlers.delete(handler));
}

function emit(event: string, payload: unknown) {
  [...(listeners.get(event) ?? [])].forEach((handler) => handler({ payload }));
}

/** The job holding the backend's single slot, if any. */
let slot: string | null = null;
let jobCount = 0;
/** Transcripts whose start the backend accepted, in order. */
let accepted: unknown[] = [];
let models: unknown[] = [MODEL];
/** When set, what the next starts are rejected with. */
let startFailure: unknown = null;

function backend(command: string, args?: Record<string, unknown>): Promise<unknown> {
  switch (command) {
    case "list_models":
      return Promise.resolve(models);
    case "transcribe_file":
      if (startFailure) return Promise.reject(startFailure);
      if (slot) {
        return Promise.reject({
          kind: "TranscriptionError",
          detail: { code: "InferenceFailure", message: "A transcription job is already running" },
        });
      }
      slot = `job-${++jobCount}`;
      accepted.push(args?.existingTranscriptId);
      return Promise.resolve({ jobId: slot, transcriptId: args?.existingTranscriptId });
    case "cancel_transcription":
      return Promise.resolve(args?.jobId === slot);
    case "get_transcript":
      return Promise.resolve({ transcript: { id: args?.id }, segments: [], speakers: [] });
    default:
      return Promise.reject(new Error(`Unexpected command: ${command}`));
  }
}

/** End a job as the backend does: free the slot, then emit the terminal event. */
function end(kind: "complete" | "error" | "cancelled", jobId: string, transcriptId: string) {
  if (slot === jobId) slot = null;
  const error = kind === "error" ? { error: "Inference failed" } : {};
  emit(`transcription:${kind}`, { jobId, transcriptId, ...error });
}

const calls = (command: string) =>
  mocks.invoke.mock.calls.filter(([name]) => name === command).map(([, args]) => args);

const flush = () => vi.advanceTimersByTimeAsync(0);
const minutes = (count: number) => vi.advanceTimersByTimeAsync(count * 60_000);
const progress = (jobId: string) => emit("transcription:progress", { jobId, progress: 0.5 });

const listenerCount = () =>
  [...listeners.values()].reduce((total, handlers) => total + handlers.size, 0);

/** A fresh copy of the flow and the stores it uses (the flow keeps module state). */
async function load() {
  vi.resetModules();
  const { default: i18n } = await import("@/i18n");
  await i18n.changeLanguage("en");
  const flow = await import("../autoTranscribe");
  const { useTranscriptStore } = await import("@/stores/transcriptStore");
  const { useTranscribingStore } = await import("@/stores/transcribingStore");
  const { useTranscriptionJobStore } = await import("@/stores/transcriptionJobStore");
  return {
    start: flow.startTranscriptionInBackground,
    cancel: flow.cancelBackgroundTranscription,
    transcripts: useTranscriptStore,
    transcribing: useTranscribingStore,
    jobs: () => useTranscriptionJobStore.getState().jobsByTranscript,
    jobStore: useTranscriptionJobStore,
  };
}

const QUEUED = { jobId: null, status: "queued", progress: 0 };
const running = (jobId: string) => ({ jobId, status: "running", progress: 0 });
const QUEUED_MESSAGE =
  "Another transcription is running. This one is queued and will start when it finishes.";
const queuedToasts = () =>
  mocks.toast.info.mock.calls.filter(([message]) => message === QUEUED_MESSAGE);

/** The Retry action of the first error toast. */
function retryAction() {
  return mocks.toast.error.mock.calls[0]?.[1]?.action as { label: string; onClick: () => void };
}

const openTranscript = (id: string) => ({
  currentId: id,
  current: { transcript: { id }, segments: [], speakers: [] } as never,
});

describe("background transcription", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    slot = null;
    jobCount = 0;
    accepted = [];
    models = [MODEL];
    startFailure = null;
    listeners.clear();
    mocks.invoke.mockReset().mockImplementation(backend);
    mocks.listen.mockReset().mockImplementation(register);
    Object.values(mocks.toast).forEach((toast) => toast.mockReset());
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("background_completion_does_not_load_other_transcript", async () => {
    const app = await load();
    await app.start("/rec/a.wav", "rec-a");
    // The user has moved on to another transcript while this one is transcribed.
    app.transcripts.setState(openTranscript("other"));

    end("complete", "job-1", "rec-a");
    await flush();

    expect(calls("get_transcript")).toEqual([]);
    expect(app.transcripts.getState().current?.transcript.id).toBe("other");
  });

  it("refreshes the open transcript when it is the one that completed", async () => {
    const app = await load();
    await app.start("/rec/a.wav", "rec-a");
    app.transcripts.setState(openTranscript("rec-a"));

    end("complete", "job-1", "rec-a");
    await flush();

    expect(calls("get_transcript")).toEqual([{ id: "rec-a" }]);
  });

  it("long_job_with_progress_is_not_abandoned", async () => {
    const app = await load();
    app.transcripts.setState(openTranscript("rec-a"));
    await app.start("/rec/a.wav", "rec-a");

    for (let minute = 0; minute < 45; minute += 1) {
      await minutes(1);
      progress("job-1");
    }

    expect(app.transcribing.getState().pending).toHaveProperty("rec-a");
    expect(mocks.toast.warning).not.toHaveBeenCalled();

    end("complete", "job-1", "rec-a");
    await minutes(30);

    expect(app.transcribing.getState().pending).toEqual({});
    expect(calls("get_transcript")).toEqual([{ id: "rec-a" }]);
    expect(mocks.toast.warning).not.toHaveBeenCalled();
    expect(listenerCount()).toBe(0);
  });

  it("says once that a job has made no progress for ten minutes, and still ends it", async () => {
    const app = await load();
    await app.start("/rec/a.wav", "rec-a");

    await minutes(9);
    progress("someone-elses-job");
    expect(mocks.toast.warning).not.toHaveBeenCalled();
    await minutes(1);

    expect(mocks.toast.warning).toHaveBeenCalledExactlyOnceWith(
      "No progress from the transcription for 10 minutes. It may still be running.",
      expect.anything()
    );
    progress("job-1");
    await minutes(30);
    expect(mocks.toast.warning).toHaveBeenCalledTimes(1);
    expect(app.transcribing.getState().pending).toHaveProperty("rec-a");

    end("error", "job-1", "rec-a");
    await flush();

    expect(mocks.toast.error).toHaveBeenCalledWith(
      "Transcription failed: Inference failed",
      expect.anything()
    );
    expect(app.transcribing.getState().pending).toEqual({});
    expect(listenerCount()).toBe(0);
  });

  it("recording_waits_for_active_job_then_transcribes", async () => {
    const app = await load();
    slot = "other-job";

    const outcome = await app.start("/rec/a.wav", "rec-a");

    expect(outcome).toEqual({ status: "queued" });
    expect(app.transcribing.getState().pending).toEqual({});
    expect(app.jobs()).toEqual({ "rec-a": QUEUED });
    expect(queuedToasts()).toHaveLength(1);
    expect(mocks.toast.error).not.toHaveBeenCalled();

    end("complete", "other-job", "someone-else");
    await flush();

    expect(accepted).toEqual(["rec-a"]);
    expect(calls("transcribe_file").at(-1)).toEqual({
      audioPath: "/rec/a.wav",
      modelId: "small.en",
      params: null,
      existingTranscriptId: "rec-a",
    });
    expect(app.transcribing.getState().pending).toEqual({ "rec-a": "Small English" });
    expect(app.jobs()).toEqual({ "rec-a": running("job-1") });

    end("complete", "job-1", "rec-a");
    await flush();

    expect(app.transcribing.getState().pending).toEqual({});
    expect(app.jobs()).toEqual({});
    expect(listenerCount()).toBe(0);
  });

  it("first_retry_still_busy_is_retried", async () => {
    const app = await load();
    slot = "other-job";
    await app.start("/rec/a.wav", "rec-a");
    const attempts = () => calls("transcribe_file").length;

    // The running job ends, but another start has already won the slot.
    slot = "another-job";
    emit("transcription:complete", { jobId: "other-job", transcriptId: "someone-else" });
    await flush();
    expect(attempts()).toBe(2);

    // Backoff, then a slow poll.
    for (const seconds of [1, 2, 4, 8, 16, 30, 30]) {
      const before = attempts();
      await vi.advanceTimersByTimeAsync(seconds * 1000 - 1);
      expect(attempts()).toBe(before);
      await vi.advanceTimersByTimeAsync(1);
      expect(attempts()).toBe(before + 1);
    }

    // The slot frees without any event reaching the webview.
    slot = null;
    await vi.advanceTimersByTimeAsync(30_000);

    expect(accepted).toEqual(["rec-a"]);
    expect(app.transcribing.getState().pending).toHaveProperty("rec-a");
    expect(queuedToasts()).toHaveLength(1);
  });

  it("starts waiting recordings one at a time, in order, on one set of listeners", async () => {
    const app = await load();
    slot = "other-job";
    await app.start("/rec/a.wav", "rec-a");

    expect(await app.start("/rec/b.wav", "rec-b")).toEqual({ status: "queued" });
    expect(app.jobs()).toEqual({ "rec-a": QUEUED, "rec-b": QUEUED });
    expect(mocks.listen).toHaveBeenCalledTimes(4);

    end("complete", "other-job", "someone-else");
    await flush();
    expect(app.jobs()).toEqual({ "rec-a": running("job-1"), "rec-b": QUEUED });

    end("error", "job-1", "rec-a");
    await flush();
    expect(app.jobs()).toEqual({ "rec-b": running("job-2") });
    expect(accepted).toEqual(["rec-a", "rec-b"]);

    end("cancelled", "job-2", "rec-b");
    await flush();
    expect(app.jobs()).toEqual({});
    expect(listenerCount()).toBe(0);
  });

  it("does not run the inactivity clock while a recording is queued", async () => {
    const app = await load();
    slot = "other-job";
    await app.start("/rec/a.wav", "rec-a");

    await minutes(45);
    expect(mocks.toast.warning).not.toHaveBeenCalled();

    end("complete", "other-job", "someone-else");
    await minutes(9);
    expect(mocks.toast.warning).not.toHaveBeenCalled();
    await minutes(1);
    expect(mocks.toast.warning).toHaveBeenCalledOnce();
  });

  it("reports a start that fails for another reason and offers a retry that works", async () => {
    const app = await load();
    startFailure = {
      kind: "ModelError",
      detail: { code: "NotFound", message: "Model 'small.en' is not downloaded" },
    };

    const outcome = await app.start("/rec/a.wav", "rec-a");

    expect(outcome).toEqual({ status: "failed", error: "Model 'small.en' is not downloaded" });
    expect(mocks.toast.error).toHaveBeenCalledExactlyOnceWith(
      "Transcription failed: Model 'small.en' is not downloaded",
      { duration: 10000, action: { label: "Retry", onClick: expect.any(Function) } }
    );
    expect(app.transcribing.getState().pending).toEqual({});
    expect(app.jobs()).toEqual({});
    expect(listenerCount()).toBe(0);
    await minutes(5);
    expect(calls("transcribe_file")).toHaveLength(1);

    startFailure = null;
    retryAction().onClick();
    await flush();

    expect(accepted).toEqual(["rec-a"]);
  });

  it("offers a retry when no model is downloaded", async () => {
    const app = await load();
    models = [];

    const outcome = await app.start("/rec/a.wav", "rec-a");

    expect(outcome).toMatchObject({ status: "failed" });
    expect(mocks.toast.error).toHaveBeenCalledWith(
      "No transcription model downloaded. Open Models to download one.",
      expect.objectContaining({ action: expect.objectContaining({ label: "Retry" }) })
    );
    expect(calls("transcribe_file")).toEqual([]);

    models = [MODEL];
    retryAction().onClick();
    await flush();

    expect(accepted).toEqual(["rec-a"]);
  });

  it("never queues or starts a transcript twice", async () => {
    const app = await load();

    const twice = await Promise.all([
      app.start("/rec/a.wav", "rec-a"),
      app.start("/rec/a.wav", "rec-a"),
    ]);
    const whileRunning = await app.start("/rec/a.wav", "rec-a");
    await app.start("/rec/b.wav", "rec-b");
    await app.start("/rec/b.wav", "rec-b");

    const started = { status: "started", jobId: "job-1" };
    expect([...twice, whileRunning]).toEqual([started, started, started]);
    expect(queuedToasts()).toHaveLength(1);

    end("complete", "job-1", "rec-a");
    await flush();
    end("complete", "job-2", "rec-b");
    await minutes(5);

    expect(accepted).toEqual(["rec-a", "rec-b"]);
    expect(app.jobs()).toEqual({});
  });

  it("drops a queued recording when it is cancelled", async () => {
    const app = await load();
    slot = "other-job";
    await app.start("/rec/a.wav", "rec-a");

    expect(await app.cancel("rec-a")).toBe(true);
    expect(app.jobs()).toEqual({});
    expect(listenerCount()).toBe(0);

    end("complete", "other-job", "someone-else");
    await minutes(5);

    expect(calls("transcribe_file")).toHaveLength(1);
    expect(calls("cancel_transcription")).toEqual([]);
    expect(mocks.toast.info).toHaveBeenCalledWith("Transcription was cancelled.", {
      duration: 6000,
    });
  });

  it("asks the backend to stop a running job, whoever started it", async () => {
    const app = await load();
    await app.start("/rec/a.wav", "rec-a");

    expect(await app.cancel("rec-a")).toBe(true);
    // A file or watch-folder job is known to this flow only through the store.
    slot = "job-9";
    app.jobStore.getState().setTranscriptJob("file-1", { ...running("job-9"), status: "running" });
    expect(await app.cancel("file-1")).toBe(true);
    expect(await app.cancel("nothing-running")).toBe(false);

    expect(calls("cancel_transcription")).toEqual([{ jobId: "job-1" }, { jobId: "job-9" }]);
  });

  it("cancels a job that the backend accepts after the user has cancelled", async () => {
    const app = await load();
    let answer!: () => void;
    mocks.invoke.mockImplementation((command: string, args?: Record<string, unknown>) =>
      command === "transcribe_file"
        ? new Promise((resolve) => {
            answer = () => resolve(backend(command, args));
          })
        : backend(command, args)
    );
    const outcome = app.start("/rec/a.wav", "rec-a");
    await flush();

    expect(await app.cancel("rec-a")).toBe(true);
    answer();
    await outcome;

    expect(calls("cancel_transcription")).toEqual([{ jobId: "job-1" }]);
  });

  it("does not start a recording cancelled before its start was sent", async () => {
    const app = await load();
    const outcome = app.start("/rec/a.wav", "rec-a");

    expect(await app.cancel("rec-a")).toBe(true);

    expect(await outcome).toEqual({ status: "cancelled" });
    await flush();
    expect(calls("transcribe_file")).toEqual([]);
    expect(app.transcribing.getState().pending).toEqual({});
    expect(listenerCount()).toBe(0);
  });

  it("clears a job that ends before its start is answered", async () => {
    const app = await load();
    mocks.invoke.mockImplementation((command: string, args?: Record<string, unknown>) => {
      const answer = backend(command, args);
      if (command === "transcribe_file") end("complete", "job-1", "rec-a");
      return answer;
    });

    await app.start("/rec/a.wav", "rec-a");

    expect(app.jobs()).toEqual({});
    expect(app.transcribing.getState().pending).toEqual({});
    expect(listenerCount()).toBe(0);
  });
});
