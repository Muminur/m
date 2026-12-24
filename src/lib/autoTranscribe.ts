import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { toast } from "sonner";
import type { WhisperModel } from "./types";
import { formatError } from "./formatError";
import { isTranscriptionBusyError, transcriptionErrorToastId } from "./transcriptionErrors";
import { useTranscriptStore } from "@/stores/transcriptStore";
import { useTranscribingStore } from "@/stores/transcribingStore";
import { osName, usePlatformStore } from "@/stores/platformStore";
import { isFileJobActive, useTranscriptionJobStore } from "@/stores/transcriptionJobStore";
import i18n from "@/i18n";

/*
 * Transcription of a transcript that already exists (a recording that was just
 * stopped, or a retry of one), with no page waiting for it.
 *
 * The backend runs one job at a time, so a request that finds the slot taken
 * waits here: first in, first out, and ahead of watch-folder files. It is tried
 * again as soon as any job ends and, in case that event is missed, after a
 * backoff that settles into a slow poll. `jobsByTranscript` in the job store
 * says whether a transcript is queued or running.
 */

interface TranscribeFileResult {
  jobId: string;
  transcriptId: string;
}

interface TranscriptionCompleteEvent {
  jobId: string;
  transcriptId: string;
}

interface TranscriptionErrorEvent {
  jobId: string;
  transcriptId?: string;
  error: unknown;
}

interface TranscriptionCancelledEvent {
  jobId: string;
  transcriptId?: string;
}

type TerminalEvent =
  | { kind: "complete"; payload: TranscriptionCompleteEvent }
  | { kind: "error"; payload: TranscriptionErrorEvent }
  | { kind: "cancelled"; payload: TranscriptionCancelledEvent };

/** What became of a request, as far as is known at first. */
export type BackgroundTranscriptionStart =
  | { status: "started"; jobId: string }
  /** Waiting for the transcription slot; it starts by itself. */
  | { status: "queued" }
  /** Not started and not retried; the user has been told and offered a retry. */
  | { status: "failed"; error: string }
  | { status: "cancelled" }
  /** Not tried: this build has no speech engine. The user has been told. */
  | { status: "unavailable" };

interface Request {
  audioPath: string;
  transcriptId: string;
  /** Resolves once the event listeners are in place, to this request's hold on them. */
  listening: Promise<() => void>;
  release?: () => void;
  outcome: Promise<BackgroundTranscriptionStart>;
  settle: (outcome: BackgroundTranscriptionStart) => void;
  cancelled: boolean;
  /** Whether the user has been told that it is queued. */
  announced: boolean;
}

/** What a try at starting a request led to. */
type Attempt =
  /** The slot is taken; the request still waits. */
  | "busy"
  /** Its job is running. */
  | "running"
  /** It left the line, so the next one can be tried at once. */
  | "gone";

interface Job {
  request: Request;
  jobId: string;
  /** The transcript the backend says the job writes to. */
  boundTranscriptId: string;
  stallTimer: ReturnType<typeof setTimeout> | null;
  stallReported: boolean;
}

/** How long a running job may report no progress before the user is told. */
const STALL_MINUTES = 10;
const MAX_EARLY_TERMINALS = 32;
/** Waits before trying a busy start again; after these, every BUSY_POLL_MS. */
const BUSY_RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 16_000];
const BUSY_POLL_MS = 30_000;
const NO_MODEL_MESSAGE = "No transcription model downloaded. Open Models to download one.";
const CANCELLED_MESSAGE = "Transcription was cancelled.";

/** Requests the backend has not accepted yet; the first is the next to start. */
const waiting: Request[] = [];
const running = new Map<string, Job>();
/** Ends that arrived while a start was unanswered, by job id. */
const earlyTerminals = new Map<string, TerminalEvent>();
let starting = false;
/** The request whose start command is unanswered. */
let inFlight: Request | null = null;
/** Set when any job ends while a start is being tried. */
let jobEndedMeanwhile = false;
let busyAttempts = 0;
let retryTimer: ReturnType<typeof setTimeout> | null = null;

/** The wait after the `attempt`-th busy start in a row, counting from 0. */
export function busyRetryDelayMs(attempt: number): number {
  return BUSY_RETRY_DELAYS_MS[attempt] ?? BUSY_POLL_MS;
}

/** Whether a recording or a retry is still waiting for the slot. */
export function hasWaitingTranscriptions(): boolean {
  return waiting.length > 0;
}

/**
 * Transcribe an existing transcript's audio in the background, waiting for the
 * transcription slot if another job holds it. Resolves once it is known whether
 * the job started, is queued or cannot start; never rejects. On a build without
 * a speech engine nothing is tried.
 */
