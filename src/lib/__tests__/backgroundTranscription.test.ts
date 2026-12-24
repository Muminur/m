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

function backend(command: string, args?: Record<string, unknown>): Promise<unknown> {
  switch (command) {
    case "list_models":
      return Promise.resolve([MODEL]);
    case "transcribe_file":
      if (slot) {
        return Promise.reject({
          kind: "TranscriptionError",
          detail: { code: "InferenceFailure", message: "A transcription job is already running" },
        });
      }
      slot = `job-${++jobCount}`;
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

/** A fresh copy of the flow and the stores it uses (the flow keeps module state). */
async function load() {
  vi.resetModules();
  const { default: i18n } = await import("@/i18n");
  await i18n.changeLanguage("en");
  const { startTranscriptionInBackground } = await import("../autoTranscribe");
  const { useTranscriptStore } = await import("@/stores/transcriptStore");
  return { start: startTranscriptionInBackground, transcripts: useTranscriptStore };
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
});
