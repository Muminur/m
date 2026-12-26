import { act, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import "@/i18n";
import { TranscriptDetail } from "@/components/library/TranscriptDetail";
import { Waveform } from "@/components/editor/Waveform";
import { useTranscriptStore } from "@/stores/transcriptStore";

const mocks = vi.hoisted(() => {
  /** Behaves as wavesurfer 7.12 does where the player depends on it. */
  class FakeWaveSurfer {
    handlers = new Map<string, (error?: unknown) => void>();
    duration = 0;
    mediaError: unknown = null;
    private resolve?: () => void;
    private reject?: (reason: unknown) => void;

    on = (event: string, handler: (error?: unknown) => void) => {
      this.handlers.set(event, handler);
    };
    emit = (event: string, error?: unknown) => this.handlers.get(event)?.(error);
    /** The URLs loaded. Not vi.fn, which would handle a rejection nothing else does. */
    loaded: string[] = [];
    load = (url: string) => {
      this.loaded.push(url);
      return new Promise<void>((resolve, reject) => {
        this.resolve = resolve;
        this.reject = reject;
      });
    };
    /** load() emits "error" and then rejects. */
    failLoad(error: unknown) {
      this.emit("error", error);
      this.reject?.(error);
      this.reject = undefined;
    }
    succeed(seconds: number) {
      this.duration = seconds;
      this.emit("ready");
      this.resolve?.();
      this.reject = undefined;
    }
    /** destroy() aborts the fetch, so a load still under way fails afterwards. */
    destroy = vi.fn(() => {
      queueMicrotask(() => {
        if (this.reject) this.failLoad(new DOMException("aborted", "AbortError"));
      });
    });
    getDuration = () => this.duration;
    getMediaElement = () => ({ error: this.mediaError });
    playPause = vi.fn();
    setPlaybackRate = vi.fn();
    seekTo = vi.fn();
  }

  return { invoke: vi.fn(), players: [] as FakeWaveSurfer[], FakeWaveSurfer };
});

vi.mock("@tauri-apps/api/core", () => ({
  invoke: mocks.invoke,
  convertFileSrc: (path: string) => `asset://localhost${path}`,
}));
vi.mock("wavesurfer.js", () => ({
  default: {
    create: () => {
      const player = new mocks.FakeWaveSurfer();
      mocks.players.push(player);
      return player;
    },
  },
}));
vi.mock("sonner", () => ({
  toast: { error: vi.fn(), warning: vi.fn(), info: vi.fn(), success: vi.fn() },
}));
vi.mock("@/components/transcription/PerformanceBar", () => ({ PerformanceBar: () => null }));

/** The newest player created. */
const player = () => mocks.players[mocks.players.length - 1];
const flush = () => act(async () => {});
const waveform = (id: string) => <Waveform transcriptId={id} audioUrl={`/audio/${id}.wav`} />;

async function show(id = "a") {
  const view = render(waveform(id));
  await flush();
  return view;
}

function expectControls(state: "enabled" | "disabled") {
  const buttons = screen.getAllByRole("button");
  expect(buttons.length).toBeGreaterThan(3);
  for (const button of buttons) {
    if (state === "enabled") expect(button).toBeEnabled();
    else expect(button).toBeDisabled();
  }
}

beforeEach(() => {
  mocks.players.length = 0;
  mocks.invoke.mockReset().mockResolvedValue(undefined);
  useTranscriptStore.getState().clearCurrent();
});

describe("play button", () => {
  it("is named for what pressing it does", async () => {
    await show();

    fireEvent.click(screen.getByRole("button", { name: /play/i }));
    expect(player().playPause).toHaveBeenCalledTimes(1);

    await act(async () => player().emit("play"));
    expect(screen.queryByRole("button", { name: "Play" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Pause" })).toBeInTheDocument();

    await act(async () => player().emit("pause"));
    expect(screen.getByRole("button", { name: "Play" })).toBeInTheDocument();
  });
});

describe("audio access", () => {
  it("asks for access to the transcript's audio before loading it", async () => {
    let grant!: () => void;
    mocks.invoke.mockImplementation(() => new Promise<void>((resolve) => (grant = resolve)));

    await show();

    expect(mocks.invoke).toHaveBeenCalledWith("allow_transcript_audio", { transcriptId: "a" });
    expect(player().loaded).toEqual([]);
    await act(async () => grant());
    expect(player().loaded).toEqual(["asset://localhost/audio/a.wav"]);
  });

  it("loads the audio although access cannot be asked for", async () => {
    mocks.invoke.mockRejectedValue("Command allow_transcript_audio not found");

    await show();

    expect(mocks.invoke).toHaveBeenCalledWith("allow_transcript_audio", { transcriptId: "a" });
    expect(player().loaded).toEqual(["asset://localhost/audio/a.wav"]);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expectControls("enabled");
  });

  it("loads nothing for a player that was removed while access was pending", async () => {
    let grant: (() => void) | undefined;
    mocks.invoke.mockImplementation(() => new Promise<void>((resolve) => (grant = resolve)));
    const view = await show();
    const removed = player();

    view.unmount();
    await act(async () => grant?.());

    expect(removed.loaded).toEqual([]);
  });

  it("is asked for by the transcript page", async () => {
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command !== "get_transcript") return undefined;
      return {
        transcript: { id: "a", title: "A", audioPath: "/audio/a.wav", wordCount: 0 },
        segments: [],
        speakers: [],
      };
    });

    await act(async () => {
      render(
        <MemoryRouter initialEntries={["/library/a"]}>
          <Routes>
            <Route path="/library/:id" element={<TranscriptDetail />} />
          </Routes>
        </MemoryRouter>
      );
    });

    expect(mocks.invoke).toHaveBeenCalledWith("allow_transcript_audio", { transcriptId: "a" });
  });
});

describe("audio that cannot be loaded", () => {
  it("is reported, with the controls disabled", async () => {
    await show();

    await act(async () => player().failLoad(new Error("Failed to fetch: 404 (Not Found)")));

    expect(screen.getByRole("alert")).toHaveTextContent("The audio file could not be loaded");
    expect(screen.getByRole("alert")).toHaveTextContent("/audio/a.wav");
    expectControls("disabled");
  });

  it("is reported when the audio element rejects it and loading never settles", async () => {
    await show();

    await act(async () => {
      player().mediaError = { code: 4 };
      player().emit("error", player().mediaError);
    });

    expect(screen.getByRole("alert")).toHaveTextContent("The audio file could not be loaded");
    expectControls("disabled");
  });

  it("is not claimed when only the waveform cannot be drawn", async () => {
    await show();

    await act(async () => {
      player().duration = 60;
      player().failLoad(new DOMException("Unable to decode audio data", "EncodingError"));
    });

    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByText(/The waveform cannot be drawn/)).toBeInTheDocument();
    expect(screen.getByText("0:00 / 1:00")).toBeInTheDocument();
    expectControls("enabled");
  });

  it("is forgotten when other audio is shown", async () => {
    const view = await show("a");
    await act(async () => player().failLoad(new Error("404")));
    expect(screen.getByRole("alert")).toBeInTheDocument();

    view.rerender(waveform("b"));
    await flush();

    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expectControls("enabled");
  });

  it("is not claimed for the load the player aborts itself", async () => {
    const warn = vi.spyOn(console, "warn");
    const view = await show("a");
    const first = player();

    view.rerender(waveform("b"));
    await flush();

    expect(first.destroy).toHaveBeenCalled();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByText(/The waveform cannot be drawn/)).not.toBeInTheDocument();
    expectControls("enabled");

    view.unmount();
    await flush();
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});
