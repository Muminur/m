import { describe, it, expect, vi, beforeEach } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { Layout } from "@/components/common/Layout";

// Mock Tauri APIs
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(() => Promise.resolve(null)),
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(() => Promise.resolve(() => {})),
  emit: vi.fn(() => Promise.resolve()),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({
  open: vi.fn(),
}));

// Mock i18n
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string) => fallback ?? key,
    i18n: { language: "en", changeLanguage: vi.fn() },
  }),
  // The app's i18n setup, which the layout's imports reach, needs it.
  initReactI18next: { type: "3rdParty", init: () => {} },
}));

// Mock stores that initialize on mount
vi.mock("@/stores/settingsStore", () => ({
  useSettingsStore: vi.fn(() => ({
    settings: { theme: "system" },
    updateSettings: vi.fn(),
  })),
}));

vi.mock("@/stores/updateStore", () => ({
  useUpdateStore: vi.fn(() => ({
    appVersion: null,
    loadVersion: vi.fn(),
  })),
}));

vi.mock("@/stores/libraryStore", () => {
  const state = {
    transcripts: [],
    isLoading: false,
    error: null,
    sort: { field: "created_at", direction: "desc" },
    loadTranscripts: vi.fn(),
    setSort: vi.fn(),
  };
  const useLibraryStore = Object.assign(
    vi.fn((selector: (store: typeof state) => unknown) => selector(state)),
    { setState: vi.fn() }
  );
  return { useLibraryStore };
});

const MAC_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)";
const WINDOWS_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Edg/131.0";
const LINUX_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0";

/** Render the layout as the webview of the given system would. */
function renderOn(userAgent: string) {
  vi.spyOn(window.navigator, "userAgent", "get").mockReturnValue(userAgent);
  return render(
    <MemoryRouter initialEntries={["/library"]}>
      <Layout />
    </MemoryRouter>
  );
}

describe("Layout", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  it("renders the 3-pane layout with sidebar, list, and main", () => {
    render(
      <MemoryRouter initialEntries={["/library"]}>
        <Layout />
      </MemoryRouter>
    );

    // Sidebar aside element
    expect(screen.getByRole("navigation")).toBeInTheDocument();
    // Main content outlet
    expect(screen.getByRole("main")).toBeInTheDocument();
  });

  it("renders resize handles between panes", () => {
    const { container } = render(
      <MemoryRouter initialEntries={["/library"]}>
        <Layout />
      </MemoryRouter>
    );

    // Two resize handles (cursor-col-resize class)
    const resizeHandles = container.querySelectorAll(".cursor-col-resize");
    expect(resizeHandles).toHaveLength(2);
  });

  it("renders the macOS titlebar drag region", () => {
    const { container } = renderOn(MAC_AGENT);

    const strips = [...container.querySelectorAll("[data-tauri-drag-region]")];
    // One above each pane: sidebar, list and detail.
    expect(strips.map((strip) => strip.parentElement?.tagName)).toEqual(["ASIDE", "DIV", "MAIN"]);
    for (const strip of strips) {
      expect(strip.getAttribute("data-tauri-drag-region")).not.toBe("false");
      // Tauri looks at the pointer target only: the strip has to be it.
      expect(strip).toBeEmptyDOMElement();
      expect(strip).not.toHaveClass("pointer-events-none");
      // It takes its own space above the pane, so it can never cover a control,
      // also after the pane has been scrolled.
      expect(strip).not.toHaveClass("fixed");
      expect(strip).not.toHaveClass("absolute");
      expect(strip.nextElementSibling).not.toBeNull();
    }
    expect(screen.getByRole("navigation")).toBeInTheDocument();
    expect(container.querySelectorAll(".cursor-col-resize")).toHaveLength(2);
  });

  it.each([
    ["Windows", WINDOWS_AGENT],
    ["Linux", LINUX_AGENT],
  ])("leaves the window to the native title bar on %s", (_name, userAgent) => {
    const { container } = renderOn(userAgent);

    expect(container.querySelector("[data-tauri-drag-region], .drag-region")).toBeNull();
  });

  it("renders navigation links in the sidebar", () => {
    render(
      <MemoryRouter initialEntries={["/library"]}>
        <Layout />
      </MemoryRouter>
    );

    // Nav links from Sidebar
    expect(screen.getByText("nav.library")).toBeInTheDocument();
    expect(screen.getByText("nav.recording")).toBeInTheDocument();
    expect(screen.getByText("nav.transcribe")).toBeInTheDocument();
    expect(screen.getByText("nav.models")).toBeInTheDocument();
    expect(screen.getByText("nav.settings")).toBeInTheDocument();
  });

  it("keeps expanded navigation reachable by scrolling the sidebar", () => {
    render(
      <MemoryRouter initialEntries={["/library"]}>
        <Layout />
      </MemoryRouter>
    );

    expect(screen.getByRole("navigation")).toHaveClass("overflow-y-auto");
  });

  it("links the About dialog to the project repository", () => {
    render(
      <MemoryRouter initialEntries={["/library"]}>
        <Layout />
      </MemoryRouter>
    );

    fireEvent.click(screen.getByRole("button", { name: "about.title" }));
    expect(screen.getByRole("link", { name: "View on GitHub" })).toHaveAttribute(
      "href",
      "https://github.com/Muminur/whisperdesk"
    );
  });
});
