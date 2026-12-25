import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, cleanup, render, screen, fireEvent, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, useLocation, useNavigate } from "react-router-dom";
import { invoke } from "@tauri-apps/api/core";
import { LibraryList } from "@/components/library/LibraryList";
import { ConfirmDialogHost } from "@/components/common/ConfirmDialog";
import { useLibraryStore } from "@/stores/libraryStore";
import type { Transcript, TranscriptSort } from "@/lib/types";
import i18n from "@/i18n";

// Mock Tauri APIs
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(() => Promise.resolve(null)),
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(() => Promise.resolve(() => {})),
  emit: vi.fn(() => Promise.resolve()),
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

    expect(screen.getByText("No transcripts yet")).toBeInTheDocument();
    expect(screen.getByText("Drop an audio file or start recording")).toBeInTheDocument();
  });

  it("shows loading state", () => {
    setStoreState({ isLoading: true });
    renderWithRouter(<LibraryList />);

    expect(screen.getByText("Loading transcripts...")).toBeInTheDocument();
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
    renderWithRouter(<LibraryList />);

    const row = screen.getByText("Transcript 1").closest("li")!;
    expect(row.querySelector("svg.lucide-mic")).toBeInTheDocument();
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

  it("restores a trashed transcript", () => {
    setStoreState({
      transcripts: [makeTranscript("1", { isDeleted: true })],
    });
    renderWithRouter(<LibraryList />);

    fireEvent.click(screen.getByRole("button", { name: "Restore Transcript 1" }));

    expect(mockRestoreTranscript).toHaveBeenCalledWith("1");
  });
});

