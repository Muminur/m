import { create } from "zustand";
import { invoke } from "@tauri-apps/api/core";
import type { TranscriptionParams } from "@/components/transcription/transcriptionParams";
import { formatError } from "@/lib/formatError";
import { isTranscriptionBusyError } from "@/lib/transcriptionErrors";

/**
 * The file transcription and the YouTube import started on the Transcribe page.
 * They live here, not in the page, so that leaving it loses neither. Backend
 * events reach this store through transcriptionJobBridge.
 *
 * Jobs started elsewhere (recordings, watch folders) are never shown as the
 * file job: an event is only used when it names the job the page started. Every
 * job, whoever started it, is also listed in `jobsByTranscript`, so a
 * transcript's page can show and cancel it.
 */

export interface SelectedFile {
  path: string;
  name: string;
}

export interface JobIds {
  jobId: string;
  transcriptId: string;
}

export type FileJobStatus = "starting" | "running" | "complete" | "error" | "cancelled";

/** A transcript's waiting or running job. */
export interface TranscriptJob {
  /** Null while queued: the backend has not named the job yet. */
  jobId: string | null;
  status: "queued" | "running";
  /** 0..1 */
  progress: number;
}

export interface FileTranscriptionJob {
  audioPath: string;
  fileName: string;
  /** Unknown until the backend names the job. */
  jobId: string | null;
  transcriptId: string | null;
  status: FileJobStatus;
  /** 0..1 */
  progress: number;
  cancelRequested: boolean;
  error: string | null;
  /** The start was rejected because another transcription holds the slot. */
  rejectedBusy: boolean;
  /** Whether the Transcribe page was open when the job ended. */
  watched: boolean;
}

export interface YouTubeImportJob {
  url: string;
  status: "importing" | "done" | "error";
  /** 0..100 */
  percent: number;
  title: string | null;
  audioPath: string | null;
  error: string | null;
  /** Whether the Transcribe page was open when the import ended. */
  watched: boolean;
}

export type JobEnd =
  | { kind: "complete"; jobId: string; transcriptId: string }
  | { kind: "error"; jobId: string; error: string }
  | { kind: "cancelled"; jobId: string };

interface TranscriptionJobState {
  selectedFile: SelectedFile | null;
  fileJob: FileTranscriptionJob | null;
  youtubeImport: YouTubeImportJob | null;
  /** Number of mounted Transcribe pages. */
  viewers: number;
  /** Every waiting or running job, whoever started it, by transcript id. */
  jobsByTranscript: Record<string, TranscriptJob>;

  /** Record a job that waits for the slot, or one the backend accepted. */
  setTranscriptJob: (transcriptId: string, job: TranscriptJob) => void;
  /** Forget a transcript's job if it is still the one named (null: queued). */
  clearTranscriptJob: (transcriptId: string, jobId: string | null) => void;
  /** Mark the Transcribe page as open; call the result when it closes. */
  attachView: () => () => void;
  selectFile: (file: SelectedFile) => void;
  /** Transcribe the selected file. Resolves null if no job was started. */
  startFileJob: (modelId: string, params: TranscriptionParams) => Promise<JobIds | null>;
  /** Ask the backend to stop the file job; its end still arrives as an event. */
  cancelFileJob: () => Promise<void>;
  /** Forget a finished job. */
  dismissFileJob: () => void;
  /** Download a video's audio and select it. Resolves true on success. */
  importYouTube: (url: string) => Promise<boolean>;

  onJobStarted: (ids: JobIds) => void;
  onJobProgress: (jobId: string, progress: number) => void;
  onJobEnd: (end: JobEnd) => void;
  onImportProgress: (percent: number) => void;
}

interface YouTubeImportResult {
  audioPath: string;
  title: string;
}

const MAX_EARLY_ENDS = 32;

// A job can end before the start command has said which job is ours.
const earlyEnds = new Map<string, JobEnd>();

export function isFileJobActive(job: FileTranscriptionJob | null): boolean {
  return job?.status === "starting" || job?.status === "running";
}

