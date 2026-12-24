import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { toast } from "sonner";
import { useRecordingStore } from "@/stores/recordingStore";
import i18n from "@/i18n";

export type NavigateFn = (path: string) => void;

type RecordingStatus = "idle" | "recording" | "paused" | "stopping";

interface StatusPayload {
  status: string;
  recordingId?: string | null;
  recording_id?: string | null;
}

/** A capture ended by itself, or its file could not be finalised. */
interface ErrorPayload {
  recordingId: string;
  /** Null when nothing could be saved. */
  transcriptId: string | null;
  reason: string;
}

interface LevelPayload {
  status: string;
  levelDb?: number;
  level_db?: number;
  durationMs?: number;
  duration_ms?: number;
}

let subscriberCount = 0;
let initialization: Promise<void> | null = null;
let removeListeners: UnlistenFn | null = null;
let navigateTo: NavigateFn | null = null;

function validStatus(value: string): value is RecordingStatus {
  return ["idle", "recording", "paused", "stopping"].includes(value);
}

function applyStatus(status: RecordingStatus, recordingId?: string | null) {
  useRecordingStore.setState({
    status,
    ...(recordingId !== undefined
      ? { recordingId }
      : status === "idle"
        ? { recordingId: null }
        : {}),
    // A capture can end without a Stop from this window, which would leave the
    // last elapsed time and level on screen.
    ...(status === "idle" ? { durationMs: 0, audioLevel: -60 } : {}),
  });
}

function reportError({ recordingId, transcriptId, reason }: ErrorPayload) {
  const open = navigateTo;
  toast.error(i18n.t(transcriptId ? "recording.error_saved" : "recording.error_not_saved"), {
    // A repeated report of one recording replaces the toast instead of adding one.
    id: `recording-error-${recordingId}`,
    description: reason,
    // Stays until dismissed: nobody may be watching when a capture ends.
    duration: Infinity,
    closeButton: true,
    action:
      transcriptId && open
        ? {
            label: i18n.t("transcription_jobs.open_transcript"),
            onClick: () => open(`/library/${transcriptId}`),
          }
        : undefined,
  });
}

async function setup(): Promise<void> {
  let eventGeneration = 0;
  const removeError = await listen<ErrorPayload>("recording:error", (event) => {
    reportError(event.payload);
  });
  try {
    const removeStatus = await listen<StatusPayload>("recording:status", (event) => {
      const { status } = event.payload;
      if (!validStatus(status)) return;
      eventGeneration += 1;
      applyStatus(status, event.payload.recordingId ?? event.payload.recording_id ?? null);
    });
    removeListeners = () => {
      removeStatus();
      removeError();
    };
  } catch (error) {
    removeError();
    throw error;
  }

  // Hydrate after the listener is active. If an event arrives while these
  // probes are in flight, do not overwrite that newer event with stale data.
  const generationBeforeProbe = eventGeneration;
  try {
    const [status, level] = await Promise.all([
      invoke<string>("get_recording_status"),
      invoke<LevelPayload>("get_recording_level"),
    ]);
    if (eventGeneration !== generationBeforeProbe) return;

    const hydratedStatus = validStatus(level.status)
      ? level.status
      : validStatus(status)
        ? status
        : "idle";
    applyStatus(hydratedStatus);
    useRecordingStore.setState({
      audioLevel: level.levelDb ?? level.level_db ?? -60,
      durationMs: level.durationMs ?? level.duration_ms ?? 0,
    });
  } catch (error) {
    console.warn("Failed to hydrate recording status:", error);
  }
}

/**
 * Keep the main-window store synchronized with backend recording state, and
 * report recordings that failed, with `navigate` letting a report link to what
 * was saved.
 */
export async function initRecordingBridge(navigate?: NavigateFn): Promise<UnlistenFn> {
  if (navigate) navigateTo = navigate;
  subscriberCount += 1;
  if (!initialization) {
    initialization = setup().catch((error) => {
      initialization = null;
      throw error;
    });
  }

  try {
    await initialization;
  } catch (error) {
    subscriberCount -= 1;
    throw error;
  }

  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    subscriberCount -= 1;
    if (subscriberCount === 0) {
      removeListeners?.();
      removeListeners = null;
      initialization = null;
      navigateTo = null;
    }
  };
}
