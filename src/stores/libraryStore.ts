import { create } from "zustand";
import { invoke } from "@tauri-apps/api/core";
import type {
  Transcript,
  PaginatedResponse,
  TranscriptFilter,
  TranscriptSort,
  SearchResult,
  Folder,
  Tag,
} from "@/lib/types";
import { formatError } from "@/lib/formatError";
import { useTranscriptStore } from "@/stores/transcriptStore";

interface LibraryState {
  transcripts: Transcript[];
  total: number;
  /** Index of the last page loaded: the list holds pages 0..page. */
  page: number;
  pageSize: number;
  filter: TranscriptFilter;
  sort: TranscriptSort;
  searchQuery: string;
  searchResults: SearchResult[];
  folders: Folder[];
  tags: Tag[];
  isLoading: boolean;
  isLoadingMore: boolean;
  loadMoreError: string | null;
  error: string | null;

  // Actions
  /** Load the first page of the current query, showing the loading state. */
  loadTranscripts: () => Promise<void>;
  /** Re-read everything loaded so far without showing the loading state. */
  refreshTranscripts: () => Promise<void>;
  /** Append the next page while fewer than `total` rows are loaded. */
  loadMore: () => Promise<void>;
  search: (query: string) => Promise<void>;
  clearSearch: () => void;
  setFilter: (filter: Partial<TranscriptFilter>) => void;
  setSort: (sort: TranscriptSort) => void;
  deleteTranscript: (id: string, permanent?: boolean) => Promise<void>;
  restoreTranscript: (id: string) => Promise<void>;
  starTranscript: (id: string) => Promise<void>;
  loadFolders: () => Promise<void>;
  createFolder: (name: string, parentId?: string, color?: string) => Promise<void>;
  renameFolder: (id: string, name: string) => Promise<void>;
  deleteFolder: (id: string) => Promise<void>;
  moveTranscriptToFolder: (transcriptId: string, folderId: string | null) => Promise<void>;
  loadTags: () => Promise<void>;
  addTagToTranscript: (transcriptId: string, tagName: string) => Promise<void>;
  removeTagFromTranscript: (transcriptId: string, tagId: string) => Promise<void>;
}

const DEFAULT_FILTER: TranscriptFilter = { isDeleted: false };
const DEFAULT_SORT: TranscriptSort = { field: "created_at", direction: "desc" };

// Bumped by every full reload so that results of earlier requests are dropped.
let listGeneration = 0;
// Refresh and "load more" requests run one at a time, and after a running full
// reload, so neither works from rows that another request is about to replace.
let listQueue: Promise<void> = Promise.resolve();
let pendingLoadMore: Promise<void> | null = null;

function enqueue(request: () => Promise<void>): Promise<void> {
  const run = listQueue.then(request);
  listQueue = run.catch(() => {});
  return run;
}

function isStale(generation: number, filter: TranscriptFilter, sort: TranscriptSort): boolean {
  const state = useLibraryStore.getState();
  return generation !== listGeneration || state.filter !== filter || state.sort !== sort;
}

function fetchPage(page: number, pageSize: number, filter: TranscriptFilter, sort: TranscriptSort) {
  return invoke<PaginatedResponse<Transcript>>("list_transcripts", {
    page,
    pageSize,
    filter,
    sort,
  });
}

/** Replace the rows loaded so far with a fresh read of them, in one request. */
async function readLoadedRows(generation: number): Promise<void> {
  if (generation !== listGeneration) return;
  const { page, pageSize, filter, sort } = useLibraryStore.getState();
  try {
    const result = await fetchPage(0, (page + 1) * pageSize, filter, sort);
    if (isStale(generation, filter, sort)) return;
    useLibraryStore.setState({ transcripts: result.items, total: result.total, error: null });
  } catch (err) {
    if (!isStale(generation, filter, sort)) throw err;
  }
}

/** Queue a re-read of the loaded rows. Rejects on failure; callers report it. */
function reloadLoadedRows(): Promise<void> {
  const generation = listGeneration;
  return enqueue(() => readLoadedRows(generation));
}