describe("LibraryList permanent delete", () => {
  const deleteTranscript = vi.fn(() => Promise.resolve());

  const remove = (name = "Permanently delete Transcript 1") => screen.getByRole("button", { name });
  const question = () => screen.getByRole("alertdialog");
  const click = (element: Element) => act(async () => void fireEvent.click(element));
  const answer = (name: string) => click(within(question()).getByRole("button", { name }));
  const asked = (title: string) => `Permanently delete “${title}”? This cannot be undone.`;

  /** Ask to delete the one row there is, after giving it this title. */
  async function askAbout(title: string) {
    await act(async () =>
      useLibraryStore.setState({
        transcripts: [makeTranscript("1", { title, isDeleted: true })],
      })
    );
    await click(screen.getByTitle("Delete permanently"));
  }

  beforeEach(() => {
    deleteTranscript.mockClear();
    useLibraryStore.setState({
      ...realStore,
      transcripts: [makeTranscript("1", { isDeleted: true })],
      total: 1,
      loadTranscripts: vi.fn(),
      deleteTranscript,
    });
    renderWithRouter(
      <>
        <LibraryList />
        <ConfirmDialogHost />
      </>
    );
  });

  afterEach(async () => {
    await act(async () => void (await i18n.changeLanguage("en")));
  });

  it("deletes nothing while the question is unanswered", async () => {
    await click(remove());

    expect(question()).toBeInTheDocument();
    expect(deleteTranscript).not.toHaveBeenCalled();
  });

  it("asks through i18n, with a title and named buttons", async () => {
    await click(remove());

    expect(question()).toHaveAccessibleName("Delete permanently");
    expect(question()).toHaveAccessibleDescription(asked("Transcript 1"));
    expect(within(question()).getByRole("button", { name: "Delete" })).toBeInTheDocument();
    expect(within(question()).getByRole("button", { name: "Cancel" })).toBeInTheDocument();
  });

  it.each([
    ["de", "Löschen", "Abbrechen"],
    ["nl", "Verwijderen", "Annuleren"],
  ])("names the buttons in the app's language: %s", async (language, confirm, cancel) => {
    await act(() => i18n.changeLanguage(language));

    await click(remove(i18n.t("library.delete_permanently_named", { title: "Transcript 1" })));

    const names = within(question()).getAllByRole("button");
    expect(names.map((button) => button.textContent)).toEqual([cancel, confirm]);
  });

  it("names the transcript of the row that was used", async () => {
    const rows = ["1", "2"].map((id) => makeTranscript(id, { isDeleted: true }));
    await act(async () => useLibraryStore.setState({ transcripts: rows, total: 2 }));

    await click(remove("Permanently delete Transcript 2"));

    expect(question()).toHaveAccessibleDescription(asked("Transcript 2"));
    await answer("Delete");
    expect(deleteTranscript).toHaveBeenCalledExactlyOnceWith("2", true);
  });

  it.each([
    ["de", "„Transcript 1“ endgültig löschen? Dies kann nicht rückgängig gemacht werden."],
    ["nl", "“Transcript 1” definitief verwijderen? Dit kan niet ongedaan worden gemaakt."],
  ])("names it in the app's language: %s", async (language, message) => {
    await act(() => i18n.changeLanguage(language));

    await click(remove(i18n.t("library.delete_permanently_named", { title: "Transcript 1" })));

    expect(question()).toHaveAccessibleDescription(message);
  });

  // The list shows no name for such a row, so neither does the question.
  it.each(["", "   "])("asks about “this transcript” when its title is %j", async (title) => {
    await askAbout(title);

    expect(question()).toHaveAccessibleDescription(
      "Permanently delete this transcript? This cannot be undone."
    );
  });

  it("shows the title as text, whatever is in it", async () => {
    const title = '<img src="x"> & "quoted" {{title}} $t(common.delete) $& {{- title}}';

    await askAbout(title);

    expect(question()).toHaveAccessibleDescription(asked(title));
    expect(question().querySelector("img")).toBeNull();
  });

  it.each<[string, string, string]>([
    ["150 characters: whole", "a".repeat(150), "a".repeat(150)],
    [
      "300 characters: both ends",
      "a".repeat(200) + "z".repeat(100),
      `${"a".repeat(100)}…${"z".repeat(49)}`,
    ],
    // Two code units each, and none of them is cut in half.
    ["300 emoji: both ends", "😀".repeat(300), `${"😀".repeat(100)}…${"😀".repeat(49)}`],
  ])("shows a title of %s", async (_length, title, shown) => {
    await askAbout(title);

    expect(question()).toHaveAccessibleDescription(asked(shown));
  });

  it("deletes once, and only after a yes", async () => {
    await click(remove());
    expect(deleteTranscript).not.toHaveBeenCalled();

    await answer("Delete");

    expect(deleteTranscript).toHaveBeenCalledExactlyOnceWith("1", true);
  });

  it("deletes nothing after a no", async () => {
    await click(remove());

    await answer("Cancel");

    expect(deleteTranscript).not.toHaveBeenCalled();
  });

  // Held on a button of the question, Enter repeats onto whatever has the focus
  // next: the row's bin, which would ask about the same transcript again.
  it.each([
    ["Cancel", 0],
    ["Delete", 1],
  ])("does nothing more for an Enter held on %s", async (name, deletes) => {
    const user = userEvent.setup();
    await user.click(remove());
    if (name === "Delete") await user.tab();
    expect(within(question()).getByRole("button", { name })).toHaveFocus();

    await user.keyboard("{Enter>}");
    expect(remove()).toHaveFocus();
    // A browser presses the button at each repeat that is not called off.
    for (let repeats = 0; repeats < 3; repeats += 1) {
      if (fireEvent.keyDown(remove(), { key: "Enter", repeat: true })) await click(remove());
    }

    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(deleteTranscript).toHaveBeenCalledTimes(deletes);

    await user.keyboard("{/Enter}{Enter}");
    expect(question()).toBeInTheDocument();
    expect(deleteTranscript).toHaveBeenCalledTimes(deletes);
  });

  it("deletes nothing where nothing can ask", async () => {
    cleanup();
    renderWithRouter(<LibraryList />);

    await click(remove());

    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(deleteTranscript).not.toHaveBeenCalled();
  });

  it("asks once for a double click, and again after the answer", async () => {
    fireEvent.click(remove());
    fireEvent.click(remove());
    await act(async () => {});
    expect(screen.getAllByRole("alertdialog")).toHaveLength(1);

    await answer("Cancel");
    await click(remove());

    expect(question()).toBeInTheDocument();
    expect(deleteTranscript).not.toHaveBeenCalled();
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

    fireEvent.click(screen.getByRole("button", { name: "Load more" }));

    expect(await screen.findByText("Transcript 3")).toBeInTheDocument();
    expect(screen.getByText("Transcript 1")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Load more" })).not.toBeInTheDocument();
  });

  it("says so when the next page cannot be loaded and lets the user retry", async () => {
    failNextPage = true;
    renderWithRouter(<LibraryList />);
    await screen.findByText("Transcript 1");

    fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not load more transcripts: database is locked"
    );
    expect(screen.getByText("Transcript 1")).toBeInTheDocument();

    failNextPage = false;
    fireEvent.click(screen.getByRole("button", { name: "Load more" }));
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
