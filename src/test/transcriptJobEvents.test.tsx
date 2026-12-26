import { act, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@/i18n";
import { TranscriptDetail } from "@/components/library/TranscriptDetail";
import { useTranscriptStore } from "@/stores/transcriptStore";

type Handler = (event: { payload: Record<string, unknown> }) => void;

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  listen: vi.fn(),
  toast: { error: vi.fn(), warning: vi.fn(), info: vi.fn(), success: vi.fn() },
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: mocks.listen }));
vi.mock("sonner", () => ({ toast: mocks.toast }));
vi.mock("@/components/editor/Waveform", () => ({ Waveform: () => <div /> }));
vi.mock("@/components/transcription/PerformanceBar", () => ({ PerformanceBar: () => null }));

const listeners = new Map<string, Set<Handler>>();
const emit = (name: string, payload: Record<string, unknown>) =>
  act(async () => {
    listeners.get(name)?.forEach((handler) => handler({ payload }));
  });

/** Whether the backend still has the transcript. */
let stored: boolean;

const reads = () => mocks.invoke.mock.calls.filter(([name]) => name === "get_transcript").length;

function Location() {
  const { pathname, search } = useLocation();
  return <output data-testid="location">{pathname + search}</output>;
}

async function open() {
  await act(async () => {
    render(
      <MemoryRouter initialEntries={["/library/a?filter=starred"]}>
        <Location />
        <Routes>
          <Route path="/library" element={<TranscriptDetail />} />
          <Route path="/library/:id" element={<TranscriptDetail />} />
        </Routes>
      </MemoryRouter>
    );
  });
}

const streamSegment = () =>
  emit("transcription:segment", {
    jobId: "job-1",
    transcriptId: "a",
    segment: { index: 0, startMs: 0, endMs: 1000, text: "streamed words", confidence: 1 },
  });
const spinner = () => document.querySelector("svg.animate-spin");

beforeEach(() => {
  stored = true;
  listeners.clear();
  mocks.listen.mockReset().mockImplementation(async (name: string, handler: Handler) => {
    const handlers = listeners.get(name) ?? new Set<Handler>();
    listeners.set(name, handlers.add(handler));
    return () => void handlers.delete(handler);
  });
  Object.values(mocks.toast).forEach((mock) => mock.mockReset());
  mocks.invoke.mockReset().mockImplementation(async (command: string) => {
    if (command !== "get_transcript") return undefined;
    if (!stored) throw { detail: { message: "Transcript 'a' not found" } };
    return {
      transcript: { id: "a", title: "Recording", audioPath: "/audio/a.wav", wordCount: 0 },
      segments: [],
      speakers: [],
    };
  });
  Element.prototype.scrollIntoView = vi.fn();
  useTranscriptStore.getState().clearCurrent();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("a cancelled job", () => {
  it("takes its streamed rows, spinner and stall warning with it", async () => {
    await open();
    vi.useFakeTimers();
    await streamSegment();

    await emit("transcription:cancelled", { jobId: "job-9", transcriptId: "other" });
    expect(screen.getByText("streamed words")).toBeInTheDocument();

    await emit("transcription:cancelled", { jobId: "job-1", transcriptId: "a" });
    expect(screen.queryByText("streamed words")).not.toBeInTheDocument();
    expect(spinner()).not.toBeInTheDocument();

    await act(() => vi.advanceTimersByTimeAsync(61_000));
    expect(mocks.toast.warning).not.toHaveBeenCalled();
  });
});

describe.each([
  ["transcription:error", { error: "Inference failed" }],
  ["transcription:cancelled", { segmentsSaved: 0 }],
])("after %s", (event, extra) => {
  const end = () => emit(event, { jobId: "job-1", transcriptId: "a", ...extra });

  it("reads a transcript that was kept again and stays on it", async () => {
    await open();

    await end();

    expect(reads()).toBe(2);
    expect(screen.getByTestId("location")).toHaveTextContent("/library/a?filter=starred");
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Recording");
  });

  it("leaves for the library when the backend removed the transcript", async () => {
    await open();
    stored = false;

    await end();

    expect(screen.getByTestId("location")).toHaveTextContent(/^\/library\?filter=starred$/);
  });
});
