import { StrictMode } from "react";
import { act, render, screen } from "@testing-library/react";
import {
  MemoryRouter,
  Outlet,
  useNavigate,
  useParams,
  type NavigateFunction,
} from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

type Handler = (event: { payload: unknown }) => void;

const { invokeMock, listenMock, listeners } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
  listenMock: vi.fn(),
  listeners: new Map<string, Set<Handler>>(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));
vi.mock("@tauri-apps/api/event", () => ({ listen: listenMock }));
vi.mock("sonner", () => ({
  Toaster: () => null,
  toast: { error: vi.fn(), info: vi.fn(), success: vi.fn(), warning: vi.fn() },
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string, fallback?: string) => fallback ?? key }),
}));
vi.mock("@/i18n", () => ({
  default: { options: { resources: { en: {} } }, changeLanguage: vi.fn(), t: (key: string) => key },
}));
vi.mock("@/stores/settingsStore", () => ({
  useSettingsStore: () => ({ settings: null, loadSettings: vi.fn() }),
}));
vi.mock("@/stores/updateStore", () => ({
  useUpdateStore: () => ({ loadVersion: vi.fn(), checkForUpdate: vi.fn() }),
}));
vi.mock("@/components/common/Layout", () => ({ Layout: () => <Outlet /> }));
vi.mock("@/components/library/TranscriptDetail", () => ({
  TranscriptDetail: () => {
    const { id } = useParams<{ id: string }>();
    if (id === "broken") throw new Error("malformed transcript");
    return <div>Transcript {id}</div>;
  },
}));
vi.mock("@/components/transcription/DropZone", () => ({ DropZone: () => <div>Drop zone</div> }));
vi.mock("@/components/recording/RecordingPanel", () => ({
  RecordingPanel: () => <div>Recording panel</div>,
}));
vi.mock("@/lib/autoTranslate", () => ({
  initAutoTranslate: vi.fn(() => Promise.resolve(() => {})),
}));
vi.mock("@/lib/watchFolderBridge", () => ({
  initWatchFolderBridge: vi.fn(() => Promise.resolve(() => {})),
}));
vi.mock("@/lib/recordingBridge", () => ({
  initRecordingBridge: vi.fn(() => Promise.resolve(() => {})),
}));

let navigate: NavigateFunction;

function RouterProbe() {
  navigate = useNavigate();
  return null;
}

function emit(event: string, payload: unknown) {
  listeners.get(event)?.forEach((handler) => handler({ payload }));
}

function register(event: string, handler: Handler) {
  const handlers = listeners.get(event) ?? new Set<Handler>();
  listeners.set(event, handlers.add(handler));
  return Promise.resolve(() => void handlers.delete(handler));
}

/**
 * Render a fresh App (bridges keep module state) and let its listeners
 * register. StrictMode mounts effects twice; a production build does not.
 */
async function renderApp(path = "/library", { strict = true } = {}) {
  vi.resetModules();
  const { default: App } = await import("@/App");
  const app = (
    <MemoryRouter initialEntries={[path]}>
      <App />
      <RouterProbe />
    </MemoryRouter>
  );
  const view = render(strict ? <StrictMode>{app}</StrictMode> : app);
  await act(async () => {});
  return view;
}

async function goTo(path: string) {
  await act(async () => {
    await navigate(path);
  });
}

