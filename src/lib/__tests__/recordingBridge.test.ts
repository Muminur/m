import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { initRecordingBridge } from "../recordingBridge";
import { useRecordingStore } from "@/stores/recordingStore";
import { toast } from "sonner";
import i18n from "@/i18n";

type Listener = (event: { payload: Record<string, unknown> }) => void;

const mockInvoke = vi.fn();
const listeners = new Map<string, Set<Listener>>();
let statusListener: Listener | null = null;

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => mockInvoke(...args),
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn((event: string, callback: Listener) => {
    const callbacks = listeners.get(event) ?? new Set<Listener>();
    listeners.set(event, callbacks.add(callback));
    if (event === "recording:status") statusListener = callback;
    return Promise.resolve(() => {
      callbacks.delete(callback);
      if (event === "recording:status") statusListener = null;
    });
  }),
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn() } }));

function emit(event: string, payload: Record<string, unknown>) {
  listeners.get(event)?.forEach((callback) => callback({ payload }));
}

describe("recordingBridge", () => {
  let dispose: (() => void) | null = null;

  beforeEach(async () => {
    await i18n.changeLanguage("en");
    mockInvoke
      .mockReset()
      .mockImplementation((command: string) =>
        Promise.resolve(command === "get_recording_level" ? { status: "idle" } : "idle")
      );
    vi.mocked(toast.error).mockClear();
    listeners.clear();
    useRecordingStore.setState({
      status: "idle",
      recordingId: null,
      durationMs: 0,
      audioLevel: -60,
    });
  });

  afterEach(() => {
    dispose?.();
    dispose = null;
  });

  it("hydrates camelCase backend state and follows cross-window events", async () => {
    mockInvoke.mockImplementation((command: string) => {
      if (command === "get_recording_status") return Promise.resolve("recording");
      if (command === "get_recording_level") {
        return Promise.resolve({
          status: "recording",
          levelDb: -18,
          durationMs: 2300,
        });
      }
      return Promise.resolve();
    });

    dispose = await initRecordingBridge();
    expect(useRecordingStore.getState()).toMatchObject({
      status: "recording",
      audioLevel: -18,
      durationMs: 2300,
    });

    statusListener?.({
      payload: { status: "paused", recordingId: "recording-1" },
    });
    expect(useRecordingStore.getState()).toMatchObject({
      status: "paused",
      recordingId: "recording-1",
    });
  });

  it("does not overwrite a newer event with a stale hydration response", async () => {
    let resolveStatus!: (value: string) => void;
    let resolveLevel!: (value: Record<string, unknown>) => void;
    mockInvoke.mockImplementation((command: string) => {
      if (command === "set_tray_state") return Promise.resolve();
      if (command === "get_recording_status") {
        return new Promise((resolve) => {
          resolveStatus = resolve;
        });
      }
      if (command === "get_recording_level") {
        return new Promise((resolve) => {
          resolveLevel = resolve;
        });
      }
      return Promise.resolve();
    });

    const initializing = initRecordingBridge();
    await vi.waitFor(() => expect(statusListener).not.toBeNull());
    statusListener?.({ payload: { status: "recording", recordingId: "new" } });
    resolveStatus("idle");
    resolveLevel({ status: "idle", levelDb: -60, durationMs: 0 });
    dispose = await initializing;

    expect(useRecordingStore.getState()).toMatchObject({
      status: "recording",
      recordingId: "new",
    });
  });

  it("clears the timer and meter when a recording ends without a Stop here", async () => {
    dispose = await initRecordingBridge();
    useRecordingStore.setState({ status: "recording", durationMs: 90_000, audioLevel: -12 });

    // The device failed: the backend only announces that it is idle again.
    emit("recording:status", { status: "idle", recordingId: null });

    expect(useRecordingStore.getState()).toMatchObject({
      status: "idle",
      durationMs: 0,
      audioLevel: -60,
    });
  });

  it("reports a failed recording once and links to what was saved", async () => {
    const navigate = vi.fn();
    // What StrictMode does: two mounts, the first one disposed again.
    const first = initRecordingBridge(navigate);
    const second = initRecordingBridge(navigate);
    (await first)();
    dispose = await second;

    emit("recording:error", {
      recordingId: "rec-1",
      transcriptId: "tx-1",
      reason: "The audio device stopped working: unplugged",
    });

    expect(toast.error).toHaveBeenCalledTimes(1);
    const [title, options] = vi.mocked(toast.error).mock.calls[0];
    expect(title).toBe("Recording problem. The recorded audio was saved.");
    expect(options).toMatchObject({
      description: "The audio device stopped working: unplugged",
      action: { label: "Open transcript" },
      // Nobody may be watching when a capture ends by itself.
      duration: Infinity,
      closeButton: true,
    });
    (options?.action as unknown as { onClick: () => void }).onClick();
    expect(navigate).toHaveBeenCalledWith("/library/tx-1");
  });

  it("offers no transcript when nothing could be saved", async () => {
    dispose = await initRecordingBridge(vi.fn());

    emit("recording:error", {
      recordingId: "rec-2",
      transcriptId: null,
      reason: "The maximum recording length was reached",
    });

    const [title, options] = vi.mocked(toast.error).mock.calls[0];
    expect(title).toBe("The recording could not be saved.");
    expect(options?.description).toBe("The maximum recording length was reached");
    expect(options?.action).toBeUndefined();
  });

  it("removes its listeners with the last dispose", async () => {
    const first = await initRecordingBridge();
    const second = await initRecordingBridge();
    first();
    expect(listeners.get("recording:error")?.size).toBe(1);
    second();

    expect(listeners.get("recording:error")?.size).toBe(0);
    expect(listeners.get("recording:status")?.size).toBe(0);
  });
});