export function startTranscriptionInBackground(
  audioPath: string,
  existingTranscriptId: string
): Promise<BackgroundTranscriptionStart> {
  if (!usePlatformStore.getState().transcription) return Promise.resolve(announceNoEngine());
  const queued = waiting.find(
    (request) => request.transcriptId === existingTranscriptId && !request.cancelled
  );
  if (queued) return queued.outcome;
  const listed = useTranscriptionJobStore.getState().jobsByTranscript[existingTranscriptId];
  if (listed?.status === "running" && listed.jobId) {
    return Promise.resolve({ status: "started", jobId: listed.jobId });
  }

  const request = createRequest(audioPath, existingTranscriptId);
  waiting.push(request);
  // It cannot start before the requests ahead of it.
  if (waiting.length > 1) markQueued(request);
  void startNext();
  return request.outcome;
}

/**
 * Stop a transcript's transcription, whether it is waiting here or running
 * (file and watch-folder jobs included). Resolves false if there was nothing to
 * stop.
 */
export async function cancelBackgroundTranscription(transcriptId: string): Promise<boolean> {
  const requests = waiting.filter((request) => request.transcriptId === transcriptId);
  for (const request of requests) {
    request.cancelled = true;
    // One whose start command is unanswered is dealt with by the answer.
    if (request !== inFlight) dropCancelled(request);
  }
  if (requests.length > 0) {
    if (waiting.length === 0) stopRetrying();
    return true;
  }

  const job = useTranscriptionJobStore.getState().jobsByTranscript[transcriptId];
  if (job?.status !== "running" || !job.jobId) return false;
  return invoke<boolean>("cancel_transcription", { jobId: job.jobId });
}

// ─── The line of requests ────────────────────────────────────────────────────

/** Try to start the first request, unless a try or a wait is under way. */
async function startNext(): Promise<void> {
  const request = waiting[0];
  if (!request || starting || retryTimer) return;

  starting = true;
  jobEndedMeanwhile = false;
  let result: Attempt = "gone";
  try {
    result = await attempt(request);
  } finally {
    starting = false;
    earlyTerminals.clear();
  }

  if (waiting.length === 0) return;
  // A busy rejection can be older than the end of the job that caused it.
  if (result === "gone" || (result === "busy" && jobEndedMeanwhile)) {
    void startNext();
    return;
  }
  // Behind a running job of ours, the next one waits for its announced end.
  const wait = result === "busy" ? busyRetryDelayMs(busyAttempts++) : BUSY_POLL_MS;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    void startNext();
  }, wait);
}

/** One try at starting `request`, the first in line. */
async function attempt(request: Request): Promise<Attempt> {
  try {
    request.release = await request.listening;
    // A recording can stop before it is known what this build can do.
    await usePlatformStore.getState().load();
    if (!usePlatformStore.getState().transcription) {
      dequeue(request);
      request.settle(announceNoEngine());
      return "gone";
    }
    const model = await pickDefaultModel();
    // A cancel meanwhile has already taken it out of the line.
    if (request.cancelled) return "gone";
    if (!model) {
      console.warn("[autoTranscribe] no downloaded model found");
      giveUp(request, NO_MODEL_MESSAGE, NO_MODEL_MESSAGE, 8000);
      return "gone";
    }

    // Shown as transcribing from the start, unless another job is known to run.
    if (!slotLooksTaken()) {
      useTranscribingStore.getState().start(request.transcriptId, model.displayName);
    }
    inFlight = request;
    const result = await invoke<TranscribeFileResult>("transcribe_file", {
      audioPath: request.audioPath,
      modelId: model.id,
      params: null,
      existingTranscriptId: request.transcriptId,
    });
    inFlight = null;
    busyAttempts = 0;
    return follow(request, result, model) ? "gone" : "running";
  } catch (error) {
    inFlight = null;
    if (request.cancelled) {
      dropCancelled(request);
      return "gone";
    }
    if (isTranscriptionBusyError(error)) {
      markQueued(request);
      return "busy";
    }
    console.error("[autoTranscribe] could not start:", error);
    const message = formatError(error);
    giveUp(request, message, `Transcription failed: ${message}`, 10000);
    return "gone";
  }
}

function createRequest(audioPath: string, transcriptId: string): Request {
  let settle!: Request["settle"];
  const outcome = new Promise<BackgroundTranscriptionStart>((resolve) => {
    settle = resolve;
  });
  const listening = holdListeners();
  // A failure is dealt with by the attempt that awaits it.
  listening.catch(() => undefined);
  return {
    audioPath,
    transcriptId,
    listening,
    outcome,
    settle,
    cancelled: false,
    announced: false,
  };
}

