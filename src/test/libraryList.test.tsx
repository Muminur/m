import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, useLocation, useNavigate } from "react-router-dom";
import { invoke } from "@tauri-apps/api/core";
import { LibraryList } from "@/components/library/LibraryList";
import { useLibraryStore } from "@/stores/libraryStore";
import type { Transcript, TranscriptSort } from "@/lib/types";

// Mock Tauri APIs
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(() => Promise.resolve(null)),
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(() => Promise.resolve(() => {})),
  emit: vi.fn(() => Promise.resolve()),
}));

// Mock i18n
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, options?: unknown) => (typeof options === "string" ? options : key),
    i18n: { language: "en", changeLanguage: vi.fn() },
  }),
}));

// The store with its real actions, captured before any test replaces them.
const realStore = useLibraryStore.getState();

const makeTranscript = (id: string, overrides?: Partial<Transcript>): Transcript => ({
  id,
  title: `Transcript ${id}`,
  createdAt: 1700000000,
  updatedAt: 1700000000,
  isStarred: false,
  isDeleted: false,
  speakerCount: 1,
  wordCount: 100,
  metadata: {},
  ...overrides,
});

function renderWithRouter(ui: React.ReactElement) {
  return render(<MemoryRouter initialEntries={["/library"]}>{ui}</MemoryRouter>);
}

describe("LibraryList", () => {
  const mockLoadTranscripts = vi.fn();
  const mockSetSort = vi.fn();
  const mockStarTranscript = vi.fn().mockResolvedValue(undefined);
  const mockDeleteTranscript = vi.fn().mockResolvedValue(undefined);
  const mockRestoreTranscript = vi.fn().mockResolvedValue(undefined);

  beforeEach(() => {
    mockLoadTranscripts.mockReset();
    mockSetSort.mockReset();
    mockStarTranscript.mockClear();
    mockDeleteTranscript.mockClear();
    mockRestoreTranscript.mockClear();
  });

  function setStoreState(overrides: Partial<ReturnType<typeof useLibraryStore.getState>>) {
    useLibraryStore.setState({
      transcripts: [],
      total: 0,
      isLoading: false,
      error: null,
      sort: { field: "created_at", direction: "desc" },
      loadTranscripts: mockLoadTranscripts,
      setSort: mockSetSort,
      starTranscript: mockStarTranscript,
      deleteTranscript: mockDeleteTranscript,
      restoreTranscript: mockRestoreTranscript,
      ...overrides,
    });
  }

  it("shows empty state when no transcripts", () => {
    setStoreState({ transcripts: [] });
    renderWithRouter(<LibraryList />);

    expect(screen.getByText("library.empty")).toBeInTheDocument();
    expect(screen.getByText("library.empty_hint")).toBeInTheDocument();
  });

  it("shows loading state", () => {
    setStoreState({ isLoading: true });
    renderWithRouter(<LibraryList />);

    expect(screen.getByText("library.loading")).toBeInTheDocument();
  });

  it("shows error state", () => {
    setStoreState({ error: "Something went wrong" });
    renderWithRouter(<LibraryList />);

    expect(screen.getByText("Something went wrong")).toBeInTheDocument();
  });

  it("renders transcript rows", () => {
    setStoreState({
      transcripts: [makeTranscript("1"), makeTranscript("2"), makeTranscript("3")],
    });
    renderWithRouter(<LibraryList />);

    expect(screen.getByText("Transcript 1")).toBeInTheDocument();
    expect(screen.getByText("Transcript 2")).toBeInTheDocument();
    expect(screen.getByText("Transcript 3")).toBeInTheDocument();
  });

  it("renders sortable column headers", () => {
    setStoreState({
      transcripts: [makeTranscript("1")],
    });
    renderWithRouter(<LibraryList />);

    expect(screen.getByText("Date")).toBeInTheDocument();
    expect(screen.getByText("Title")).toBeInTheDocument();
    expect(screen.getByText("Duration")).toBeInTheDocument();
    expect(screen.getByText("Language")).toBeInTheDocument();
  });

  it("calls setSort when clicking a sort header", () => {
    setStoreState({
      transcripts: [makeTranscript("1")],
    });
    renderWithRouter(<LibraryList />);

    fireEvent.click(screen.getByText("Title"));

    expect(mockSetSort).toHaveBeenCalledWith({
      field: "title",
      direction: "desc",
    } as TranscriptSort);
  });

  it("renders mic icon for mic source type", () => {
    setStoreState({
      transcripts: [makeTranscript("1", { sourceType: "mic" })],
    });
    const { container } = renderWithRouter(<LibraryList />);

    // Mic icon from lucide has specific SVG structure
    const svgs = container.querySelectorAll("svg");
    expect(svgs.length).toBeGreaterThan(0);
  });

  it("shows star indicator for starred transcripts", () => {
    setStoreState({
      transcripts: [makeTranscript("1", { isStarred: true })],
    });
    const { container } = renderWithRouter(<LibraryList />);

    // Star icon has fill-current class
    const starIcon = container.querySelector(".fill-current");
    expect(starIcon).toBeInTheDocument();
  });

  it("calls loadTranscripts on mount", () => {
    setStoreState({ transcripts: [] });
    renderWithRouter(<LibraryList />);

    expect(mockLoadTranscripts).toHaveBeenCalled();
  });

  it("stars and trashes a transcript from its row actions", () => {
    setStoreState({ transcripts: [makeTranscript("1")] });
    renderWithRouter(<LibraryList />);

    fireEvent.click(screen.getByRole("button", { name: "Star Transcript 1" }));
    fireEvent.click(screen.getByRole("button", { name: "Move Transcript 1 to Trash" }));

    expect(mockStarTranscript).toHaveBeenCalledWith("1");
    expect(mockDeleteTranscript).toHaveBeenCalledWith("1");
  });

  it("restores or permanently deletes a trashed transcript", () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    setStoreState({
      transcripts: [makeTranscript("1", { isDeleted: true })],
    });
    renderWithRouter(<LibraryList />);

    fireEvent.click(screen.getByRole("button", { name: "Restore Transcript 1" }));
    fireEvent.click(screen.getByRole("button", { name: "Permanently delete Transcript 1" }));

    expect(mockRestoreTranscript).toHaveBeenCalledWith("1");
    expect(confirm).toHaveBeenCalledOnce();
    expect(mockDeleteTranscript).toHaveBeenCalledWith("1", true);
    confirm.mockRestore();
  });
});

