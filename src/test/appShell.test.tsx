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
  useTranslation: () => ({ t: (key: string) => key }),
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

/** Render a fresh App (bridges keep module state) and let its listeners register. */
async function renderApp(path = "/library") {
  vi.resetModules();
  const { default: App } = await import("@/App");
  render(
    <StrictMode>
      <MemoryRouter initialEntries={[path]}>
        <App />
        <RouterProbe />
      </MemoryRouter>
    </StrictMode>
  );
  await act(async () => {});
}

async function goTo(path: string) {
  await act(async () => {
    await navigate(path);
  });
}

describe("App shell", () => {
  beforeEach(() => {
    listeners.clear();
    listenMock.mockReset().mockImplementation((event: string, handler: Handler) => {
      const handlers = listeners.get(event) ?? new Set<Handler>();
      listeners.set(event, handlers.add(handler));
      return Promise.resolve(() => void handlers.delete(handler));
    });
    invokeMock
      .mockReset()
      .mockImplementation((command: string) =>
        Promise.resolve(command === "list_transcripts" ? { items: [], total: 0 } : 0)
      );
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
    expect(listeners.get("transcription:complete")?.size).toBe(1);

    act(() => emit("transcription:complete", { jobId: "job-1", transcriptId: "t-1" }));

    await vi.waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith("list_transcripts", expect.anything())
    );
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
});