/** Show a request as waiting for the slot, not as transcribing. */
function markQueued(request: Request) {
  useTranscribingStore.getState().finish(request.transcriptId);
  useTranscriptionJobStore
    .getState()
    .setTranscriptJob(request.transcriptId, { jobId: null, status: "queued", progress: 0 });
  if (!request.announced) {
    request.announced = true;
    toast.info(i18n.t("transcription_jobs.queued"), { duration: 8000 });
  }
  request.settle({ status: "queued" });
}

/** Take a request out of the line without its job having started. */
function dequeue(request: Request) {
  const index = waiting.indexOf(request);
  if (index !== -1) waiting.splice(index, 1);
  // A newer request for the same transcript keeps showing as queued.
  if (!waiting.some((other) => other.transcriptId === request.transcriptId)) {
    useTranscribingStore.getState().finish(request.transcriptId);
    useTranscriptionJobStore.getState().clearTranscriptJob(request.transcriptId, null);
  }
  if (request.release) request.release();
  else void request.listening.then((release) => release()).catch(() => undefined);
}

/** A request that cannot start: tell the user and offer to try again. */
function giveUp(request: Request, error: string, message: string, duration: number) {
  dequeue(request);
  toast.error(message, {
    duration,
    action: {
      label: i18n.t("transcription_jobs.retry"),
      onClick: () => void startTranscriptionInBackground(request.audioPath, request.transcriptId),
    },
  });
  request.settle({ status: "failed", error });
}

/**
 * Say that a recording is kept but cannot be transcribed here. Not an error,
 * and one toast however many recordings there are.
 */
function announceNoEngine(): BackgroundTranscriptionStart {
  const os = osName(usePlatformStore.getState().os);
  toast.info(i18n.t("platform.audio_saved", { os }), { id: "no-speech-engine", duration: 8000 });
  return { status: "unavailable" };
}

function dropCancelled(request: Request) {
  if (!waiting.includes(request)) return;
  dequeue(request);
  toast.info(CANCELLED_MESSAGE, { duration: 6000 });
  request.settle({ status: "cancelled" });
}

function stopRetrying() {
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = null;
  busyAttempts = 0;
}

/** Whether a job is known to be running. The start command has the last word. */
function slotLooksTaken(): boolean {
  const { fileJob, jobsByTranscript } = useTranscriptionJobStore.getState();
  return (
    running.size > 0 ||
    isFileJobActive(fileJob) ||
    Object.values(jobsByTranscript).some((job) => job.status === "running")
  );
}

/**
 * Pick the best default model: the one marked default, else the first
 * downloaded model. Returns null if none are available.
 */
async function pickDefaultModel(): Promise<WhisperModel | null> {
  const models = await invoke<WhisperModel[]>("list_models");
  const downloaded = models.filter((m) => m.isDownloaded);
  if (downloaded.length === 0) return null;
  return downloaded.find((m) => m.isDefault) ?? downloaded[0];
}

// ─── Running jobs ────────────────────────────────────────────────────────────

/**
 * The backend accepted `request`, the first in line: follow its job. Returns
 * true if the job has already ended.
 */
function follow(request: Request, result: TranscribeFileResult, model: WhisperModel): boolean {
  waiting.shift();
  const job: Job = {
    request,
    jobId: result.jobId,
    boundTranscriptId: result.transcriptId,
    stallTimer: null,
    stallReported: false,
  };
  running.set(job.jobId, job);
  useTranscribingStore.getState().start(request.transcriptId, model.displayName);
  const jobs = useTranscriptionJobStore.getState();
  // The started event may already have listed it, with some progress.
  if (jobs.jobsByTranscript[request.transcriptId]?.jobId !== job.jobId) {
    jobs.setTranscriptJob(request.transcriptId, {
      jobId: job.jobId,
      status: "running",
      progress: 0,
    });
  }
  toast.info(`Transcribing with ${model.displayName}…`, { duration: 3000 });
  request.settle({ status: "started", jobId: job.jobId });

  // A very short clip can end before the start command is answered.
  const early = earlyTerminals.get(job.jobId);
  if (early && matches(job, early)) {
    conclude(job, early);
    return true;
  }
  if (request.cancelled) {
    invoke("cancel_transcription", { jobId: job.jobId }).catch((error) =>
      console.error("[autoTranscribe] cancel failed:", formatError(error))
    );
  }
  restartStallTimer(job);
  return false;
}

function matches(job: Job, terminal: TerminalEvent): boolean {
  const { jobId, transcriptId } = terminal.payload;
  if (jobId !== job.jobId) return false;
  if (terminal.kind === "complete") return transcriptId === job.boundTranscriptId;
  return transcriptId === undefined || transcriptId === job.boundTranscriptId;
}