describe("LibraryList load more", () => {
  const all = ["1", "2", "3"].map((id) => makeTranscript(id));
  let failNextPage: boolean;

  beforeEach(() => {
    failNextPage = false;
    useLibraryStore.setState({ ...realStore, pageSize: 2 }, true);
    vi.mocked(invoke).mockImplementation((_command, args) => {
      const { page, pageSize } = args as { page: number; pageSize: number };
      if (page > 0 && failNextPage) return Promise.reject("database is locked");
      return Promise.resolve({
        items: all.slice(page * pageSize, (page + 1) * pageSize),
        total: all.length,
      });
    });
  });

  it("offers Load more while rows are missing and appends the next page", async () => {
    renderWithRouter(<LibraryList />);
    await screen.findByText("Transcript 1");
    expect(screen.queryByText("Transcript 3")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "library.load_more" }));

    expect(await screen.findByText("Transcript 3")).toBeInTheDocument();
    expect(screen.getByText("Transcript 1")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "library.load_more" })).not.toBeInTheDocument();
  });

  it("says so when the next page cannot be loaded and lets the user retry", async () => {
    failNextPage = true;
    renderWithRouter(<LibraryList />);
    await screen.findByText("Transcript 1");

    fireEvent.click(screen.getByRole("button", { name: "library.load_more" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("library.load_more_failed");
    expect(screen.getByText("Transcript 1")).toBeInTheDocument();

    failNextPage = false;
    fireEvent.click(screen.getByRole("button", { name: "library.load_more" }));
    expect(await screen.findByText("Transcript 3")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});

function RouterProbe() {
  const location = useLocation();
  const navigate = useNavigate();
  return (
    <>
      <output data-testid="location">{location.pathname + location.search}</output>
      <button type="button" onClick={() => navigate(-1)}>
        history back
      </button>
    </>
  );
}

describe("LibraryList opening a transcript", () => {
  const loadTranscripts = vi.fn();

  function renderAt(url: string, transcripts: Transcript[]) {
    loadTranscripts.mockReset();
    useLibraryStore.setState({
      ...realStore,
      transcripts,
      total: transcripts.length,
      loadTranscripts,
    });
    return render(
      <MemoryRouter initialEntries={[url]}>
        <LibraryList />
        <RouterProbe />
      </MemoryRouter>
    );
  }

  const currentLocation = () => screen.getByTestId("location").textContent;

  it("opening a row keeps the current query string", () => {
    renderAt("/library?filter=starred", [makeTranscript("1", { isStarred: true })]);

    fireEvent.click(screen.getByText("Transcript 1"));

    expect(currentLocation()).toBe("/library/1?filter=starred");
    // Same view, so the list is not reloaded without the filter.
    expect(useLibraryStore.getState().filter.isStarred).toBe(true);
    expect(loadTranscripts).toHaveBeenCalledOnce();

    // One open adds one history entry.
    fireEvent.click(screen.getByRole("button", { name: "history back" }));
    expect(currentLocation()).toBe("/library?filter=starred");
  });

  it("the row title is a link that opens the transcript from the keyboard", async () => {
    const user = userEvent.setup();
    renderAt("/library", [makeTranscript("1"), makeTranscript("2", { isDeleted: true })]);
    const link = screen.getByRole("link", { name: "Transcript 1" });
    // A trashed transcript cannot be opened, so it offers no link.
    expect(screen.queryByRole("link", { name: "Transcript 2" })).not.toBeInTheDocument();

    for (let presses = 0; presses < 10 && document.activeElement !== link; presses += 1) {
      await user.tab();
    }
    expect(link).toHaveFocus();
    await user.keyboard("{Enter}");

    expect(currentLocation()).toBe("/library/1");
  });
});
