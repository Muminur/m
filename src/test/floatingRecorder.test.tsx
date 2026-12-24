import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FloatingRecorder } from "@/components/recording/FloatingRecorder";
import i18n from "@/i18n";

const invokeMock = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

let backendStatus: "idle" | "recording" | "paused";
let backendDurationMs: number;
let commandFailures: Record<string, unknown>;

/**
 * Tauri's drag script reads this attribute from the mousedown target only, so
 * a child without it swallows the drag.
 */
function startsDrag(element: Element): boolean {
  const attribute = element.getAttribute("data-tauri-drag-region");
  return attribute !== null && attribute !== "false";
}

async function renderRecorder() {
  await act(async () => {
    render(<FloatingRecorder />);
  });
}

async function click(name: string) {
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name }));
  });
}

/** Let the recorder read the backend again. */
async function poll() {
  await act(() => vi.advanceTimersByTimeAsync(300));
}

function expectOnlyTheButtonNotToDrag() {
  const button = screen.getByRole("button");
  const pill = button.parentElement as HTMLElement;
  expect(startsDrag(pill)).toBe(true);
  for (const element of pill.querySelectorAll("*")) {
    expect.soft(startsDrag(element), element.outerHTML).toBe(!button.contains(element));
  }
}

describe("FloatingRecorder", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => {});
    backendStatus = "idle";
    backendDurationMs = 61000;
    commandFailures = {};
    invokeMock.mockReset().mockImplementation((command: string) => {
      if (command in commandFailures) return Promise.reject(commandFailures[command]);
      if (command === "get_recording_level") {
        return Promise.resolve({
          status: backendStatus,
          levelDb: -20,
          durationMs: backendDurationMs,
        });
      }
      return Promise.resolve(command === "start_recording" ? "rec-1" : undefined);
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("drags by every part of the pill except its button", async () => {
    await renderRecorder();

    expectOnlyTheButtonNotToDrag();
  });

  it("shows a failed start in the pill until the next action", async () => {
    commandFailures.start_recording = {
      kind: "AudioError",
      detail: { code: "DeviceNotFound", message: "No default input device available" },
    };
    await renderRecorder();

    await click("Start recording");

    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("Start failed");
    expect(alert).toHaveAttribute("title", "No default input device available");
    expectOnlyTheButtonNotToDrag();

    // It stays while nothing else happens.
    await poll();
    expect(screen.getByRole("alert")).toBeInTheDocument();

    delete commandFailures.start_recording;
    await click("Start recording");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("shows a failed stop in the pill", async () => {
    backendStatus = "recording";
    commandFailures.float_stop_recording = "Recording stop thread failed";
    await renderRecorder();

    await click("Stop recording and transcribe");
    // The backend is idle afterwards whether or not the file could be saved.
    backendStatus = "idle";
    await poll();

    expect(screen.getByRole("alert")).toHaveTextContent("Stop failed");
  });

  it("drops the failure once a recording is started elsewhere", async () => {
    commandFailures.start_recording = "Already in use";
    await renderRecorder();
    await click("Start recording");
    expect(screen.getByRole("alert")).toBeInTheDocument();

    backendStatus = "recording";
    await poll();

    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByText("1:01")).toBeInTheDocument();
  });

  it("shows a recording of less than a minute in seconds", async () => {
    backendStatus = "recording";
    backendDurationMs = 4200;

    await renderRecorder();

    expect(screen.getByText("4 s")).toBeInTheDocument();
  });
});
