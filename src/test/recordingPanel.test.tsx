import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, act, fireEvent, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { RecordingPanel } from "@/components/recording/RecordingPanel";
import { useRecordingStore } from "@/stores/recordingStore";
import { startTranscriptionInBackground } from "@/lib/autoTranscribe";
import "@/i18n";

const mockInvoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => mockInvoke(...args),
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(() => Promise.resolve(() => {})),
  emit: vi.fn(() => Promise.resolve()),
}));

// Capture the navigate call the Stop handler makes. Keep the real
// MemoryRouter (so useNavigate resolves) but override the hook itself.
const mockNavigate = vi.fn();
vi.mock("react-router-dom", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-router-dom")>();
  return { ...actual, useNavigate: () => mockNavigate };
});

// Stub out the fire-and-forget transcription so tests don't invoke whisper.
vi.mock("@/lib/autoTranscribe", () => ({
  startTranscriptionInBackground: vi.fn(() => Promise.resolve()),
}));

// RecordingPanel now uses useNavigate() (redirect to the new transcript on
// stop), so it must be rendered inside a Router in tests.
const renderPanel = () => render(<RecordingPanel />, { wrapper: MemoryRouter });

describe("RecordingPanel", () => {
  beforeEach(async () => {
    mockInvoke.mockReset();
    mockNavigate.mockReset();
    vi.mocked(startTranscriptionInBackground).mockClear();
    mockInvoke.mockImplementation((cmd: string) => {
      if (cmd === "get_audio_devices") return Promise.resolve([]);
      if (cmd === "is_system_audio_available") return Promise.resolve(false);
      return Promise.resolve();
    });
    await act(async () => {
      useRecordingStore.setState({
        status: "idle",
        recordingId: null,
        audioSource: "Microphone",
        selectedDeviceId: null,
        devices: [],
        durationMs: 0,
        audioLevel: 0,
        isLoadingDevices: false,
        isStarting: false,
        error: null,
      });
    });
  });

  it("renders the Recording heading and description", async () => {
    await act(async () => {
      renderPanel();
    });

    expect(screen.getByText("Recording")).toBeInTheDocument();
    expect(screen.getByText(/Capture audio from microphone or system audio/)).toBeInTheDocument();
  });

  it("renders audio source buttons", async () => {
    await act(async () => {
      renderPanel();
    });

    expect(screen.getByText("Microphone")).toBeInTheDocument();
    expect(screen.getByText("System")).toBeInTheDocument();
    expect(screen.getByText("Both")).toBeInTheDocument();
  });

  it("disables unavailable system audio sources", async () => {
    await act(async () => {
      renderPanel();
    });

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "System" })).toBeDisabled();
      expect(screen.getByRole("button", { name: "Both" })).toBeDisabled();
    });
    expect(
      screen.getByText(/System and combined audio capture are unavailable/)
    ).toBeInTheDocument();
  });

  it("enables system audio sources when the backend supports them", async () => {
    mockInvoke.mockImplementation((cmd: string) => {
      if (cmd === "get_audio_devices") return Promise.resolve([]);
      if (cmd === "is_system_audio_available") return Promise.resolve(true);
      return Promise.resolve();
    });

    await act(async () => {
      renderPanel();
    });

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "System" })).toBeEnabled();
      expect(screen.getByRole("button", { name: "Both" })).toBeEnabled();
    });
  });

  it("shows Start Recording button in idle state", async () => {
    await act(async () => {
      renderPanel();
    });

    expect(screen.getByText("Start Recording")).toBeInTheDocument();
  });

  it("shows Pause and Stop buttons in recording state", async () => {
    useRecordingStore.setState({ status: "recording" });

    await act(async () => {
      renderPanel();
    });

    expect(screen.getByText("Pause")).toBeInTheDocument();
    expect(screen.getByText("Stop")).toBeInTheDocument();
    expect(screen.getByText("Recording...")).toBeInTheDocument();
  });

  it("shows Resume and Stop buttons in paused state", async () => {
    useRecordingStore.setState({ status: "paused" });

    await act(async () => {
      renderPanel();
    });

    expect(screen.getByText("Resume")).toBeInTheDocument();
    expect(screen.getByText("Stop")).toBeInTheDocument();
    expect(screen.getByText("Paused")).toBeInTheDocument();
  });

  it("displays a minute or more as m:ss", async () => {
    useRecordingStore.setState({ durationMs: 65000 }); // 1:05

    await act(async () => {
      renderPanel();
    });

    expect(screen.getByText("1:05")).toBeInTheDocument();
  });

  it("displays less than a minute in seconds", async () => {
    await act(async () => {
      renderPanel();
    });

    expect(screen.getByText("0 s")).toBeInTheDocument();
  });

  it("displays audio level in dB", async () => {
    useRecordingStore.setState({ audioLevel: -25.3 });

    await act(async () => {
      renderPanel();
    });

    expect(screen.getByText("-25.3 dB")).toBeInTheDocument();
  });

  it("reads camelCase recording levels emitted by the Rust backend", async () => {
    mockInvoke.mockImplementation((cmd: string) => {
      if (cmd === "get_audio_devices") return Promise.resolve([]);
      if (cmd === "is_system_audio_available") return Promise.resolve(false);
      if (cmd === "get_recording_level") {
        return Promise.resolve({
          levelDb: -12.5,
          durationMs: 4200,
          status: "recording",
        });
      }
      return Promise.resolve();
    });
    useRecordingStore.setState({ status: "recording" });

    await act(async () => {
      renderPanel();
    });

    await waitFor(() => {
      expect(screen.getByText("-12.5 dB")).toBeInTheDocument();
      expect(screen.getByText("4 s")).toBeInTheDocument();
    });
  });

  it("displays error when present", async () => {
    // Make loadDevices fail to set error naturally
    mockInvoke.mockImplementation((cmd: string) => {
      if (cmd === "get_audio_devices") return Promise.reject("Microphone access denied");
      return Promise.resolve();
    });

    await act(async () => {
      renderPanel();
    });

    expect(screen.getByText("Microphone access denied")).toBeInTheDocument();
  });

  it("renders VU meter level indicator", async () => {
    await act(async () => {
      renderPanel();
    });

    expect(screen.getByText("Level")).toBeInTheDocument();
  });

  it("navigates to the new transcript and auto-transcribes on Stop", async () => {
    // stop_recording resolves with the placeholder transcript created by the
    // backend. The Stop handler must navigate there, then fire transcription.
    const stopResult = {
      audioPath: "/tmp/rec-42.wav",
      transcriptId: "transcript-42",
      recordingId: "rec-42",
    };
    mockInvoke.mockImplementation((cmd: string) => {
      if (cmd === "get_audio_devices") return Promise.resolve([]);
      if (cmd === "stop_recording") return Promise.resolve(stopResult);
      return Promise.resolve();
    });
    useRecordingStore.setState({ status: "recording" });

    await act(async () => {
      renderPanel();
    });

    await act(async () => {
      fireEvent.click(screen.getByText("Stop"));
    });

    await waitFor(() => {
      expect(mockNavigate).toHaveBeenCalledWith("/library/transcript-42");
    });
    expect(startTranscriptionInBackground).toHaveBeenCalledWith("/tmp/rec-42.wav", "transcript-42");
  });

  it("sends only one start while the device is still opening", async () => {
    let opened!: (recordingId: string) => void;
    let starts = 0;
    mockInvoke.mockImplementation((cmd: string) => {
      if (cmd === "start_recording") {
        // The backend refuses a second request while the first one opens.
        starts += 1;
        if (starts > 1) return Promise.reject("Already recording");
        return new Promise((resolve) => (opened = resolve));
      }
      if (cmd === "get_audio_devices") return Promise.resolve([]);
      if (cmd === "is_system_audio_available") return Promise.resolve(false);
      return Promise.resolve();
    });
    await act(async () => {
      renderPanel();
    });
    const startButton = screen.getByRole("button", { name: /start recording/i });

    await act(async () => {
      fireEvent.click(startButton);
    });
    // The tray menu goes straight to the store.
    await act(async () => {
      void useRecordingStore.getState().startRecording();
    });

    expect(starts).toBe(1);
    expect(startButton).toBeDisabled();

    await act(async () => opened("rec-1"));
    expect(screen.queryByText("Already recording")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /stop/i })).toBeEnabled();
  });

  it("keeps showing a selected device that is gone and stays usable when Start fails", async () => {
    const reason =
      "The selected input device 'USB Microphone' was not found. Reconnect it or choose another device.";
    useRecordingStore.setState({ selectedDeviceId: "USB Microphone" });
    mockInvoke.mockImplementation((cmd: string) => {
      if (cmd === "get_audio_devices") {
        return Promise.resolve([
          { id: "Built-in", name: "Built-in", isDefault: true, isInput: true },
        ]);
      }
      if (cmd === "is_system_audio_available") return Promise.resolve(false);
      if (cmd === "start_recording") {
        return Promise.reject({
          kind: "AudioError",
          detail: { code: "DeviceNotFound", message: reason },
        });
      }
      return Promise.resolve();
    });
    await act(async () => {
      renderPanel();
    });

    // Not "Default device": Start would still ask for the missing one.
    const select = screen.getByRole("combobox");
    expect(select).toHaveValue("USB Microphone");
    expect(
      screen.getByRole("option", { name: "USB Microphone (not connected)" })
    ).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /start recording/i }));
    });

    expect(screen.getByText(reason)).toBeInTheDocument();
    expect(useRecordingStore.getState().status).toBe("idle");
    expect(screen.getByRole("button", { name: /start recording/i })).toBeEnabled();
    await act(async () => {
      fireEvent.change(select, { target: { value: "Built-in" } });
    });
    expect(useRecordingStore.getState().selectedDeviceId).toBe("Built-in");
    expect(screen.queryByRole("option", { name: /not connected/ })).not.toBeInTheDocument();
  });

  describe("level meter", () => {
    const levelCalls = () =>
      mockInvoke.mock.calls.filter(([command]) => command === "get_recording_level").length;

    /** Answer each level request with `reply`; the rest as usual. */
    function answerLevel(reply: () => Promise<unknown>) {
      mockInvoke.mockImplementation((command: string) => {
        if (command === "get_recording_level") return reply();
        if (command === "get_audio_devices") return Promise.resolve([]);
        if (command === "is_system_audio_available") return Promise.resolve(false);
        return Promise.resolve();
      });
    }

    const level = (durationMs: number) => ({ levelDb: -12, durationMs, status: "recording" });

    /** A level request the test answers itself. */
    function holdLevel() {
      let answer!: (value: unknown) => void;
      answerLevel(() => new Promise((resolve) => (answer = resolve)));
      return (value: unknown) => act(async () => answer(value));
    }

    async function renderRecording(status: "recording" | "paused" = "recording") {
      useRecordingStore.setState({ status });
      let view!: ReturnType<typeof renderPanel>;
      await act(async () => {
        view = renderPanel();
      });
      return view;
    }

    const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it("reads about ten times a second", async () => {
      answerLevel(() => Promise.resolve(level(1000)));
      await renderRecording();

      await advance(1000);

      expect(levelCalls()).toBeGreaterThanOrEqual(9);
      expect(levelCalls()).toBeLessThanOrEqual(11);
    });

    it("waits for each reply before asking again", async () => {
      const answer = holdLevel();
      await renderRecording();

      await advance(1000);
      expect(levelCalls()).toBe(1);

      await answer(level(1000));
      await advance(100);
      expect(levelCalls()).toBe(2);
    });

    it("reads once while paused, for the elapsed time, and then stops", async () => {
      answerLevel(() => Promise.resolve(level(7000)));
      await renderRecording("paused");

      await advance(1000);
      expect(levelCalls()).toBe(1);
      expect(screen.getByText("7 s")).toBeInTheDocument();

      await act(async () => useRecordingStore.setState({ status: "recording" }));
      await advance(500);
      expect(levelCalls()).toBeGreaterThan(3);
    });

    it("ignores a reply that arrives after the recording ended", async () => {
      const answer = holdLevel();
      await renderRecording();
      await advance(100);

      await act(async () => useRecordingStore.setState({ status: "idle", durationMs: 0 }));
      await answer(level(5000));
      await advance(1000);

      expect(useRecordingStore.getState().durationMs).toBe(0);
      expect(levelCalls()).toBe(1);
    });

    it("ignores a reply that arrives after the page closed", async () => {
      const answer = holdLevel();
      const view = await renderRecording();
      await advance(100);

      view.unmount();
      await answer(level(5000));
      await advance(1000);

      expect(useRecordingStore.getState().durationMs).toBe(0);
      expect(levelCalls()).toBe(1);
    });
  });

  it("does not navigate when Stop fails (null result)", async () => {
    // stop_recording rejects → store returns null → no navigation, no transcribe.
    mockInvoke.mockImplementation((cmd: string) => {
      if (cmd === "get_audio_devices") return Promise.resolve([]);
      if (cmd === "stop_recording") return Promise.reject("device gone");
      return Promise.resolve();
    });
    useRecordingStore.setState({ status: "recording" });

    await act(async () => {
      renderPanel();
    });

    await act(async () => {
      fireEvent.click(screen.getByText("Stop"));
    });

    expect(mockNavigate).not.toHaveBeenCalled();
    expect(startTranscriptionInBackground).not.toHaveBeenCalled();
  });
});
