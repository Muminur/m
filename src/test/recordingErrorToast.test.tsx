import { StrictMode } from "react";
import { act, render, screen } from "@testing-library/react";
import { MemoryRouter, Outlet, useParams } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import App from "@/App";
import { toast } from "sonner";
import i18n from "@/i18n";

type Handler = (event: { payload: unknown }) => void;

const { listeners } = vi.hoisted(() => ({ listeners: new Map<string, Set<Handler>>() }));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn((command: string) => {
    if (command === "list_transcripts") return Promise.resolve({ items: [], total: 0 });
    return Promise.resolve(command === "list_models" ? [] : 0);
  }),
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn((event: string, handler: Handler) => {
    const handlers = listeners.get(event) ?? new Set<Handler>();
    listeners.set(event, handlers.add(handler));
    return Promise.resolve(() => void handlers.delete(handler));
  }),
}));
vi.mock("sonner", () => ({
  Toaster: () => null,
  toast: { error: vi.fn(), info: vi.fn(), success: vi.fn(), warning: vi.fn() },
}));
vi.mock("@/stores/settingsStore", () => ({
  useSettingsStore: () => ({ settings: null, loadSettings: vi.fn() }),
}));
vi.mock("@/stores/updateStore", () => ({
  useUpdateStore: () => ({ loadVersion: vi.fn(), checkForUpdate: vi.fn() }),
}));
vi.mock("@/components/common/Layout", () => ({ Layout: () => <Outlet /> }));
vi.mock("@/components/library/TranscriptDetail", () => ({
  TranscriptDetail: () => <div>Transcript {useParams<{ id: string }>().id}</div>,
}));
vi.mock("@/components/recording/RecordingPanel", () => ({
  RecordingPanel: () => <div>Recording panel</div>,
}));

describe("a recording that fails", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
    vi.stubGlobal(
      "matchMedia",
      vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }))
    );
  });

  it("shows exactly one toast that opens the saved transcript", async () => {
    render(
      <StrictMode>
        <MemoryRouter initialEntries={["/recording"]}>
          <App />
        </MemoryRouter>
      </StrictMode>
    );
    await act(async () => {});
    // The library reloads on the same event, so there are other listeners.
    expect(listeners.get("recording:error")?.size).toBe(2);

    act(() =>
      listeners.get("recording:error")?.forEach((handler) =>
        handler({
          payload: { recordingId: "rec-1", transcriptId: "tx-1", reason: "The disk is full" },
        })
      )
    );

    expect(toast.error).toHaveBeenCalledTimes(1);
    const options = vi.mocked(toast.error).mock.calls[0][1];
    await act(async () => (options?.action as unknown as { onClick: () => void }).onClick());
    expect(screen.getByText("Transcript tx-1")).toBeInTheDocument();
  });
});
