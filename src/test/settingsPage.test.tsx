import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, act, fireEvent, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { SettingsPage } from "@/pages/SettingsPage";
import { useUpdateStore } from "@/stores/updateStore";
import i18n from "@/i18n";

const mockInvoke = vi.fn();
const { mockUpdateSettings } = vi.hoisted(() => ({
  mockUpdateSettings: vi.fn(),
}));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => mockInvoke(...args),
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(() => Promise.resolve(() => {})),
  emit: vi.fn(() => Promise.resolve()),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({
  open: vi.fn(),
}));
vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

// Mock settingsStore
vi.mock("@/stores/settingsStore", () => ({
  useSettingsStore: vi.fn(() => ({
    settings: {
      theme: "system",
      language: "en",
      accelerationBackend: "auto",
      watchFolders: [],
    },
    updateSettings: mockUpdateSettings,
  })),
}));

vi.mock("@/stores/modelStore", () => {
  const state = {
    models: [],
    loadModels: vi.fn(),
    setDefaultModel: vi.fn(),
  };
  return {
    useModelStore: Object.assign(
      vi.fn(() => state),
      {
        getState: () => state,
      }
    ),
  };
});

vi.mock("@/stores/translationModelStore", () => ({
  useTranslationModelStore: vi.fn(() => ({
    models: [],
    downloadProgress: {},
    error: null,
    loadModels: vi.fn(),
    downloadModel: vi.fn(),
    deleteModel: vi.fn(),
  })),
}));

function renderSettings() {
  return render(
    <MemoryRouter>
      <SettingsPage />
    </MemoryRouter>
  );
}

describe("SettingsPage", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
    mockInvoke.mockReset();
    mockUpdateSettings.mockReset().mockResolvedValue(undefined);
    mockInvoke.mockImplementation(() => Promise.resolve(false));
    // The real store, so that the page is tested against its real shape.
    useUpdateStore.setState({
      appVersion: null,
      update: null,
      upToDate: false,
      checking: false,
      installing: false,
      error: null,
    });
  });

  it("renders the Settings heading", async () => {
    await act(async () => {
      renderSettings();
    });

    expect(screen.getByText("Settings")).toBeInTheDocument();
  });

  it("renders Acceleration Backend section", async () => {
    await act(async () => {
      renderSettings();
    });

    expect(screen.getByText("Acceleration Backend")).toBeInTheDocument();
    expect(screen.getByText("Auto")).toBeInTheDocument();
    expect(screen.getByText("CPU Only")).toBeInTheDocument();
    expect(screen.getByText("Metal (GPU)")).toBeInTheDocument();
    expect(screen.getByText("CoreML + ANE")).toBeInTheDocument();
  });

  it("renders API Keys section", async () => {
    await act(async () => {
      renderSettings();
    });

    expect(screen.getByText("API Keys")).toBeInTheDocument();
    expect(screen.getByText("OpenAI")).toBeInTheDocument();
    expect(screen.getByText("Anthropic")).toBeInTheDocument();
    expect(screen.getByText("Groq")).toBeInTheDocument();
  });

  it("renders Watch Folders section", async () => {
    await act(async () => {
      renderSettings();
    });

    expect(screen.getByText("Watch Folders")).toBeInTheDocument();
    expect(screen.getByText(/No watch folders configured/)).toBeInTheDocument();
  });

  it("renders the language and network settings without unsupported global shortcuts", async () => {
    await act(async () => {
      renderSettings();
    });

    expect(screen.getByText("Language")).toBeInTheDocument();
    expect(screen.getByText("Network Policy")).toBeInTheDocument();
    expect(screen.queryByText("Global Shortcuts")).not.toBeInTheDocument();
  });

  it("reports a network-policy save, and leaves a failed one to the store", async () => {
    const { toast } = await import("sonner");
    await act(async () => {
      renderSettings();
    });

    const networkPolicy = screen.getByRole("combobox", { name: "Network Policy" });
    fireEvent.change(networkPolicy, { target: { value: "offline" } });
    await waitFor(() => {
      expect(mockUpdateSettings).toHaveBeenCalledWith({ networkPolicy: "offline" });
      expect(toast.success).toHaveBeenCalledWith("Network policy updated for new requests");
    });

    vi.mocked(toast.success).mockClear();
    mockUpdateSettings.mockRejectedValueOnce(new Error("save failed"));
    fireEvent.change(networkPolicy, { target: { value: "local_only" } });
    await waitFor(() => expect(networkPolicy).toBeEnabled());
    // The settings store says it failed (settingsSaveFailure.test.tsx).
    expect(toast.error).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("disables the network policy selector while saving", async () => {
    let resolveUpdate: (() => void) | undefined;
    mockUpdateSettings.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveUpdate = resolve;
        })
    );
    await act(async () => {
      renderSettings();
    });

    const networkPolicy = screen.getByRole("combobox", { name: "Network Policy" });
    fireEvent.change(networkPolicy, { target: { value: "offline" } });
    expect(networkPolicy).toBeDisabled();

    await act(async () => {
      resolveUpdate?.();
    });
    expect(networkPolicy).not.toBeDisabled();
  });

  it("renders the Auto option as checked by default", async () => {
    await act(async () => {
      renderSettings();
    });

    const autoRadio = screen.getByDisplayValue("auto");
    expect(autoRadio).toBeChecked();
  });

  it("renders CoreML option as disabled", async () => {
    await act(async () => {
      renderSettings();
    });

    const coremlRadio = screen.getByDisplayValue("core_ml");
    expect(coremlRadio).toBeDisabled();
  });

  it("disables Metal when the backend reports unsupported hardware", async () => {
    await act(async () => {
      renderSettings();
    });

    await waitFor(() => {
      expect(screen.getByDisplayValue("metal")).toBeDisabled();
    });
    expect(screen.getByText(/requires an Apple Silicon Mac/)).toBeInTheDocument();
  });

  it("shows the version, checks for an update and installs it", async () => {
    useUpdateStore.setState({ appVersion: "9.8.7" });
    mockInvoke.mockImplementation((command: string) =>
      Promise.resolve(command === "check_for_update" ? { version: "10.0.0" } : false)
    );
    await act(async () => {
      renderSettings();
    });
    expect(screen.getByText("Current version: 9.8.7")).toBeInTheDocument();
    // Nothing has been checked yet, so nothing is claimed.
    expect(screen.queryByText("WhisperDesk is up to date")).not.toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Check for Updates" }));
    });
    expect(screen.getByText("Update available: 10.0.0")).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Install & Restart" }));
    });
    expect(mockInvoke).toHaveBeenCalledWith("download_and_install_update");
  });

  it("persists the visible target when auto-translate is enabled", async () => {
    await act(async () => {
      renderSettings();
    });

    fireEvent.click(screen.getByRole("checkbox", { name: "Auto-translate after transcription" }));

    expect(mockUpdateSettings).toHaveBeenCalledWith({
      autoTranslate: true,
      autoTranslateTargetLang: "ben_Beng",
    });
  });
});
