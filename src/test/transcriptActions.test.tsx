import { act, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@/i18n";
import { TranscriptDetail } from "@/components/library/TranscriptDetail";
import { initTranscriptionJobBridge } from "@/lib/transcriptionJobBridge";
import { useTranscribingStore } from "@/stores/transcribingStore";
import { useTranscriptionJobStore } from "@/stores/transcriptionJobStore";
import { useTranscriptStore } from "@/stores/transcriptStore";

/*
 * The transcript page's job actions against the real background flow, job
 * bridge and stores. Only the backend is fake; like the real one it runs a
 * single job at a time.
 */

type Handler = (event: { payload: Record<string, unknown> }) => void;

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  listen: vi.fn(),
  toast: { error: vi.fn(), warning: vi.fn(), info: vi.fn(), success: vi.fn() },
  /** The arguments of every start the page asked the background flow for. */
  starts: [] as string[][],
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: mocks.listen }));
vi.mock("sonner", () => ({ toast: mocks.toast }));
vi.mock("@/components/editor/Waveform", () => ({ Waveform: () => <div /> }));
vi.mock("@/components/transcription/PerformanceBar", () => ({ PerformanceBar: () => null }));
vi.mock("@/lib/autoTranscribe", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/autoTranscribe")>();
  return {
    ...actual,
    startTranscriptionInBackground: (audioPath: string, transcriptId: string) => {
      mocks.starts.push([audioPath, transcriptId]);
      return actual.startTranscriptionInBackground(audioPath, transcriptId);
    },
  };
});

const listeners = new Map<string, Set<Handler>>();
const emit = (name: string, payload: Record<string, unknown>) =>
  act(async () => {
    listeners.get(name)?.forEach((handler) => handler({ payload }));
  });

/** What the backend holds. Transcript "c" has no audio. */
let rows: Record<string, { audioPath?: string; segments: string[] }>;
/** The job holding the backend's single slot, if any. */
let slot: { jobId: string; transcriptId: string } | null;
let jobCount: number;
/** Commands that answer differently from the fake backend. */
let overrides: Record<string, (args: Record<string, unknown>) => unknown>;

function backend(command: string, args: Record<string, unknown> = {}): unknown {
  if (command === "get_transcript") {
    const id = args.id as string;
    const row = rows[id];
    if (!row) throw { detail: { message: `Transcript '${id}' not found` } };
    return {
      transcript: { id, title: `Title ${id}`, audioPath: row.audioPath, wordCount: 0 },
      segments: row.segments.map((text, index) => ({
        id: `${id}-s${index}`,
        transcriptId: id,
        indexNum: index,
        startMs: index * 1000,
        endMs: (index + 1) * 1000,
        text,
        isDeleted: false,
      })),
      speakers: [],
    };
  }
  if (command === "list_models") {
    return [{ id: "small", displayName: "Small", isDownloaded: true, isDefault: true }];
  }
  if (command === "transcribe_file") {
    if (slot) throw { detail: { message: "A transcription job is already running" } };
    slot = { jobId: `job-${++jobCount}`, transcriptId: args.existingTranscriptId as string };
    return { ...slot };
  }
  if (command === "cancel_transcription") return args.jobId === slot?.jobId;
  return undefined;
}

const callsTo = (command: string) =>
  mocks.invoke.mock.calls.filter(([name]) => name === command).map(([, args]) => args);

/** End a job as the backend does: free the slot, then send the event. */
async function end(kind: "complete" | "error" | "cancelled", jobId: string, transcriptId: string) {
  if (slot?.jobId === jobId) slot = null;
  const extra = kind === "error" ? { error: "Inference failed" } : {};
  await emit(`transcription:${kind}`, { jobId, transcriptId, ...extra });
}

/** A file or watch-folder job: the page did not start it and only hears about it. */
async function startElsewhere(transcriptId: string) {
  slot = { jobId: `job-${++jobCount}`, transcriptId };
  await emit("transcription:started", { ...slot });
  return slot.jobId;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((yes) => (resolve = yes));
  return { promise, resolve };
}

