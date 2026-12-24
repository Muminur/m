import { describe, it, expect, vi, beforeEach } from "vitest";
import { useLibraryStore } from "@/stores/libraryStore";
import type { Transcript, PaginatedResponse, Folder, Tag } from "@/lib/types";

const mockInvoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => mockInvoke(...args),
}));

/** The commands invoked so far, in order. */
const commands = () => mockInvoke.mock.calls.map(([command]) => command);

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

describe("libraryStore", () => {
  beforeEach(() => {
    mockInvoke.mockReset();
    useLibraryStore.setState({
      transcripts: [],
      total: 0,
      page: 0,
      pageSize: 50,
      filter: { isDeleted: false },
      sort: { field: "created_at", direction: "desc" },
      searchQuery: "",
      searchResults: [],
      folders: [],
      tags: [],
      isLoading: false,
      isLoadingMore: false,
      loadMoreError: null,
      error: null,
    });
  });

  describe("load more and refresh", () => {
    interface ListArgs {
      page: number;
      pageSize: number;
    }
    let server: Transcript[];
    let hold: (args: ListArgs) => boolean;
    let held: Array<() => void>;

    const store = () => useLibraryStore.getState();
    const loadedIds = () => store().transcripts.map((t) => t.id);
    const rows = (...ids: string[]) => ids.map((id) => makeTranscript(id));
    const release = () => held.splice(0).forEach((resolve) => resolve());
    const listRequests = () =>
      mockInvoke.mock.calls
        .filter(([command]) => command === "list_transcripts")
        .map(([, args]) => args as ListArgs);

    beforeEach(() => {
      server = rows("1", "2", "3", "4", "5");
      hold = () => false;
      held = [];
      useLibraryStore.setState({ pageSize: 2 });
      // Stand-in for the backend's LIMIT/OFFSET listing over `server`. A request
      // matching `hold` stays pending until `release()`; its reply is fixed when
      // the request is made, like a query that has already run.
      mockInvoke.mockImplementation((command: string, args: ListArgs) => {
        if (command !== "list_transcripts") return Promise.resolve();
        const reply = {
          items: server.slice(args.page * args.pageSize, (args.page + 1) * args.pageSize),
          total: server.length,
        };
        if (!hold(args)) return Promise.resolve(reply);
        return new Promise((resolve) => held.push(() => resolve(reply)));
      });
    });

    it("load_more_appends_next_page", async () => {
      await store().loadTranscripts();
      await store().loadMore();

      expect(mockInvoke).toHaveBeenLastCalledWith("list_transcripts", {
        page: 1,
        pageSize: 2,
        filter: { isDeleted: false },
        sort: { field: "created_at", direction: "desc" },
      });
      expect(loadedIds()).toEqual(["1", "2", "3", "4"]);

      await store().loadMore();
      expect(loadedIds()).toEqual(["1", "2", "3", "4", "5"]);

      // Every row is loaded, so there is nothing left to ask for.
      await store().loadMore();
      expect(listRequests()).toHaveLength(3);
    });

    it("refresh_keeps_loaded_count", async () => {
      await store().loadTranscripts();
      await store().loadMore();
      server = [...rows("new"), ...server];
      hold = () => true;

      const refresh = store().refreshTranscripts();
      await vi.waitFor(() => expect(held).toHaveLength(1));
      expect(store().isLoading).toBe(false);
      release();
      await refresh;

      expect(listRequests().at(-1)).toMatchObject({ page: 0, pageSize: 4 });
      expect(loadedIds()).toEqual(["new", "1", "2", "3"]);
      expect(store().total).toBe(6);
    });

    it("load more adds a row only once when it moved to the next page", async () => {
      await store().loadTranscripts();
      // Same total, but every row moved down by one.
      server = rows("new", "1", "2", "3", "4");

      await store().loadMore();

      expect(loadedIds()).toEqual(["1", "2", "3"]);
    });

    it("load more re-reads the loaded rows when rows were removed", async () => {
      await store().loadTranscripts();
      // "3" moved into the first page, so the second page no longer holds it.
      server = rows("2", "3", "4", "5");

      await store().loadMore();

      expect(loadedIds()).toEqual(["2", "3", "4", "5"]);
      expect(store().total).toBe(4);
    });

    it("load more ignores a second call while one is running", async () => {
      await store().loadTranscripts();
      hold = (args) => args.page === 1;

      const first = store().loadMore();
      const second = store().loadMore();
      expect(store().isLoadingMore).toBe(true);
      await vi.waitFor(() => expect(held).toHaveLength(1));
      release();
      await Promise.all([first, second]);

      expect(listRequests()).toHaveLength(2);
      expect(loadedIds()).toEqual(["1", "2", "3", "4"]);
      expect(store().isLoadingMore).toBe(false);
    });

    it("load more drops its page when the list was reloaded meanwhile", async () => {
      await store().loadTranscripts();
      hold = (args) => args.page === 1;
      const stale = store().loadMore();
      await vi.waitFor(() => expect(held).toHaveLength(1));

      server = rows("5", "4", "3", "2", "1");
      store().setSort({ field: "created_at", direction: "asc" });
      await store().loadTranscripts();
      release();
      await stale;

      expect(loadedIds()).toEqual(["5", "4"]);
      expect(store().page).toBe(0);
      expect(store().isLoadingMore).toBe(false);

      hold = () => false;
      await store().loadMore();
      expect(loadedIds()).toEqual(["5", "4", "3", "2"]);
    });

    it("a slow older load does not overwrite a newer one", async () => {
      hold = () => true;
      const older = store().loadTranscripts();
      hold = () => false;
      server = rows("5", "4", "3", "2", "1");
      store().setSort({ field: "created_at", direction: "asc" });
      await store().loadTranscripts();

      release();
      await older;

      expect(loadedIds()).toEqual(["5", "4"]);
      expect(store().isLoading).toBe(false);
    });

    it("a refresh requested during load more keeps the appended page", async () => {
      await store().loadTranscripts();
      hold = (args) => args.page === 1;

      const more = store().loadMore();
      const refresh = store().refreshTranscripts();
      await vi.waitFor(() => expect(held).toHaveLength(1));
      release();
      await Promise.all([more, refresh]);

      expect(listRequests().at(-1)).toMatchObject({ page: 0, pageSize: 4 });
      expect(loadedIds()).toEqual(["1", "2", "3", "4"]);
    });

    it("trashing a transcript keeps the rows loaded so far", async () => {
      useLibraryStore.setState({ transcripts: rows("1", "2", "3", "4"), total: 5, page: 1 });
      server = rows("2", "3", "4", "5");

      await store().deleteTranscript("1");

      expect(loadedIds()).toEqual(["2", "3", "4", "5"]);
    });

    it("a failed refresh keeps the rows on screen", async () => {
      await store().loadTranscripts();
      mockInvoke.mockRejectedValue("database is locked");

      await store().refreshTranscripts();

      expect(loadedIds()).toEqual(["1", "2"]);
      expect(store().error).toBeNull();
    });

    it("a successful refresh clears the error of a failed load", async () => {
      mockInvoke.mockRejectedValueOnce("database is locked");
      await store().loadTranscripts();
      expect(store().error).toBe("database is locked");

      await store().refreshTranscripts();

      expect(store().error).toBeNull();
      expect(loadedIds()).toEqual(["1", "2"]);
    });

    it("a failed load more keeps the rows and reports why", async () => {
      await store().loadTranscripts();
      mockInvoke.mockRejectedValue("database is locked");

      await store().loadMore();

      expect(loadedIds()).toEqual(["1", "2"]);
      expect(store().error).toBeNull();
      expect(store().loadMoreError).toBe("database is locked");
      expect(store().isLoadingMore).toBe(false);
    });
  });

  describe("loadTranscripts", () => {
    it("fetches paginated transcripts and updates state", async () => {
      const response: PaginatedResponse<Transcript> = {
        items: [makeTranscript("1"), makeTranscript("2")],
        total: 2,
        page: 0,
        pageSize: 50,
      };
      mockInvoke.mockResolvedValue(response);

      await useLibraryStore.getState().loadTranscripts();

      expect(mockInvoke).toHaveBeenCalledWith("list_transcripts", {
        page: 0,
        pageSize: 50,
        filter: { isDeleted: false },
        sort: { field: "created_at", direction: "desc" },
      });
      expect(useLibraryStore.getState().transcripts).toHaveLength(2);
      expect(useLibraryStore.getState().total).toBe(2);
      expect(useLibraryStore.getState().isLoading).toBe(false);
    });

    it("sets error on failure", async () => {
      mockInvoke.mockRejectedValue("load failed");

      await useLibraryStore.getState().loadTranscripts();

      expect(useLibraryStore.getState().error).toBe("load failed");
      expect(useLibraryStore.getState().isLoading).toBe(false);
    });
  });

  describe("search", () => {
    it("sets searchQuery and fetches results", async () => {
      const results = [{ transcriptId: "1", title: "Test", excerpt: "hello", matchCount: 1 }];
      mockInvoke.mockResolvedValue(results);

      await useLibraryStore.getState().search("hello");

      expect(useLibraryStore.getState().searchQuery).toBe("hello");
      expect(useLibraryStore.getState().searchResults).toEqual(results);
      expect(mockInvoke).toHaveBeenCalledWith("search_transcripts", { query: "hello" });
    });

    it("clears results for empty query", async () => {
      useLibraryStore.setState({
        searchResults: [{ transcriptId: "1", title: "T", excerpt: "x", matchCount: 1 }],
      });

      await useLibraryStore.getState().search("  ");

      expect(useLibraryStore.getState().searchResults).toEqual([]);
      expect(mockInvoke).not.toHaveBeenCalled();
    });
  });

  describe("clearSearch", () => {
    it("resets searchQuery and searchResults", () => {
      useLibraryStore.setState({
        searchQuery: "test",
        searchResults: [{ transcriptId: "1", title: "T", excerpt: "x", matchCount: 1 }],
      });

      useLibraryStore.getState().clearSearch();

      expect(useLibraryStore.getState().searchQuery).toBe("");
      expect(useLibraryStore.getState().searchResults).toEqual([]);
    });
  });

  describe("setFilter", () => {
    it("merges partial filter and resets page to 0", () => {
      useLibraryStore.setState({ page: 3 });

      useLibraryStore.getState().setFilter({ sourceType: "mic" });

      const state = useLibraryStore.getState();
      expect(state.filter.sourceType).toBe("mic");
      expect(state.filter.isDeleted).toBe(false);
      expect(state.page).toBe(0);
    });
  });

  describe("setSort", () => {
    it("updates sort and resets page", () => {
      useLibraryStore.setState({ page: 5 });

      useLibraryStore.getState().setSort({ field: "title", direction: "asc" });

      expect(useLibraryStore.getState().sort).toEqual({ field: "title", direction: "asc" });
      expect(useLibraryStore.getState().page).toBe(0);
    });
  });

  describe("deleteTranscript", () => {
    it("calls trash_transcript for soft delete", async () => {
      mockInvoke.mockImplementation((cmd: string) => {
        if (cmd === "list_transcripts")
          return Promise.resolve({ items: [], total: 0, page: 0, pageSize: 50 });
        return Promise.resolve();
      });

      await useLibraryStore.getState().deleteTranscript("t1");

      expect(mockInvoke).toHaveBeenCalledWith("trash_transcript", { transcriptId: "t1" });
    });

    it("calls permanently_delete_transcript for permanent delete", async () => {
      mockInvoke.mockImplementation((cmd: string) => {
        if (cmd === "list_transcripts")
          return Promise.resolve({ items: [], total: 0, page: 0, pageSize: 50 });
        return Promise.resolve();
      });

      await useLibraryStore.getState().deleteTranscript("t1", true);

      expect(mockInvoke).toHaveBeenCalledWith("permanently_delete_transcript", {
        transcriptId: "t1",
      });
    });
  });

  describe("restoreTranscript", () => {
    it("calls restore_transcript and reloads", async () => {
      mockInvoke.mockImplementation((cmd: string) => {
        if (cmd === "list_transcripts")
          return Promise.resolve({
            items: [makeTranscript("t1")],
            total: 1,
            page: 0,
            pageSize: 50,
          });
        return Promise.resolve();
      });

      await useLibraryStore.getState().restoreTranscript("t1");

      expect(mockInvoke).toHaveBeenCalledWith("restore_transcript", { transcriptId: "t1" });
      expect(commands()).toEqual(["restore_transcript", "list_transcripts"]);
      expect(useLibraryStore.getState().transcripts.map((t) => t.id)).toEqual(["t1"]);
    });
  });

  describe("starTranscript", () => {
    it("toggles star and updates transcript in state", async () => {
      useLibraryStore.setState({
        transcripts: [makeTranscript("t1", { isStarred: false })],
      });
      mockInvoke.mockResolvedValue(true);

      await useLibraryStore.getState().starTranscript("t1");

      expect(mockInvoke).toHaveBeenCalledWith("toggle_star", { transcriptId: "t1" });
      expect(useLibraryStore.getState().transcripts[0].isStarred).toBe(true);
    });
  });

  describe("folder CRUD", () => {
    it("loadFolders fetches and sets folders", async () => {
      const folders: Folder[] = [
        { id: "f1", name: "Work", sortOrder: 0 },
        { id: "f2", name: "Personal", sortOrder: 1 },
      ];
      mockInvoke.mockResolvedValue(folders);

      await useLibraryStore.getState().loadFolders();

      expect(useLibraryStore.getState().folders).toEqual(folders);
    });

    it("createFolder invokes and reloads folders", async () => {
      const folders: Folder[] = [{ id: "f9", name: "New Folder", sortOrder: 0 }];
      mockInvoke.mockImplementation((cmd: string) =>
        Promise.resolve(cmd === "list_folders" ? folders : "f9")
      );

      await useLibraryStore.getState().createFolder("New Folder", undefined, "#ff0000");

      expect(mockInvoke).toHaveBeenCalledWith("create_folder", {
        name: "New Folder",
        parentId: null,
        color: "#ff0000",
      });
      expect(commands()).toEqual(["create_folder", "list_folders"]);
      expect(useLibraryStore.getState().folders).toEqual(folders);
    });

    it("deleteFolder invokes and reloads folders", async () => {
      useLibraryStore.setState({ folders: [{ id: "f1", name: "Work", sortOrder: 0 }] });
      mockInvoke.mockResolvedValue([]);

      await useLibraryStore.getState().deleteFolder("f1");

      expect(mockInvoke).toHaveBeenCalledWith("delete_folder", { id: "f1" });
      expect(commands()).toEqual(["delete_folder", "list_folders"]);
      expect(useLibraryStore.getState().folders).toEqual([]);
    });
  });

  describe("tag CRUD", () => {
    it("loadTags fetches and sets tags", async () => {
      const tags: Tag[] = [{ id: "tag1", name: "important" }];
      mockInvoke.mockResolvedValue(tags);

      await useLibraryStore.getState().loadTags();

      expect(useLibraryStore.getState().tags).toEqual(tags);
    });

    it("addTagToTranscript creates tag and links it", async () => {
      mockInvoke.mockImplementation((cmd: string) => {
        if (cmd === "create_tag") return Promise.resolve("tag-new");
        if (cmd === "list_tags") return Promise.resolve([]);
        return Promise.resolve();
      });

      await useLibraryStore.getState().addTagToTranscript("t1", "important");

      expect(mockInvoke).toHaveBeenCalledWith("create_tag", { name: "important" });
      expect(mockInvoke).toHaveBeenCalledWith("tag_transcript", {
        transcriptId: "t1",
        tagId: "tag-new",
      });
    });

    it("removeTagFromTranscript invokes untag and reloads tags", async () => {
      useLibraryStore.setState({ tags: [{ id: "tag1", name: "important" }] });
      mockInvoke.mockImplementation((cmd: string) => {
        if (cmd === "list_tags") return Promise.resolve([]);
        return Promise.resolve();
      });

      await useLibraryStore.getState().removeTagFromTranscript("t1", "tag1");

      expect(mockInvoke).toHaveBeenCalledWith("untag_transcript", {
        transcriptId: "t1",
        tagId: "tag1",
      });
      expect(commands()).toEqual(["untag_transcript", "list_tags"]);
      expect(useLibraryStore.getState().tags).toEqual([]);
    });
  });
});
