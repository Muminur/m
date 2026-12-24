import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { toast } from "sonner";
import {
  useTranscriptionJobStore,
  type FileTranscriptionJob,
  type JobIds,
  type YouTubeImportJob,
} from "@/stores/transcriptionJobStore";
import { useTranscriptStore } from "@/stores/transcriptStore";
import { osName, usePlatformStore } from "@/stores/platformStore";
import { transcriptionErrorToastId } from "./transcriptionErrors";
import i18n from "@/i18n";

export type NavigateFn = (path: string) => void;

const TOAST_MS = 10_000;

let consumers = 0;
let initialization: Promise<void> | null = null;
let unlisteners: UnlistenFn[] = [];
let navigateTo: NavigateFn | null = null;

const jobs = () => useTranscriptionJobStore.getState();

function openAction(label: string, path: string) {
  return navigateTo ? { label, onClick: () => navigateTo?.(path) } : undefined;
}

/**
 * Report a job that ended while the Transcribe page was closed. A job that
 * ends while it is open shows its result there.
 */
function announceFileJob(job: FileTranscriptionJob | null, before: FileTranscriptionJob | null) {
  if (!job || job.watched || job.status === before?.status) return;
  const file = job.fileName;

  if (job.status === "complete") {
    toast.success(i18n.t("transcription_jobs.completed", { file }), {
      duration: TOAST_MS,
      action: openAction(
        i18n.t("transcription_jobs.open_transcript"),
        `/library/${job.transcriptId}`
      ),
    });
  } else if (job.status === "error") {
    // The transcript page already reports a failure of the transcript it shows.
    const shown = useTranscriptStore.getState().current?.transcript.id;
    if (job.transcriptId && shown === job.transcriptId) return;
    const error = job.rejectedBusy ? i18n.t("transcription_jobs.busy") : job.error;
    // No action: the backend deletes the empty transcript of a failed job.
    toast.error(i18n.t("transcription_jobs.failed", { file, error }), {
      duration: TOAST_MS,
      // A job that never started has no id to share.
      id: job.jobId ? transcriptionErrorToastId(job.jobId) : undefined,
    });
  }
}

function announceImport(download: YouTubeImportJob | null, before: YouTubeImportJob | null) {
  if (!download || download.watched || download.status === before?.status) return;

  if (download.status === "done") {
    const { title } = download;
    const { transcription, os } = usePlatformStore.getState();
    // Without the engine there is nothing to do with the audio on that page.
    toast.success(
      transcription
        ? i18n.t("transcription_jobs.youtube_ready", { title })
        : i18n.t("platform.youtube_downloaded", { title, os: osName(os) }),
      {
        duration: TOAST_MS,
        action: transcription
          ? openAction(i18n.t("transcription_jobs.open_transcribe"), "/transcribe")
          : undefined,
      }
    );
  } else if (download.status === "error") {
    toast.error(i18n.t("transcription_jobs.youtube_failed", { error: download.error }), {
      duration: TOAST_MS,
    });
  }
}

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
  created.push(
    useTranscriptionJobStore.subscribe((state, previous) => {
      announceFileJob(state.fileJob, previous.fileJob);
      announceImport(state.youtubeImport, previous.youtubeImport);
    })
  );
  unlisteners = created;
}

function teardown() {
  unlisteners.forEach((unlisten) => unlisten());
  unlisteners = [];
  initialization = null;
  navigateTo = null;
}

/**
 * Follow transcriptions and YouTube imports for the whole app: every job is
 * listed by transcript in the store, and file jobs and imports that end while
 * the Transcribe page is closed are reported, with `navigate` letting those
 * reports link to the result. Callers share one set of native listeners, which
 * keeps React Strict Mode remounts safe; the last dispose removes them.
 */
export async function initTranscriptionJobBridge(navigate?: NavigateFn): Promise<() => void> {
  if (navigate) navigateTo = navigate;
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