describe("App shell", () => {
  beforeEach(() => {
    listeners.clear();
    listenMock.mockReset().mockImplementation(register);
    invokeMock.mockReset().mockImplementation((command: string) => {
      if (command === "list_transcripts") return Promise.resolve({ items: [], total: 0 });
      return Promise.resolve(command === "list_models" ? [] : 0);
    });
    vi.stubGlobal(
      "matchMedia",
      vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }))
    );
  });

  it("mounts one library listener for the whole app and refreshes on completion", async () => {
    await renderApp();
    await goTo("/transcribe");
    await goTo("/recording");
    expect(screen.getByText("Recording panel")).toBeInTheDocument();
    // One each from the library and transcription job bridges. Only the
    // library bridge follows the recording status here.
    expect(listeners.get("transcription:complete")?.size).toBe(2);
    expect(listeners.get("recording:status")?.size).toBe(1);

    act(() => emit("transcription:complete", { jobId: "job-1", transcriptId: "t-1" }));

    // The refresh is debounced on a real timer.
    await vi.waitFor(
      () => expect(invokeMock).toHaveBeenCalledWith("list_transcripts", expect.anything()),
      { timeout: 3000 }
    );
  });

  it("mounts one transcription job bridge for the whole app", async () => {
    await renderApp();
    await goTo("/transcribe");
    await goTo("/recording");

    expect(listeners.get("youtube:download-progress")?.size).toBe(1);
    expect(listeners.get("transcription:progress")?.size).toBe(1);
  });

  it("opens a finished transcript from the toast shown on another page", async () => {
    await renderApp("/recording");
    // The instances the freshly imported App uses.
    const { toast } = await import("sonner");
    const { useTranscriptionJobStore } = await import("@/stores/transcriptionJobStore");
    invokeMock.mockResolvedValue({ jobId: "job-1", transcriptId: "tx-1" });
    await act(async () => {
      useTranscriptionJobStore.getState().selectFile({ path: "/a.wav", name: "a.wav" });
      await useTranscriptionJobStore.getState().startFileJob("base", {} as never);
    });

    act(() => emit("transcription:complete", { jobId: "job-1", transcriptId: "tx-1" }));

    const options = vi.mocked(toast.success).mock.calls[0]?.[1];
    const action = options?.action as unknown as { onClick: () => void } | undefined;
    expect(action).toBeDefined();
    await act(async () => action?.onClick());
    expect(screen.getByText("Transcript tx-1")).toBeInTheDocument();
  });

  it("error_clears_on_navigation", async () => {
    // React and the boundary both log the thrown error.
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    await renderApp("/library/broken");
    expect(screen.getByText("Something went wrong")).toBeInTheDocument();

    // Same route, other transcript.
    await goTo("/library/fine");
    expect(screen.getByText("Transcript fine")).toBeInTheDocument();
    expect(screen.queryByText("Something went wrong")).not.toBeInTheDocument();

    // Arriving at a failing page still shows its error, and leaving clears it.
    await goTo("/library/broken");
    expect(screen.getByText("Something went wrong")).toBeInTheDocument();
    await goTo("/transcribe");
    expect(screen.getByText("Drop zone")).toBeInTheDocument();
    expect(screen.queryByText("Something went wrong")).not.toBeInTheDocument();
    consoleError.mockRestore();
  });

  it("registers the tray bridge once and keeps it across route changes", async () => {
    for (const strict of [false, true]) {
      listeners.clear();
      listenMock.mockClear();
      const view = await renderApp("/library", { strict });

      await goTo("/recording");
      await goTo("/transcribe");

      const registrations = listenMock.mock.calls.filter(
        ([event]) => event === "tray://record/stopped"
      );
      expect(registrations).toHaveLength(1);
      expect(listeners.get("tray://record/stopped")?.size).toBe(1);

      // The listener registered at startup still navigates with the live router.
      await act(async () => {
        emit("tray://record/stopped", {
          audioPath: "/rec.wav",
          transcriptId: "tx-1",
          recordingId: "rec-1",
        });
      });
      expect(screen.getByText("Transcript tx-1")).toBeInTheDocument();
      view.unmount();
    }
  });

  it("asks what the platform supports once, under StrictMode too", async () => {
    await renderApp("/library", { strict: true });
    await goTo("/recording");

    expect(
      invokeMock.mock.calls.filter(([command]) => command === "get_platform_support")
    ).toHaveLength(1);
  });

  it("logs a tray listener that could not be registered", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    listenMock.mockImplementation((event: string, handler: Handler) =>
      event === "tray://record/pause"
        ? Promise.reject(new Error("ipc down"))
        : register(event, handler)
    );

    await renderApp();

    expect(consoleError).toHaveBeenCalledWith("[tray] listener setup failed:", expect.any(Error));
    consoleError.mockRestore();
  });
});
