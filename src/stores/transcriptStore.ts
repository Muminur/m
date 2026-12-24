import { create } from "zustand";
import { invoke } from "@tauri-apps/api/core";
import type { Transcript, Segment, Speaker } from "@/lib/types";
import { formatError } from "@/lib/formatError";

interface TranscriptDetail {
  transcript: Transcript;
  segments: Segment[];
  speakers: Speaker[];
}

interface TranscriptState {
  // Current transcript detail
  current: TranscriptDetail | null;
  currentId: string | null;

  /** True only while a transcript that is not on screen yet is being read. */
  isLoading: boolean;
  error: string | null;
  /** The transcript `currentId` does not exist, or is in the trash. */
  notFound: boolean;

  /**
   * Make `id` the current transcript and read it. If it is already loaded, this
   * refreshes it in place, without the loading flag. A response that a newer
   * load or `clearCurrent` has overtaken is ignored. A load that a newer load of
   * the same transcript overtook resolves only once that one has, so a caller
   * resumes with the data in place. Never rejects.
   */
  loadTranscript: (id: string) => Promise<void>;
  /** Refresh `id` if it is still the current transcript; otherwise do nothing. */
  refreshTranscript: (id: string) => Promise<void>;
  clearCurrent: () => void;
  /** Show a text the backend has already stored. */
  patchSegment: (segmentId: string, text: string) => void;
  updateSegment: (segmentId: string, text: string) => Promise<void>;
}

/** Identifies the newest load; an older one no longer counts. */
let latestRequest = 0;
/** The newest load itself. It never rejects. */
let latestLoad: Promise<void> = Promise.resolve();
/** Number of edits patched in, to notice one made while a response was under way. */
let patchCount = 0;

/** The backend has no error code of its own for a missing transcript. */
function isNotFound(id: string, message: string): boolean {
  return message === `Transcript '${id}' not found`;
}

export const useTranscriptStore = create<TranscriptState>((set, get) => ({
  current: null,
  currentId: null,
  isLoading: false,
  error: null,
  notFound: false,

  loadTranscript: (id: string) => {
    const request = ++latestRequest;
    const loaded = get().current;
    const isRefresh = loaded?.transcript.id === id;
    set({
      current: isRefresh ? loaded : null,
      currentId: id,
      isLoading: !isRefresh,
      error: null,
      notFound: false,
    });

    // For a load that was overtaken. Only a newer load of the same transcript is
    // worth waiting for: not `clearCurrent`, another transcript or this one.
    const waitForNewer = async () => {
      if (get().currentId === id && latestLoad !== load) await latestLoad;
    };

    const load: Promise<void> = (async () => {
      try {
        let detail: TranscriptDetail;
        let patchesBefore: number;
        do {
          patchesBefore = patchCount;
          detail = await invoke<TranscriptDetail>("get_transcript", { id });
          if (request !== latestRequest) return waitForNewer();
          // The response may predate an edit made meanwhile, so read again.
        } while (patchesBefore !== patchCount);
        set({ current: detail, isLoading: false });
      } catch (err) {
        if (request !== latestRequest) return waitForNewer();
        const message = formatError(err);
        const notFound = isNotFound(id, message);
        // What was on screen may no longer match the database: do not keep it.
        set({ current: null, isLoading: false, error: notFound ? null : message, notFound });
      }
    })();
    latestLoad = load;
    return load;
  },

  refreshTranscript: async (id: string) => {
    if (get().currentId === id) await get().loadTranscript(id);
  },

  clearCurrent: () => {
    latestRequest += 1;
    set({ current: null, currentId: null, isLoading: false, error: null, notFound: false });
  },

  patchSegment: (segmentId: string, text: string) => {
    patchCount += 1;
    set(({ current }) =>
      current
        ? {
            current: {
              ...current,
              segments: current.segments.map((s) => (s.id === segmentId ? { ...s, text } : s)),
            },
          }
        : {}
    );
  },

  updateSegment: async (segmentId: string, text: string) => {
    if (!get().current) return;

    try {
      await invoke("update_segment", { segmentId, text });
      get().patchSegment(segmentId, text);
    } catch (err) {
      set({ error: formatError(err) });
    }
  },
}));