let navigate: ReturnType<typeof useNavigate>;

function Probe() {
  navigate = useNavigate();
  return <output data-testid="location">{useLocation().pathname}</output>;
}

async function open(id = "a") {
  await act(async () => {
    render(
      <MemoryRouter initialEntries={[`/library/${id}`]}>
        <Probe />
        <Routes>
          <Route path="/library" element={<TranscriptDetail />} />
          <Route path="/library/:id" element={<TranscriptDetail />} />
        </Routes>
      </MemoryRouter>
    );
  });
}

const button = (name: string) => screen.getByRole("button", { name });
const noButton = (name: string) =>
  expect(screen.queryByRole("button", { name })).not.toBeInTheDocument();
const click = (name: string) =>
  act(async () => {
    fireEvent.click(button(name));
  });
const location = () => screen.getByTestId("location").textContent;

let dispose: () => void;

beforeEach(async () => {
  rows = {
    a: { audioPath: "/audio/a.wav", segments: [] },
    b: { audioPath: "/audio/b.wav", segments: ["already here"] },
    c: { segments: [] },
  };
  slot = null;
  jobCount = 0;
  overrides = {};
  mocks.starts.length = 0;
  listeners.clear();
  mocks.listen.mockReset().mockImplementation(async (name: string, handler: Handler) => {
    const handlers = listeners.get(name) ?? new Set<Handler>();
    listeners.set(name, handlers.add(handler));
    return () => void handlers.delete(handler);
  });
  Object.values(mocks.toast).forEach((mock) => mock.mockReset());
  mocks.invoke
    .mockReset()
    .mockImplementation(async (command: string, args: Record<string, unknown>) =>
      (overrides[command] ?? ((given) => backend(command, given)))(args)
    );
  Element.prototype.scrollIntoView = vi.fn();
  useTranscriptStore.getState().clearCurrent();
  useTranscribingStore.setState({ pending: {} });
  useTranscriptionJobStore.setState({ jobsByTranscript: {}, fileJob: null });
  dispose = await initTranscriptionJobBridge();
});

afterEach(async () => {
  // The background flow keeps module state: end what a test left running.
  if (slot) await end("cancelled", slot.jobId, slot.transcriptId);
  dispose();
});

describe("audio that was never transcribed", () => {
  it("is offered a transcription, and nothing else is", async () => {
    await open("a");
    expect(button("Transcribe")).toBeEnabled();
    expect(screen.getByText("There is no text for this audio yet.")).toBeInTheDocument();

    for (const id of ["b", "c"]) {
      await act(async () => navigate(`/library/${id}`));
      expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(`Title ${id}`);
      noButton("Transcribe");
    }
  });

  it("is transcribed from the page", async () => {
    await open();

    await click("Transcribe");

    expect(mocks.starts).toEqual([["/audio/a.wav", "a"]]);
    expect(callsTo("transcribe_file")).toEqual([
      { audioPath: "/audio/a.wav", modelId: "small", params: null, existingTranscriptId: "a" },
    ]);
    expect(screen.getByText("Transcribing with Small…")).toBeInTheDocument();
    expect(button("Cancel")).toBeEnabled();
    noButton("Transcribe");

    rows.a.segments = ["the finished text"];
    await end("complete", "job-1", "a");

    expect(screen.getByText("the finished text")).toBeInTheDocument();
    noButton("Cancel");
    noButton("Transcribe");
  });

  it("is started once however often the button is pressed", async () => {
    const models = deferred<unknown>();
    overrides.list_models = () => models.promise;
    await open();

    await click("Transcribe");
    expect(button("Transcribe")).toBeDisabled();
    await click("Transcribe");
    expect(mocks.starts).toHaveLength(1);

    await act(async () => models.resolve(backend("list_models")));
    expect(callsTo("transcribe_file")).toHaveLength(1);
  });

  it("is offered again when the start failed", async () => {
    overrides.transcribe_file = () => {
      throw { detail: { message: "Model file is damaged" } };
    };
    await open();

    await click("Transcribe");

    expect(button("Transcribe")).toBeEnabled();
    expect(mocks.toast.error).toHaveBeenCalledWith(
      "Transcription failed: Model file is damaged",
      expect.anything()
    );
  });
});

