import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, act, fireEvent, waitFor } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { toast } from "sonner";
import { DropZone } from "@/components/transcription/DropZone";
import { useModelStore } from "@/stores/modelStore";
import { useTranscriptionJobStore } from "@/stores/transcriptionJobStore";
import { initTranscriptionJobBridge } from "@/lib/transcriptionJobBridge";
import type { WhisperModel } from "@/lib/types";
import i18n from "@/i18n";

const mockInvoke = vi.fn();
const eventListeners = new Map<string, (event: { payload: unknown }) => void>();
let dragDropListener: ((event: { payload: Record<string, unknown> }) => void) | null = null;
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => mockInvoke(...args),
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn((event: string, callback: (event: { payload: unknown }) => void) => {
    eventListeners.set(event, callback);
    return Promise.resolve(() => {});
  }),
  emit: vi.fn(() => Promise.resolve()),
}));
vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({
  open: vi.fn(),
}));
vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({
    onDragDropEvent: vi.fn((callback: (event: { payload: Record<string, unknown> }) => void) => {
      dragDropListener = callback;
      return Promise.resolve(() => {
        dragDropListener = null;
      });
    }),
  }),
}));
const makeModel = (id: string, overrides?: Partial<WhisperModel>): WhisperModel => ({
  id,
  displayName: `Model ${id}`,
  fileSizeMb: 100,
  downloadUrl: `https://example.com/${id}`,
  isDownloaded: false,
  isDefault: false,
  supportsTdrz: false,
  supportsEnOnly: false,
  createdAt: 1700000000,
  ...overrides,
});

function CurrentPath() {
  return <span data-testid="current-path">{useLocation().pathname}</span>;
}

function renderDropZone() {
  return render(
    <MemoryRouter initialEntries={["/transcribe"]}>
      <CurrentPath />
      <DropZone />
    </MemoryRouter>
  );
}

/** Open the page and let its mount-time requests settle. */
async function openPage() {
  let view!: ReturnType<typeof renderDropZone>;
  await act(async () => {
    view = renderDropZone();
  });
  return view;
}

async function dropNativeFile(path: string) {
  await waitFor(() => expect(dragDropListener).not.toBeNull());
  await act(async () => {
    dragDropListener?.({
      payload: { type: "drop", paths: [path] },
    });
  });
}

function emit(event: string, payload: unknown) {
  act(() => {
    eventListeners.get(event)?.({ payload });
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const IDS = { jobId: "job-1", transcriptId: "tx-1" };

/** The start rejection as Tauri delivers it while another job holds the slot. */
const BUSY = {
  kind: "TranscriptionError",
  detail: { code: "InferenceFailure", message: "A transcription job is already running" },
};

/** A backend with one downloaded model; `overrides` answers specific commands. */
function mockBackend(overrides: Record<string, (args?: unknown) => unknown> = {}) {
  const models = [makeModel("base", { isDownloaded: true, isDefault: true })];
  mockInvoke.mockImplementation((cmd: string, args?: unknown) => {
    if (overrides[cmd]) return overrides[cmd](args);
    if (cmd === "list_models") return Promise.resolve(models);
    if (cmd === "check_youtube_import_status") {
      return Promise.resolve({
        available: true,
        ytDlp: { status: "available" },
        ffmpegAvailable: true,
      });
    }
    if (cmd === "transcribe_file") return Promise.resolve(IDS);
    return Promise.resolve();
  });
}

async function startJob(path = "/Users/test/long.wav") {
  await dropNativeFile(path);
  await waitFor(() => expect(screen.getByRole("button", { name: "Transcribe" })).toBeEnabled());
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Transcribe" }));
  });
}

async function startImport(url: string) {
  await waitFor(() => expect(screen.getByPlaceholderText(/youtube\.com/)).toBeEnabled());
  fireEvent.change(screen.getByPlaceholderText(/youtube\.com/), { target: { value: url } });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Import" }));
  });
}

const currentPath = () => screen.getByTestId("current-path").textContent;