export const useLibraryStore = create<LibraryState>((set, get) => ({
  transcripts: [],
  total: 0,
  page: 0,
  pageSize: 50,
  filter: DEFAULT_FILTER,
  sort: DEFAULT_SORT,
  searchQuery: "",
  searchResults: [],
  folders: [],
  tags: [],
  isLoading: false,
  isLoadingMore: false,
  loadMoreError: null,
  error: null,

  loadTranscripts: () => {
    const generation = ++listGeneration;
    pendingLoadMore = null;
    const { pageSize, filter, sort } = get();
    set({ isLoading: true, isLoadingMore: false, loadMoreError: null, error: null, page: 0 });

    const load = async () => {
      try {
        const result = await fetchPage(0, pageSize, filter, sort);
        if (generation !== listGeneration) return;
        set({ transcripts: result.items, total: result.total, isLoading: false });
      } catch (err) {
        if (generation !== listGeneration) return;
        set({ error: formatError(err), isLoading: false });
      }
    };
    const run = load();
    listQueue = run;
    return run;
  },

  refreshTranscripts: () =>
    reloadLoadedRows().catch((err) => {
      console.warn("[library] could not refresh the list:", formatError(err));
    }),

  loadMore: () => {
    if (pendingLoadMore) return pendingLoadMore;
    if (get().isLoading || get().transcripts.length >= get().total) return Promise.resolve();

    const generation = listGeneration;
    set({ isLoadingMore: true, loadMoreError: null });
    const run = enqueue(async () => {
      if (generation !== listGeneration) return;
      const { transcripts, total, page, pageSize, filter, sort } = get();
      // A refresh that ran first may already have loaded everything.
      if (transcripts.length >= total) return;
      try {
        const result = await fetchPage(page + 1, pageSize, filter, sort);
        if (isStale(generation, filter, sort)) return;
        set((s) => {
          const loaded = new Set(s.transcripts.map((t) => t.id));
          return {
            transcripts: [...s.transcripts, ...result.items.filter((t) => !loaded.has(t.id))],
            total: result.total,
            page: page + 1,
          };
        });
        // Rows were added or removed since the list was read, so this page's
        // offset may have skipped one: read everything loaded again.
        if (result.total !== total) await readLoadedRows(generation);
      } catch (err) {
        if (!isStale(generation, filter, sort)) set({ loadMoreError: formatError(err) });
      }
    }).finally(() => {
      if (pendingLoadMore !== run) return;
      pendingLoadMore = null;
      set({ isLoadingMore: false });
    });
    pendingLoadMore = run;
    return run;
  },

  search: async (query: string) => {
    set({ searchQuery: query });
    if (!query.trim()) {
      set({ searchResults: [] });
      return;
    }
    try {
      const results = await invoke<SearchResult[]>("search_transcripts", { query });
      set({ searchResults: results });
    } catch (err) {
      set({ error: formatError(err) });
    }
  },

  clearSearch: () => set({ searchQuery: "", searchResults: [] }),

  setFilter: (partial) => set((s) => ({ filter: { ...s.filter, ...partial }, page: 0 })),

  setSort: (sort) => set({ sort, page: 0 }),

  deleteTranscript: async (id, permanent = false) => {
    try {
      if (permanent) {
        await invoke("permanently_delete_transcript", { transcriptId: id });
      } else {
        await invoke("trash_transcript", { transcriptId: id });
      }
      // A page showing it has to leave: reading it again is how it finds that out.
      void useTranscriptStore.getState().refreshTranscript(id);
      await reloadLoadedRows();
    } catch (err) {
      set({ error: formatError(err) });
    }
  },

  restoreTranscript: async (id) => {
    try {
      await invoke("restore_transcript", { transcriptId: id });
      await reloadLoadedRows();
    } catch (err) {
      set({ error: formatError(err) });
    }
  },

  starTranscript: async (id) => {
    try {
      const newVal = await invoke<boolean>("toggle_star", { transcriptId: id });
      set((s) => ({
        transcripts: s.transcripts.map((t) => (t.id === id ? { ...t, isStarred: newVal } : t)),
      }));
    } catch (err) {
      set({ error: formatError(err) });
    }
  },

  loadFolders: async () => {
    try {
      const folders = await invoke<Folder[]>("list_folders");
      set({ folders });
    } catch (err) {
      set({ error: formatError(err) });
    }
  },

  createFolder: async (name, parentId, color) => {
    try {
      await invoke("create_folder", { name, parentId: parentId ?? null, color: color ?? null });
      await get().loadFolders();
    } catch (err) {
      set({ error: formatError(err) });
    }
  },

  renameFolder: async (id, name) => {
    try {
      await invoke("rename_folder", { id, name });
      await get().loadFolders();
    } catch (err) {
      set({ error: formatError(err) });
    }
  },

  deleteFolder: async (id) => {
    try {
      await invoke("delete_folder", { id });
      await get().loadFolders();
    } catch (err) {
      set({ error: formatError(err) });
    }
  },

  moveTranscriptToFolder: async (transcriptId, folderId) => {
    try {
      await invoke("move_to_folder", { transcriptId, folderId });
      set((s) => ({
        transcripts: s.transcripts.map((t) =>
          t.id === transcriptId ? { ...t, folderId: folderId ?? undefined } : t
        ),
      }));
    } catch (err) {
      set({ error: formatError(err) });
    }
  },

  loadTags: async () => {
    try {
      const tags = await invoke<Tag[]>("list_tags");
      set({ tags });
    } catch (err) {
      set({ error: formatError(err) });
    }
  },

  addTagToTranscript: async (transcriptId, tagName) => {
    try {
      const tagId = await invoke<string>("create_tag", { name: tagName });
      await invoke("tag_transcript", { transcriptId, tagId });
      await get().loadTags();
    } catch (err) {
      set({ error: formatError(err) });
    }
  },

  removeTagFromTranscript: async (transcriptId, tagId) => {
    try {
      await invoke("untag_transcript", { transcriptId, tagId });
      await get().loadTags();
    } catch (err) {
      set({ error: formatError(err) });
    }
  },
}));