describe("a queued transcription", () => {
  it("is shown as queued and can be cancelled", async () => {
    slot = { jobId: "other-job", transcriptId: "b" };
    await open();

    await click("Transcribe");

    expect(screen.getByText("Queued")).toBeInTheDocument();
    expect(screen.getByText(/This one is queued/)).toBeInTheDocument();
    noButton("Transcribe");

    await click("Cancel");

    expect(button("Transcribe")).toBeEnabled();
    expect(screen.queryByText("Queued")).not.toBeInTheDocument();
    // It had not reached the backend.
    expect(callsTo("cancel_transcription")).toEqual([]);
    slot = null;
  });
});

describe("a running transcription", () => {
  it("is shown with its progress although it was started elsewhere", async () => {
    const jobId = await startElsewhere("a");
    await open();

    expect(screen.getByText("Transcribing…")).toBeInTheDocument();
    expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "0");

    await emit("transcription:progress", { jobId, progress: 0.42 });

    expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "42");
    expect(screen.getByText("42%")).toBeInTheDocument();
    expect(button("Cancel")).toBeEnabled();
    noButton("Transcribe");
  });

  it("is asked to stop once, and waits for the job to end", async () => {
    const answer = deferred<boolean>();
    overrides.cancel_transcription = () => answer.promise;
    await startElsewhere("a");
    await open();

    await click("Cancel");
    expect(button("Cancelling…")).toBeDisabled();
    await click("Cancelling…");
    expect(callsTo("cancel_transcription")).toEqual([{ jobId: "job-1" }]);

    await act(async () => answer.resolve(true));
    expect(button("Cancelling…")).toBeDisabled();
  });

  it("can be asked again when there was nothing to stop", async () => {
    overrides.cancel_transcription = () => false;
    await startElsewhere("a");
    await open();

    await click("Cancel");

    expect(button("Cancel")).toBeEnabled();
  });

  it("can be asked again when the request failed", async () => {
    overrides.cancel_transcription = () => {
      throw { detail: { message: "IPC closed" } };
    };
    await startElsewhere("a");
    await open();

    await click("Cancel");

    expect(button("Cancel")).toBeEnabled();
    expect(mocks.toast.error).toHaveBeenCalledWith(
      "Could not cancel the transcription: IPC closed"
    );
  });

  it("is shown above the text of a transcript that has some", async () => {
    await startElsewhere("b");
    await open("b");

    expect(screen.getByText("Transcribing…")).toBeInTheDocument();
    expect(screen.getByText("already here")).toBeInTheDocument();
    expect(button("Cancel")).toBeEnabled();
  });
});

describe("a job that ends without a result", () => {
  it.each(["cancelled", "error"] as const)(
    "%s: a recording keeps its page and is offered a transcription again",
    async (kind) => {
      await open();
      await click("Transcribe");
      if (kind === "cancelled") {
        await click("Cancel");
        expect(callsTo("cancel_transcription")).toEqual([{ jobId: "job-1" }]);
      }

      await end(kind, "job-1", "a");

      expect(button("Transcribe")).toBeEnabled();
      noButton("Cancel");
      noButton("Cancelling…");
      expect(screen.queryByText(/Transcribing/)).not.toBeInTheDocument();
      expect(location()).toBe("/library/a");

      // And the offer works.
      await click("Transcribe");
      expect(button("Cancel")).toBeEnabled();
    }
  );

  it.each(["cancelled", "error"] as const)(
    "%s: a file job's removed transcript leaves for the library",
    async (kind) => {
      const jobId = await startElsewhere("a");
      await open();
      if (kind === "cancelled") await click("Cancel");

      delete rows.a;
      await end(kind, jobId, "a");

      expect(location()).toBe("/library");
    }
  );
});
