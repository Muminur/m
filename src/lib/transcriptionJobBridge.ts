import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { useTranscriptionJobStore, type JobIds } from "@/stores/transcriptionJobStore";

let consumers = 0;
let initialization: Promise<void> | null = null;
let unlisteners: UnlistenFn[] = [];

const jobs = () => useTranscriptionJobStore.getState();

async function setupListeners(): Promise<void> {
  const created: UnlistenFn[] = [];
  try {
    created.push(
      await listen<JobIds>("transcription:started", ({ payload }) => {
        jobs().onJobStarted(payload);
      })
    );
    created.push(
      await listen<{ jobId: string; progress: number }>("transcription:progress", ({ payload }) => {
        jobs().onJobProgress(payload.jobId, payload.progress);
      })
    );
    created.push(
      await listen<JobIds>("transcription:complete", ({ payload }) => {
        const { jobId, transcriptId } = payload;
        jobs().onJobEnd({ kind: "complete", jobId, transcriptId });
      })
    );
    // Error and cancelled events also name a transcript, but the backend may
    // have deleted it already, so it is deliberately not passed on.
    created.push(
      await listen<{ jobId: string; error: string }>("transcription:error", ({ payload }) => {
        jobs().onJobEnd({ kind: "error", jobId: payload.jobId, error: payload.error });
      })
    );
    created.push(
      await listen<{ jobId: string }>("transcription:cancelled", ({ payload }) => {
        jobs().onJobEnd({ kind: "cancelled", jobId: payload.jobId });
      })
    );
    created.push(
      await listen<{ percent: number }>("youtube:download-progress", ({ payload }) => {
        jobs().onImportProgress(payload.percent);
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
}

/**
 * Follow file transcriptions and YouTube imports for the whole app. Callers
 * share one set of native listeners, which keeps React Strict Mode remounts
 * safe; the last dispose removes them.
 */
export async function initTranscriptionJobBridge(): Promise<() => void> {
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