/** One of these jobs ended: forget it and report the outcome. */
function conclude(job: Job, terminal: TerminalEvent) {
  running.delete(job.jobId);
  stopStallTimer(job);
  const { transcriptId } = job.request;
  const transcribing = useTranscribingStore.getState();
  transcribing.finish(transcriptId);
  if (job.boundTranscriptId !== transcriptId) transcribing.finish(job.boundTranscriptId);
  useTranscriptionJobStore.getState().clearTranscriptJob(transcriptId, job.jobId);
  job.request.release?.();

  if (terminal.kind === "complete") {
    refreshIfOpen(terminal.payload.transcriptId);
  } else if (terminal.kind === "error") {
    const message = formatError(terminal.payload.error);
    console.error("[autoTranscribe] transcription failed:", message);
    toast.error(`Transcription failed: ${message}`, {
      duration: 10000,
      id: transcriptionErrorToastId(job.jobId),
    });
  } else {
    toast.info(CANCELLED_MESSAGE, { duration: 6000 });
  }
}

/**
 * Show a finished job's text, but only if its transcript is the one on screen:
 * loading it otherwise would replace whatever the user has open.
 */
function refreshIfOpen(transcriptId: string) {
  const { currentId, loadTranscript } = useTranscriptStore.getState();
  if (currentId !== transcriptId) return;
  loadTranscript(transcriptId).catch((error) =>
    console.error("[autoTranscribe] reload failed:", formatError(error))
  );
}

function stopStallTimer(job: Job) {
  if (job.stallTimer) clearTimeout(job.stallTimer);
  job.stallTimer = null;
}

/** Count the silence afresh. A long one is reported once and ends nothing. */
function restartStallTimer(job: Job) {
  if (job.stallReported) return;
  stopStallTimer(job);
  job.stallTimer = setTimeout(
    () => {
      job.stallReported = true;
      toast.warning(i18n.t("transcription_jobs.stalled", { minutes: STALL_MINUTES }), {
        duration: 15000,
      });
    },
    STALL_MINUTES * 60 * 1000
  );
}

// ─── Native events ───────────────────────────────────────────────────────────

let listenerUsers = 0;
let listenerSetup: Promise<UnlistenFn[]> | null = null;

/** Keep an end that may belong to the job whose start is not yet answered. */
function remember(terminal: TerminalEvent) {
  const { jobId, transcriptId } = terminal.payload;
  // One naming another transcript is already known to be someone else's.
  if (transcriptId !== undefined && transcriptId !== inFlight?.transcriptId) return;
  earlyTerminals.set(jobId, terminal);
  if (earlyTerminals.size > MAX_EARLY_TERMINALS) {
    earlyTerminals.delete(earlyTerminals.keys().next().value as string);
  }
}

function receive(terminal: TerminalEvent) {
  const job = running.get(terminal.payload.jobId);
  if (job) {
    if (!matches(job, terminal)) return;
    conclude(job, terminal);
  } else if (inFlight) {
    remember(terminal);
  }
  // Whoever's job it was, the slot is free: try again now, and back off afresh.
  if (starting) jobEndedMeanwhile = true;
  stopRetrying();
  void startNext();
}

function detach(unlisteners: UnlistenFn[]) {
  for (const unlisten of unlisteners) {
    try {
      unlisten();
    } catch (error) {
      console.error("[autoTranscribe] listener cleanup failed:", formatError(error));
    }
  }
}

async function attachListeners(): Promise<UnlistenFn[]> {
  const created: UnlistenFn[] = [];
  try {
    created.push(
      await listen<TranscriptionCompleteEvent>("transcription:complete", ({ payload }) => {
        receive({ kind: "complete", payload });
      })
    );
    created.push(
      await listen<TranscriptionErrorEvent>("transcription:error", ({ payload }) => {
        receive({ kind: "error", payload });
      })
    );
    created.push(
      await listen<TranscriptionCancelledEvent>("transcription:cancelled", ({ payload }) => {
        receive({ kind: "cancelled", payload });
      })
    );
    created.push(
      await listen<{ jobId: string }>("transcription:progress", ({ payload }) => {
        const job = running.get(payload.jobId);
        if (job) restartStallTimer(job);
      })
    );
  } catch (error) {
    detach(created);
    throw error;
  }
  return created;
}

/**
 * Hold the one shared set of native listeners. The returned function gives it
 * up, and the last holder to do so removes them.
 */
async function holdListeners(): Promise<() => void> {
  listenerUsers += 1;
  listenerSetup ??= attachListeners().catch((error) => {
    listenerSetup = null;
    throw error;
  });

  let unlisteners: UnlistenFn[];
  try {
    unlisteners = await listenerSetup;
  } catch (error) {
    listenerUsers -= 1;
    throw error;
  }

  let released = false;
  return () => {
    if (released) return;
    released = true;
    listenerUsers -= 1;
    if (listenerUsers > 0) return;
    listenerSetup = null;
    detach(unlisteners);
  };
}