describe("DropZone", () => {
  let disposeBridge: () => void;

  beforeEach(async () => {
    await i18n.changeLanguage("en");
    vi.mocked(toast.success).mockClear();
    vi.mocked(toast.error).mockClear();
    useTranscriptionJobStore.setState({
      selectedFile: null,
      fileJob: null,
      youtubeImport: null,
      viewers: 0,
    });
    eventListeners.clear();
    dragDropListener = null;
    mockInvoke.mockReset();
    mockInvoke.mockImplementation((cmd: string) => {
      if (cmd === "list_models") return Promise.resolve([]);
      if (cmd === "check_youtube_import_status") {
        return Promise.resolve({
          available: false,
          ytDlp: { status: "notFound" },
          ffmpegAvailable: false,
        });
      }
      return Promise.resolve();
    });
    await act(async () => {
      useModelStore.setState({
        models: [],
        downloadProgress: {},
        isLoading: false,
        error: null,
      });
    });
    // As in the app, the bridge lives outside the page.
    disposeBridge = await initTranscriptionJobBridge();
  });

  afterEach(() => {
    disposeBridge();
  });

  it("renders the drop zone with upload prompt", async () => {
    await act(async () => {
      renderDropZone();
    });

    // "Transcribe" appears as both the heading and button
    expect(screen.getAllByText("Transcribe").length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText(/Drop an audio file/)).toBeInTheDocument();
  });

  it("renders YouTube import section", async () => {
    await act(async () => {
      renderDropZone();
    });

    expect(screen.getByText(/Import from YouTube/)).toBeInTheDocument();
    expect(screen.getByPlaceholderText(/youtube\.com/)).toBeInTheDocument();
  });

  it("disables YouTube import and explains missing dependencies", async () => {
    await act(async () => {
      renderDropZone();
    });

    await waitFor(() => {
      expect(screen.getByPlaceholderText(/youtube\.com/)).toBeDisabled();
    });
    expect(screen.getByText(/requires yt-dlp and ffmpeg/)).toBeInTheDocument();
  });

  it("shows accepted file types", async () => {
    await act(async () => {
      renderDropZone();
    });

    expect(screen.getByText(/MP3, WAV, M4A, FLAC, OGG/)).toBeInTheDocument();
  });

  it("shows no-models message when no models downloaded", async () => {
    await act(async () => {
      renderDropZone();
    });

    expect(screen.getByText(/No models downloaded/)).toBeInTheDocument();
    expect(screen.getByText(/Download a model/)).toBeInTheDocument();
  });

  it("shows settings section when models are downloaded", async () => {
    const models = [makeModel("base", { isDownloaded: true, isDefault: true })];
    mockInvoke.mockImplementation((cmd: string) => {
      if (cmd === "list_models") return Promise.resolve(models);
      if (cmd === "check_youtube_import_status") {
        return Promise.resolve({
          available: false,
          ytDlp: { status: "notFound" },
          ffmpegAvailable: false,
        });
      }
      return Promise.resolve();
    });

    await act(async () => {
      renderDropZone();
    });

    expect(screen.getByText("Settings")).toBeInTheDocument();
  });

  it("transcribe button is disabled without file or model", async () => {
    await act(async () => {
      renderDropZone();
    });

    // The button text is "Transcribe" but it's the full-width button, not the page heading
    const buttons = screen.getAllByText("Transcribe");
    const transcribeButton =
      buttons.find((el) => el.tagName === "BUTTON" && el.closest("button")?.disabled) ??
      buttons.find((el) => el.tagName === "BUTTON");
    expect(transcribeButton).toBeDefined();
    expect(transcribeButton!.closest("button")).toBeDisabled();
  });

  it("renders the browse prompt in the drop area", async () => {
    await act(async () => {
      renderDropZone();
    });

    expect(screen.getByText("browse")).toBeInTheDocument();
  });

  it("does not navigate for a watch-folder transcription completing", async () => {
    await act(async () => {
      renderDropZone();
    });

    await act(async () => {
      eventListeners.get("transcription:complete")?.({
        payload: { jobId: "watch-job", transcriptId: "watch-transcript" },
      });
    });

    expect(screen.getByTestId("current-path")).toHaveTextContent("/transcribe");
  });

  it("uses Tauri native drag/drop paths", async () => {
    const models = [makeModel("base", { isDownloaded: true, isDefault: true })];
    mockInvoke.mockImplementation((cmd: string) => {
      if (cmd === "list_models") return Promise.resolve(models);
      if (cmd === "check_youtube_import_status") {
        return Promise.resolve({
          available: false,
          ytDlp: { status: "notFound" },
          ffmpegAvailable: false,
        });
      }
      return Promise.resolve();
    });

    renderDropZone();
    await dropNativeFile("/Users/test/meeting.oga");

    expect(screen.getByText("meeting.oga")).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Transcribe" })).toBeEnabled();
    });
  });

  it("handles completion that arrives before invoke resolves", async () => {
    const models = [makeModel("base", { isDownloaded: true, isDefault: true })];
    let resolveTranscription!: (value: { jobId: string; transcriptId: string }) => void;
    const transcription = new Promise<{ jobId: string; transcriptId: string }>((resolve) => {
      resolveTranscription = resolve;
    });
    mockInvoke.mockImplementation((cmd: string) => {
      if (cmd === "list_models") return Promise.resolve(models);
      if (cmd === "check_youtube_import_status") {
        return Promise.resolve({
          available: false,
          ytDlp: { status: "notFound" },
          ffmpegAvailable: false,
        });
      }
      if (cmd === "transcribe_file") return transcription;
      return Promise.resolve();
    });

    renderDropZone();
    await dropNativeFile("/Users/test/short.wav");
    await waitFor(() => expect(screen.getByRole("button", { name: "Transcribe" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Transcribe" }));
    await waitFor(() =>
      expect(mockInvoke).toHaveBeenCalledWith(
        "transcribe_file",
        expect.objectContaining({ audioPath: "/Users/test/short.wav" })
      )
    );

    await act(async () => {
      eventListeners.get("transcription:complete")?.({
        payload: { jobId: "job-early", transcriptId: "transcript-early" },
      });
      resolveTranscription({
        jobId: "job-early",
        transcriptId: "transcript-early",
      });
      await transcription;
    });

    await waitFor(() => {
      expect(screen.getByTestId("current-path")).toHaveTextContent("/library/transcript-early");
    });
  });

  it("shows structured command errors instead of object placeholders", async () => {
    const models = [makeModel("base", { isDownloaded: true, isDefault: true })];
    mockInvoke.mockImplementation((cmd: string) => {
      if (cmd === "list_models") return Promise.resolve(models);
      if (cmd === "check_youtube_import_status") {
        return Promise.resolve({
          available: false,
          ytDlp: { status: "notFound" },
          ffmpegAvailable: false,
        });
      }
      if (cmd === "transcribe_file") {
        return Promise.reject({
          kind: "TranscriptionError",
          detail: { code: "InvalidAudioFormat", message: "Decoder failed" },
        });
      }
      return Promise.resolve();
    });

    renderDropZone();
    await dropNativeFile("/Users/test/broken.wav");
    await waitFor(() => expect(screen.getByRole("button", { name: "Transcribe" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Transcribe" }));

    expect(await screen.findByText("Decoder failed")).toBeInTheDocument();
    expect(screen.queryByText("[object Object]")).not.toBeInTheDocument();
  });

  it("filters progress and handles asynchronous job errors", async () => {
    const models = [makeModel("base", { isDownloaded: true, isDefault: true })];
    mockInvoke.mockImplementation((cmd: string) => {
      if (cmd === "list_models") return Promise.resolve(models);
      if (cmd === "check_youtube_import_status") {
        return Promise.resolve({
          available: false,
          ytDlp: { status: "notFound" },
          ffmpegAvailable: false,
        });
      }
      if (cmd === "transcribe_file") {
        return Promise.resolve({ jobId: "manual-job", transcriptId: "manual-transcript" });
      }
      return Promise.resolve();
    });

    renderDropZone();
    await dropNativeFile("/Users/test/long.wav");
    await waitFor(() => expect(screen.getByRole("button", { name: "Transcribe" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Transcribe" }));
    await waitFor(() => expect(screen.getByText("0%")).toBeInTheDocument());

    act(() => {
      eventListeners.get("transcription:progress")?.({
        payload: { jobId: "other-job", progress: 0.9 },
      });
    });
    expect(screen.getByText("0%")).toBeInTheDocument();

    act(() => {
      eventListeners.get("transcription:progress")?.({
        payload: { jobId: "manual-job", progress: 0.4 },
      });
    });
    expect(screen.getByText("40%")).toBeInTheDocument();

    act(() => {
      eventListeners.get("transcription:error")?.({
        payload: { jobId: "manual-job", error: "Inference stopped" },
      });
    });
    expect(screen.getByText("Inference stopped")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Transcribe" })).toBeEnabled();
  });

  describe("job kept outside the page", () => {
    it("job_state_survives_remount", async () => {
      mockBackend();
      const view = await openPage();
      await startJob();
      expect(screen.getByText("0%")).toBeInTheDocument();

      view.unmount();
      emit("transcription:progress", { jobId: "job-1", progress: 0.4 });
      await openPage();

      expect(screen.getByText("long.wav")).toBeInTheDocument();
      expect(screen.getByText("40%")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Transcribing…" })).toBeDisabled();
    });

    it("keeps a job that was still starting when the page was left", async () => {
      const start = deferred<typeof IDS>();
      mockBackend({ transcribe_file: () => start.promise });
      const view = await openPage();
      await startJob();

      view.unmount();
      await act(async () => start.resolve(IDS));
      emit("transcription:progress", { jobId: "job-1", progress: 0.7 });
      await openPage();

      expect(screen.getByText("70%")).toBeInTheDocument();
    });

    it("shows on return the error of a job that failed while the page was closed", async () => {
      mockBackend();
      const view = await openPage();
      await startJob();

      view.unmount();
      // The backend has already deleted the failed job's empty transcript.
      emit("transcription:error", { ...IDS, error: "Inference failed" });
      await openPage();

      expect(screen.getByText("Inference failed")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Transcribe" })).toBeEnabled();
      expect(currentPath()).toBe("/transcribe");
    });

    it("does not jump to a transcript that finished while the page was closed", async () => {
      mockBackend();
      const view = await openPage();
      await startJob();

      view.unmount();
      emit("transcription:complete", IDS);
      await openPage();

      expect(currentPath()).toBe("/transcribe");
      expect(screen.queryByText("long.wav")).not.toBeInTheDocument();
      expect(screen.getByText("browse")).toBeInTheDocument();
    });

    it("never opens the transcript named by a cancelled job", async () => {
      mockBackend();
      await openPage();
      await startJob();

      emit("transcription:cancelled", { ...IDS, segmentsSaved: 0 });

      expect(screen.getByText("Transcription was cancelled.")).toBeInTheDocument();
      expect(currentPath()).toBe("/transcribe");
    });
  });

  describe("cancel", () => {
    const cancelButton = () => screen.getByRole("button", { name: "Cancel" });

    async function clickCancel() {
      await act(async () => {
        fireEvent.click(cancelButton());
      });
    }

    it("cancel_invokes_backend_with_job_id", async () => {
      mockBackend({ cancel_transcription: () => Promise.resolve(true) });
      await openPage();
      await startJob();

      await clickCancel();

      expect(mockInvoke).toHaveBeenCalledWith("cancel_transcription", { jobId: "job-1" });
      expect(screen.getByText("Cancelling…")).toBeInTheDocument();
      expect(cancelButton()).toBeDisabled();

      emit("transcription:cancelled", { ...IDS, segmentsSaved: 0 });
      expect(screen.getByText("Transcription was cancelled.")).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Cancel" })).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Transcribe" })).toBeEnabled();
    });

    it("stops a job that was started before the page was left", async () => {
      mockBackend({ cancel_transcription: () => Promise.resolve(true) });
      const view = await openPage();
      await startJob();
      view.unmount();
      await openPage();

      await clickCancel();

      expect(mockInvoke).toHaveBeenCalledWith("cancel_transcription", { jobId: "job-1" });
    });

    it("is offered only once the backend has named the job", async () => {
      const start = deferred<typeof IDS>();
      mockBackend({ transcribe_file: () => start.promise });
      await openPage();
      await startJob();
      expect(screen.queryByRole("button", { name: "Cancel" })).not.toBeInTheDocument();

      // Without transcription:started the command's answer is the only source.
      await act(async () => start.resolve(IDS));
      expect(cancelButton()).toBeEnabled();
    });

    it("works with the id from transcription:started before the command answers", async () => {
      const start = deferred<typeof IDS>();
      mockBackend({
        transcribe_file: () => start.promise,
        cancel_transcription: () => Promise.resolve(true),
      });
      await openPage();
      await startJob();
      emit("transcription:started", IDS);

      await clickCancel();
      expect(mockInvoke).toHaveBeenCalledWith("cancel_transcription", { jobId: "job-1" });

      await act(async () => start.resolve(IDS));
      expect(screen.getByText("Cancelling…")).toBeInTheDocument();
    });

    it("treats a refusal as nothing to cancel and waits for the job's end", async () => {
      mockBackend({ cancel_transcription: () => Promise.resolve(false) });
      await openPage();
      await startJob();

      await clickCancel();

      expect(screen.queryByText("Cancelling…")).not.toBeInTheDocument();
      expect(cancelButton()).toBeEnabled();

      // The job had already finished: its event still arrives and decides.
      emit("transcription:complete", IDS);
      await waitFor(() => expect(currentPath()).toBe("/library/tx-1"));
    });

    it("shows why the request failed and keeps following the job", async () => {
      mockBackend({
        cancel_transcription: () => Promise.reject({ detail: { message: "IPC closed" } }),
      });
      await openPage();
      await startJob();

      await clickCancel();

      expect(screen.getByText("IPC closed")).toBeInTheDocument();
      expect(cancelButton()).toBeEnabled();
      emit("transcription:progress", { jobId: "job-1", progress: 0.6 });
      expect(screen.getByText("60%")).toBeInTheDocument();
    });
  });

  describe("toasts", () => {
    it("says a job failed after the user left the page", async () => {
      mockBackend();
      const view = await openPage();
      await startJob();
      view.unmount();

      emit("transcription:error", { ...IDS, error: "Inference failed" });

      expect(toast.error).toHaveBeenCalledWith(
        "Could not transcribe long.wav: Inference failed",
        expect.anything()
      );
    });

    it("adds none while the page shows the result", async () => {
      mockBackend();
      await openPage();
      await startJob();
      emit("transcription:error", { ...IDS, error: "Inference failed" });
      await startJob();
      emit("transcription:complete", IDS);

      await waitFor(() => expect(currentPath()).toBe("/library/tx-1"));
      expect(toast.success).not.toHaveBeenCalled();
      expect(toast.error).not.toHaveBeenCalled();
    });
  });

  describe("transcription:started", () => {
    it("binds the job when the event beats the start command", async () => {
      const start = deferred<typeof IDS>();
      mockBackend({ transcribe_file: () => start.promise });
      await openPage();
      await startJob();

      emit("transcription:started", IDS);
      emit("transcription:progress", { jobId: "job-1", progress: 0.3 });
      expect(screen.getByText("30%")).toBeInTheDocument();

      await act(async () => start.resolve(IDS));
      expect(screen.getByText("30%")).toBeInTheDocument();

      emit("transcription:complete", IDS);
      await waitFor(() => expect(currentPath()).toBe("/library/tx-1"));
    });

    it("keeps the job when the event follows the start command", async () => {
      mockBackend();
      await openPage();
      await startJob();
      emit("transcription:progress", { jobId: "job-1", progress: 0.5 });

      emit("transcription:started", IDS);
      expect(screen.getByText("50%")).toBeInTheDocument();

      // A late event must not bring a finished job back.
      emit("transcription:error", { ...IDS, error: "Inference failed" });
      emit("transcription:started", IDS);
      expect(screen.getByText("Inference failed")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Transcribe" })).toBeEnabled();
    });

    it("applies a job that started and ended before the start command answered", async () => {
      const start = deferred<typeof IDS>();
      mockBackend({ transcribe_file: () => start.promise });
      await openPage();
      await startJob();

      emit("transcription:started", IDS);
      emit("transcription:complete", IDS);
      expect(currentPath()).toBe("/transcribe");

      await act(async () => start.resolve(IDS));
      await waitFor(() => expect(currentPath()).toBe("/library/tx-1"));
    });

    it("forgets another job's id when the start is rejected", async () => {
      const start = deferred<typeof IDS>();
      mockBackend({ transcribe_file: () => start.promise });
      await openPage();
      await startJob();

      // A watch folder took the slot first.
      emit("transcription:started", { jobId: "watch-job", transcriptId: "watch-tx" });
      await act(async () => start.reject(BUSY));
      emit("transcription:progress", { jobId: "watch-job", progress: 0.6 });
      emit("transcription:complete", { jobId: "watch-job", transcriptId: "watch-tx" });

      expect(screen.getByText(/Another transcription is running/)).toBeInTheDocument();
      expect(screen.queryByText("60%")).not.toBeInTheDocument();
      expect(currentPath()).toBe("/transcribe");
    });
  });

  it("says another transcription is running when the start is rejected as busy", async () => {
    mockBackend({ transcribe_file: () => Promise.reject(BUSY) });
    await openPage();
    await startJob();

    expect(
      screen.getByText("Another transcription is running. Try again when it has finished.")
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Transcribe" })).toBeEnabled();
  });

  describe("YouTube import kept outside the page", () => {
    const url = "https://youtu.be/abc";
    const imported = {
      audioPath: "/data/imports/Talk.wav",
      title: "Talk",
      durationMs: 1000,
      sourceUrl: url,
      thumbnailUrl: null,
    };

    it("youtube_import_survives_navigation", async () => {
      const download = deferred<typeof imported>();
      mockBackend({ import_youtube: () => download.promise });
      const first = await openPage();
      await startImport(url);
      first.unmount();

      const second = await openPage();
      expect(screen.getByPlaceholderText(/youtube\.com/)).toHaveValue(url);
      expect(screen.getByText("Importing…")).toBeInTheDocument();
      second.unmount();

      await act(async () => download.resolve(imported));
      await openPage();

      expect(screen.getByText("Talk.wav")).toBeInTheDocument();
      expect(screen.getByPlaceholderText(/youtube\.com/)).toHaveValue("");
      await waitFor(() => expect(screen.getByRole("button", { name: "Transcribe" })).toBeEnabled());
    });

    it("opens Models from the no-models notice without reloading the app", async () => {
      const download = deferred<typeof imported>();
      mockBackend({
        list_models: () => Promise.resolve([]),
        import_youtube: () => download.promise,
      });
      await openPage();
      await startImport(url);
      act(() => {
        useTranscriptionJobStore
          .getState()
          .selectFile({ path: "/Users/test/talk.wav", name: "talk.wav" });
      });

      const link = screen.getByRole("link", { name: "Download a model" });
      // false: the router took the click over, so the webview loads no document.
      let documentNavigation!: boolean;
      await act(async () => {
        documentNavigation = fireEvent.click(link);
      });

      expect(documentNavigation).toBe(false);
      expect(currentPath()).toBe("/models");
      const state = useTranscriptionJobStore.getState();
      expect(state.youtubeImport).toMatchObject({ url, status: "importing" });
      expect(state.selectedFile).toEqual({ path: "/Users/test/talk.wav", name: "talk.wav" });
      // The pending import still delivers its result.
      await act(async () => download.resolve(imported));
      expect(useTranscriptionJobStore.getState().selectedFile?.path).toBe(imported.audioPath);
    });

    it("shows on return why an import failed, with its link", async () => {
      const download = deferred<typeof imported>();
      mockBackend({ import_youtube: () => download.promise });
      const view = await openPage();
      await startImport(url);
      view.unmount();

      await act(async () =>
        download.reject({ kind: "ImportError", detail: { message: "Video unavailable" } })
      );
      await openPage();

      expect(screen.getByText("Video unavailable")).toBeInTheDocument();
      expect(screen.getByPlaceholderText(/youtube\.com/)).toHaveValue(url);
    });
  });
});
