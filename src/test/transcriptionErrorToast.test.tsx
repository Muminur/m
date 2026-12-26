import { act, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Toaster, toast } from "sonner";
import "@/i18n";
import { TranscriptDetail } from "@/components/library/TranscriptDetail";
import { startTranscriptionInBackground } from "@/lib/autoTranscribe";
import { initTranscriptionJobBridge } from "@/lib/transcriptionJobBridge";
import { initWatchFolderBridge } from "@/lib/watchFolderBridge";
import { useSettingsStore } from "@/stores/settingsStore";
import { useTranscriptionJobStore } from "@/stores/transcriptionJobStore";
import { useTranscriptStore } from "@/stores/transcriptStore";

/*
 * One failed job is heard by the transcript page and by whoever started it.
 * The real toaster is used, so these count what the user sees.
 */

type Handler = (event: { payload: Record<string, unknown> }) => void;

const mocks = vi.hoisted(() => ({ invoke: vi.fn(), listen: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: mocks.listen }));
// The real one needs a canvas and an audio file.
vi.mock("@/components/editor/Waveform", () => ({ Waveform: () => <div /> }));
vi.mock("@/components/transcription/PerformanceBar", () => ({ PerformanceBar: () => null }));

const listeners = new Map<string, Set<Handler>>();
const disposers: Array<() => void> = [];

async function emit(name: string, payload: Record<string, unknown>) {
  await act(async () => {
    listeners.get(name)?.forEach((handler) => handler({ payload }));
    // The toaster adds each toast on a timer.
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
}

/** Both reports of the failure name its cause, whatever their wording. */
const failureToasts = () => screen.queryAllByText(/Inference failed/);

const failure = (jobId: string) => ({ jobId, transcriptId: "t1", error: "Inference failed" });

const DETAIL = {
  transcript: { id: "t1", title: "Talk", audioPath: "/audio/t1.wav", wordCount: 0 },
  segments: [],
  speakers: [],
};
const MODEL = { id: "base", displayName: "Base", isDownloaded: true, isDefault: true };

/** Whether `get_transcript` answers. */
let loads: boolean;
let jobId: string;

async function openPage() {
  await act(async () => {
    render(
      <MemoryRouter initialEntries={["/library/t1"]}>
        <Routes>
          <Route path="/library/:id" element={<TranscriptDetail />} />
        </Routes>
        <Toaster />
      </MemoryRouter>
    );
  });
  await waitFor(() => expect(listeners.get("transcription:error")?.size).toBeGreaterThan(0));
}

beforeEach(() => {
  loads = true;
  listeners.clear();
  mocks.listen.mockReset().mockImplementation(async (name: string, handler: Handler) => {
    const handlers = listeners.get(name) ?? new Set<Handler>();
    listeners.set(name, handlers.add(handler));
    return () => void handlers.delete(handler);
  });
  mocks.invoke.mockReset().mockImplementation(async (command: string) => {
    if (command === "get_transcript") return loads ? DETAIL : new Promise(() => {});
    if (command === "list_models") return [MODEL];
    if (command === "transcribe_file") return { jobId, transcriptId: "t1" };
    return undefined;
  });
  useTranscriptStore.getState().clearCurrent();
  useTranscriptionJobStore.setState({ fileJob: null, jobsByTranscript: {}, viewers: 0 });
});

afterEach(() => {
  disposers.splice(0).forEach((dispose) => dispose());
  toast.dismiss();
});

describe("a failed job shows one error toast", () => {
  it("when the page and the background transcription both report it", async () => {
    jobId = "job-background";
    await openPage();
    await act(async () => {
      await startTranscriptionInBackground("/audio/t1.wav", "t1");
    });

    await emit("transcription:error", failure(jobId));

    expect(failureToasts()).toHaveLength(1);
  });

  it("when the page and the watch folder both report it", async () => {
    jobId = "job-watch";
    useSettingsStore.setState({
      settings: {
        theme: "system",
        language: "en",
        networkPolicy: "allow_all",
        logsEnabled: true,
        watchFolders: [{ path: "/watched", enabled: true }],
        showOnboarding: false,
      },
    });
    disposers.push(await initWatchFolderBridge());
    await openPage();
    await emit("watch:file-detected", {
      folderPath: "/watched",
      filePath: "/watched/talk.mp3",
      fileName: "talk.mp3",
    });
    await waitFor(() =>
      expect(mocks.invoke).toHaveBeenCalledWith("transcribe_file", expect.anything())
    );

    await emit("transcription:error", failure(jobId));

    expect(failureToasts()).toHaveLength(1);
  });

  it("when the page is still loading and the job bridge reports it too", async () => {
    jobId = "job-file";
    loads = false;
    useTranscriptionJobStore.setState({
      fileJob: {
        audioPath: "/audio/t1.wav",
        fileName: "t1.wav",
        jobId,
        transcriptId: "t1",
        status: "running",
        progress: 0,
        cancelRequested: false,
        error: null,
        rejectedBusy: false,
        watched: false,
      },
    });
    disposers.push(await initTranscriptionJobBridge());
    await openPage();

    await emit("transcription:error", failure(jobId));

    expect(failureToasts()).toHaveLength(1);
  });
});