export const useTranscriptionJobStore = create<TranscriptionJobState>((set, get) => {
  const patchJob = (patch: Partial<FileTranscriptionJob>) =>
    set((state) => (state.fileJob ? { fileJob: { ...state.fileJob, ...patch } } : state));
  const stillRunning = (jobId: string) =>
    isFileJobActive(get().fileJob) && get().fileJob?.jobId === jobId;
  const dropJobs = (matches: (transcriptId: string, job: TranscriptJob) => boolean) =>
    set((state) => {
      const entries = Object.entries(state.jobsByTranscript);
      const kept = entries.filter(([transcriptId, job]) => !matches(transcriptId, job));
      return kept.length === entries.length
        ? state
        : { jobsByTranscript: Object.fromEntries(kept) };
    });

  return {
    selectedFile: null,
    fileJob: null,
    youtubeImport: null,
    viewers: 0,
    jobsByTranscript: {},

    setTranscriptJob: (transcriptId, job) =>
      set((state) => ({
        jobsByTranscript: { ...state.jobsByTranscript, [transcriptId]: job },
      })),

    clearTranscriptJob: (transcriptId, jobId) =>
      dropJobs((id, job) => id === transcriptId && job.jobId === jobId),

    attachView: () => {
      set((state) => ({ viewers: state.viewers + 1 }));
      return () => set((state) => ({ viewers: Math.max(0, state.viewers - 1) }));
    },

    selectFile: (file) =>
      set((state) => ({
        selectedFile: file,
        // A new selection clears the outcome of the previous job.
        fileJob: isFileJobActive(state.fileJob) ? state.fileJob : null,
      })),

    startFileJob: async (modelId, params) => {
      const file = get().selectedFile;
      if (!file || isFileJobActive(get().fileJob)) return null;

      earlyEnds.clear();
      set({
        fileJob: {
          audioPath: file.path,
          fileName: file.name,
          jobId: null,
          transcriptId: null,
          status: "starting",
          progress: 0,
          cancelRequested: false,
          error: null,
          rejectedBusy: false,
          watched: false,
        },
      });

      try {
        const ids = await invoke<JobIds>("transcribe_file", {
          audioPath: file.path,
          modelId,
          params,
        });
        const job = get().fileJob;
        if (job?.status !== "starting") return ids;

        // The command's answer is authoritative. An id taken from an earlier
        // transcription:started event may have been another job's.
        const sameJob = job.jobId === ids.jobId;
        patchJob({
          jobId: ids.jobId,
          transcriptId: ids.transcriptId,
          status: "running",
          progress: sameJob ? job.progress : 0,
          cancelRequested: sameJob && job.cancelRequested,
        });
        const early = earlyEnds.get(ids.jobId);
        earlyEnds.clear();
        if (early) get().onJobEnd(early);
        return ids;
      } catch (error) {
        earlyEnds.clear();
        patchJob({
          jobId: null,
          transcriptId: null,
          status: "error",
          cancelRequested: false,
          error: formatError(error),
          rejectedBusy: isTranscriptionBusyError(error),
          watched: get().viewers > 0,
        });
        return null;
      }
    },

    cancelFileJob: async () => {
      const job = get().fileJob;
      if (!job?.jobId || !isFileJobActive(job) || job.cancelRequested) return;
      const { jobId } = job;
      patchJob({ cancelRequested: true, error: null });

      try {
        const asked = await invoke<boolean>("cancel_transcription", { jobId });
        // false: nothing to cancel, so the job's end event decides.
        if (asked === false && stillRunning(jobId)) patchJob({ cancelRequested: false });
      } catch (error) {
        if (stillRunning(jobId)) {
          patchJob({ cancelRequested: false, error: formatError(error) });
        }
      }
    },

    dismissFileJob: () =>
      set((state) => (isFileJobActive(state.fileJob) ? state : { fileJob: null })),

    importYouTube: async (url) => {
      if (get().youtubeImport?.status === "importing") return false;

      const importing: YouTubeImportJob = {
        url,
        status: "importing",
        percent: 0,
        title: null,
        audioPath: null,
        error: null,
        watched: false,
      };
      set({ youtubeImport: importing });

      try {
        const result = await invoke<YouTubeImportResult>("import_youtube", { url });
        const title = result.title || "youtube-audio";
        get().selectFile({ path: result.audioPath, name: `${title}.wav` });
        set((state) => ({
          youtubeImport: {
            ...importing,
            status: "done",
            percent: 100,
            title,
            audioPath: result.audioPath,
            watched: state.viewers > 0,
          },
        }));
        return true;
      } catch (error) {
        set((state) => ({
          youtubeImport: {
            ...importing,
            status: "error",
            error: formatError(error),
            watched: state.viewers > 0,
          },
        }));
        return false;
      }
    },

    onJobStarted: ({ jobId, transcriptId }) => {
      if (get().jobsByTranscript[transcriptId]?.jobId !== jobId) {
        get().setTranscriptJob(transcriptId, { jobId, status: "running", progress: 0 });
      }
      const job = get().fileJob;
      // Sent from the job's own thread, so it can beat the command's answer.
      if (job?.status === "starting" && !job.jobId) patchJob({ jobId, transcriptId });
    },

    onJobProgress: (jobId, progress) => {
      const listed = Object.entries(get().jobsByTranscript).find(([, job]) => job.jobId === jobId);
      if (listed) get().setTranscriptJob(listed[0], { ...listed[1], progress });

      const job = get().fileJob;
      if (isFileJobActive(job) && job?.jobId === jobId) patchJob({ progress });
    },

    onJobEnd: (end) => {
      dropJobs((_transcriptId, job) => job.jobId === end.jobId);
      const job = get().fileJob;
      if (job?.status === "starting") {
        earlyEnds.set(end.jobId, end);
        if (earlyEnds.size > MAX_EARLY_ENDS) {
          earlyEnds.delete(earlyEnds.keys().next().value as string);
        }
        return;
      }
      if (job?.status !== "running" || job.jobId !== end.jobId) return;

      const watched = get().viewers > 0;
      if (end.kind === "complete") {
        set((state) => ({
          fileJob: {
            ...job,
            status: "complete",
            transcriptId: end.transcriptId,
            progress: 1,
            error: null,
            watched,
          },
          // Keep a file picked while this one was running.
          selectedFile: state.selectedFile?.path === job.audioPath ? null : state.selectedFile,
        }));
      } else if (end.kind === "error") {
        patchJob({ status: "error", error: end.error, watched });
      } else {
        patchJob({ status: "cancelled", error: null, watched });
      }
    },

    onImportProgress: (percent) =>
      set((state) =>
        state.youtubeImport?.status === "importing"
          ? { youtubeImport: { ...state.youtubeImport, percent } }
          : state
      ),
  };
});
