import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
import { initTranscriptionJobBridge, type NavigateFn } from "../transcriptionJobBridge";
import { useTranscriptionJobStore } from "@/stores/transcriptionJobStore";
import { useTranscriptStore } from "@/stores/transcriptStore";
import i18n from "@/i18n";
import { DEFAULT_PARAMS } from "@/components/transcription/transcriptionParams";

type Handler = (event: { payload: unknown }) => void;

const invokeMock = vi.fn();
const listenMock = vi.fn();
const listeners = new Map<string, Set<Handler>>();

vi.mock("@tauri-apps/api/core", () => ({ invoke: (...args: unknown[]) => invokeMock(...args) }));
vi.mock("@tauri-apps/api/event", () => ({ listen: (...args: unknown[]) => listenMock(...args) }));
vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));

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

/** The label and handler of the first toast of the given kind. */
function toastAction(kind: "success" | "error") {
  const options = vi.mocked(toast[kind]).mock.calls[0]?.[1];
  return options?.action as { label: string; onClick: () => void } | undefined;
}

/** Start a file job the way the Transcribe page does. */
async function startJob() {
  jobs().selectFile({ path: "/audio/talk.wav", name: "talk.wav" });
  await jobs().startFileJob("base", DEFAULT_PARAMS);
}

describe("transcriptionJobBridge", () => {
  let disposers: Array<() => void>;

  async function init(navigate?: NavigateFn) {
    const dispose = await initTranscriptionJobBridge(navigate);
    disposers.push(dispose);
    return dispose;
  }

  beforeEach(async () => {
    await i18n.changeLanguage("en");
    vi.mocked(toast.success).mockClear();
    vi.mocked(toast.error).mockClear();
    useTranscriptStore.setState({ current: null });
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
      jobsByTranscript: {},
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

  describe("jobs by transcript", () => {
    // Recordings and watch-folder files are started elsewhere; only their
    // events say they exist.
    const RECORDING = { jobId: "rec-job", transcriptId: "rec-1" };
    const running = (jobId: string, progress = 0) => ({ jobId, status: "running", progress });
    const queued = { jobId: null, status: "queued" as const, progress: 0 };

    it("tracks a job from its start through its progress to its end", async () => {
      await init();

      emit("transcription:started", RECORDING);
      expect(jobs().jobsByTranscript).toEqual({ "rec-1": running("rec-job") });

      emit("transcription:progress", { jobId: "rec-job", progress: 0.4 });
      expect(jobs().jobsByTranscript).toEqual({ "rec-1": running("rec-job", 0.4) });

      emit("transcription:complete", RECORDING);
      expect(jobs().jobsByTranscript).toEqual({});
    });

    it.each(["transcription:error", "transcription:cancelled"])(
      "forgets a job on %s",
      async (event) => {
        await init();
        emit("transcription:started", RECORDING);
        expect(jobs().jobsByTranscript).toEqual({ "rec-1": running("rec-job") });

        emit(event, { ...RECORDING, error: "Inference failed" });

        expect(jobs().jobsByTranscript).toEqual({});
      }
    );

    it("applies progress and ends to the job they name only", async () => {
      await init();
      emit("transcription:started", RECORDING);
      emit("transcription:started", IDS);

      emit("transcription:progress", { jobId: "job-1", progress: 0.7 });
      emit("transcription:progress", { jobId: "unknown-job", progress: 0.9 });
      emit("transcription:cancelled", { jobId: "rec-job", transcriptId: "rec-1" });

      expect(jobs().jobsByTranscript).toEqual({ "tx-1": running("job-1", 0.7) });
    });

    it("keeps a queued job until the backend starts it", async () => {
      await init();
      jobs().setTranscriptJob("rec-1", queued);

      // Somebody else's job ending says nothing about the waiting one.
      emit("transcription:complete", IDS);
      expect(jobs().jobsByTranscript).toEqual({ "rec-1": queued });

      emit("transcription:started", RECORDING);
      expect(jobs().jobsByTranscript).toEqual({ "rec-1": running("rec-job") });
    });

    it("keeps the progress when the start is reported again", async () => {
      await init();
      emit("transcription:started", RECORDING);
      emit("transcription:progress", { jobId: "rec-job", progress: 0.3 });

      emit("transcription:started", RECORDING);

      expect(jobs().jobsByTranscript).toEqual({ "rec-1": running("rec-job", 0.3) });
    });

    it("removes a job only for whoever still owns the entry", async () => {
      await init();
      emit("transcription:started", RECORDING);

      jobs().clearTranscriptJob("rec-1", null);
      jobs().clearTranscriptJob("rec-1", "an-older-job");
      expect(jobs().jobsByTranscript).toEqual({ "rec-1": running("rec-job") });

      jobs().clearTranscriptJob("rec-1", "rec-job");
      expect(jobs().jobsByTranscript).toEqual({});
    });
  });

  describe("jobs that end while the Transcribe page is closed", () => {
    it("says a job finished and offers to open its transcript", async () => {
      const navigate = vi.fn();
      await init(navigate);
      await startJob();

      emit("transcription:complete", IDS);

      expect(toast.success).toHaveBeenCalledWith(
        "Finished transcribing talk.wav",
        expect.anything()
      );
      expect(toastAction("success")?.label).toBe("Open transcript");
      toastAction("success")?.onClick();
      expect(navigate).toHaveBeenCalledWith("/library/tx-1");

      jobs().attachView()(); // A later change must not repeat the toast.
      expect(toast.success).toHaveBeenCalledTimes(1);
    });

    it("says a job failed, without offering the transcript the backend removed", async () => {
      await init(vi.fn());
      await startJob();

      emit("transcription:error", { ...IDS, error: "Inference failed" });

      expect(toast.error).toHaveBeenCalledTimes(1);
      expect(toast.error).toHaveBeenCalledWith(
        "Could not transcribe talk.wav: Inference failed",
        expect.objectContaining({ id: "transcription-error-job-1" })
      );
      expect(toastAction("error")).toBeUndefined();
      expect(toast.success).not.toHaveBeenCalled();
    });

    it("says why a job could not start", async () => {
      invokeMock.mockRejectedValue({
        kind: "TranscriptionError",
        detail: { message: "A transcription job is already running" },
      });
      await init(vi.fn());

      await startJob();

      expect(toast.error).toHaveBeenCalledWith(
        "Could not transcribe talk.wav: Another transcription is running. " +
          "Try again when it has finished.",
        // No job was started, so there is no id that others could share.
        expect.not.objectContaining({ id: expect.anything() })
      );
    });

    it("leaves the error to the transcript page when it shows that transcript", async () => {
      await init(vi.fn());
      await startJob();
      useTranscriptStore.setState({
        current: { transcript: { id: "tx-1" } } as never,
      });

      emit("transcription:error", { ...IDS, error: "Inference failed" });

      expect(toast.error).not.toHaveBeenCalled();
    });

    it("says nothing about a cancelled job", async () => {
      await init(vi.fn());
      await startJob();

      emit("transcription:cancelled", IDS);

      expect(toast.success).not.toHaveBeenCalled();
      expect(toast.error).not.toHaveBeenCalled();
    });

    it("says nothing while the page is open to show the result", async () => {
      await init(vi.fn());
      const release = jobs().attachView();

      await startJob();
      emit("transcription:error", { ...IDS, error: "Inference failed" });
      await startJob();
      emit("transcription:complete", IDS);
      release();

      expect(toast.success).not.toHaveBeenCalled();
      expect(toast.error).not.toHaveBeenCalled();
    });

    it("says an import is ready and offers to open the Transcribe page", async () => {
      const navigate = vi.fn();
      invokeMock.mockResolvedValue({ audioPath: "/data/Talk.wav", title: "Talk" });
      await init(navigate);

      await jobs().importYouTube("https://youtu.be/abc");

      expect(toast.success).toHaveBeenCalledWith(
        "Downloaded Talk. It is ready to transcribe.",
        expect.anything()
      );
      expect(toastAction("success")?.label).toBe("Open Transcribe");
      toastAction("success")?.onClick();
      expect(navigate).toHaveBeenCalledWith("/transcribe");
    });

    it("says an import failed", async () => {
      invokeMock.mockRejectedValue({ detail: { message: "Video unavailable" } });
      await init(vi.fn());

      await jobs().importYouTube("https://youtu.be/abc");

      expect(toast.error).toHaveBeenCalledWith(
        "YouTube import failed: Video unavailable",
        expect.anything()
      );
    });
  });
});
