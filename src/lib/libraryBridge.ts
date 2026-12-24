import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { useLibraryStore } from "@/stores/libraryStore";

/** Events after which the library rows may be out of date. */
const REFRESH_EVENTS = [
  // A new file job has its transcript row from the start.
  "transcription:started",
  "transcription:complete",
  "transcription:error",
  "transcription:cancelled",
  // A failed capture still saves what was recorded.
  "recording:error",
] as const;

const REFRESH_DEBOUNCE_MS = 250;

let consumers = 0;
let initialization: Promise<void> | null = null;
let unlisteners: UnlistenFn[] = [];
let refreshTimer: ReturnType<typeof setTimeout> | null = null;

function scheduleRefresh() {
  if (refreshTimer) clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => {
    refreshTimer = null;
    void useLibraryStore.getState().refreshTranscripts();
  }, REFRESH_DEBOUNCE_MS);
}

async function setupListeners(): Promise<void> {
  const created: UnlistenFn[] = [];
  try {
    for (const event of REFRESH_EVENTS) {
      created.push(await listen(event, scheduleRefresh));
    }
    // "idle" is published once a stopped recording has been saved, whether it
    // was stopped in the app, from the tray or from the floating recorder.
    created.push(
      await listen<{ status: string }>("recording:status", (event) => {
        if (event.payload.status === "idle") scheduleRefresh();
      })
    );
  } catch (error) {
    created.forEach((unlisten) => unlisten());
    throw error;
  }
  unlisteners = created;
}

function teardown() {
  unlisteners.forEach((unlisten) => unlisten());
  unlisteners = [];
  initialization = null;
  if (refreshTimer) clearTimeout(refreshTimer);
  refreshTimer = null;
}

/**
 * Keep the library list current as transcriptions finish and recordings are
 * saved. Callers share one set of native listeners, which keeps React Strict
 * Mode remounts safe; the last dispose removes them.
 */
export async function initLibraryBridge(): Promise<() => void> {
  consumers += 1;
  if (!initialization) {
    initialization = setupListeners().catch((error) => {
      initialization = null;
      throw error;
    });
  }

  try {
    await initialization;
  } catch (error) {
    consumers -= 1;
    throw error;
  }

  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    consumers -= 1;
    if (consumers === 0) teardown();
  };
}
