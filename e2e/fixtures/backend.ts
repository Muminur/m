// Default answers for every command the frontend invokes: a small, stateful fake
// of the Rust backend over BackendData. A command that is missing here makes the
// test that reaches it fail (see tauri.ts).
import type { Transcript } from "../../src/lib/types";
import { transcript, type BackendData } from "./data";

export type Args = Record<string, unknown>;
export type Handler = (args: Args) => unknown;

/** Throw one to make a command fail the way the backend does: with a serialised value. */
export class TauriError {
  constructor(readonly payload: unknown) {}
}

/** The backend's AppError, as the webview receives it. */
export const appError = (kind: string, code: string, message: string) =>
  new TauriError({ kind, detail: { code, message } });

const notFound = (id: string) =>
  appError("StorageError", "DatabaseError", `Transcript '${id}' not found`);

const epochSeconds = () => Math.floor(Date.now() / 1000);
const fileName = (path: string) => path.split(/[\\/]/).pop() ?? path;

/** `list_transcripts` sort fields and the row property each one orders by. */
const SORT_KEYS: Record<string, keyof Transcript> = {
  created_at: "createdAt",
  title: "title",
  duration_ms: "durationMs",
  language: "language",
};

function bySort(field = "created_at", direction = "desc") {
  const key = SORT_KEYS[field] ?? "createdAt";
  const sign = direction === "asc" ? 1 : -1;
  return (a: Transcript, b: Transcript) => {
    const left = a[key] ?? "";
    const right = b[key] ?? "";
    if (typeof left === "number" && typeof right === "number") return sign * (left - right);
    return sign * String(left).localeCompare(String(right));
  };
}

export function fakeBackend(data: BackendData): Record<string, Handler> {
  let lastJob = 0;

  const find = (id: unknown) => data.transcripts.find((t) => t.id === id);
  /** The transcript, or the backend's "not found" error. */
  const existing = (id: unknown) => {
    const row = find(id);
    if (!row) throw notFound(String(id));
    return row;
  };
  const stopRecorder = () => {
    data.recorder = { status: "idle", levelDb: -60, durationMs: 0 };
  };

  return {
    // ── App shell ──────────────────────────────────────────────────────────
    get_settings: () => data.settings,
    // The macOS build, which has every engine. Specs about another build override it.
    get_platform_support: () => ({
      os: "macos",
      transcription: true,
      translation: true,
      secureStorage: true,
    }),
    update_settings: (args) => Object.assign(data.settings, args.updates),
    get_app_version: () => data.appVersion,
    check_for_update: () => null,
    download_and_install_update: () => null,
    set_tray_state: () => null,
    purge_old_trash: () => 0,
    // The native dialogs: the user cancels, unless a spec says otherwise.
    "plugin:dialog|open": () => null,
    "plugin:dialog|save": () => null,
    "plugin:dialog|confirm": () => false,

    // ── Library ────────────────────────────────────────────────────────────
    list_transcripts: (args) => {
      const {
        page = 0,
        pageSize = 50,
        filter = {},
        sort = {},
      } = args as {
        page?: number;
        pageSize?: number;
        filter?: { isDeleted?: boolean; isStarred?: boolean };
        sort?: { field?: string; direction?: string };
      };
      const rows = data.transcripts
        .filter((t) => t.isDeleted === (filter.isDeleted ?? false))
        .filter((t) => filter.isStarred === undefined || t.isStarred === filter.isStarred)
        .sort(bySort(sort.field, sort.direction));
      return {
        items: rows.slice(page * pageSize, (page + 1) * pageSize),
        total: rows.length,
        page,
        pageSize,
      };
    },
    get_transcript: (args) => {
      const row = find(args.id);
      // A transcript in the trash reads as missing, as it does in the backend.
      if (!row || row.isDeleted) throw notFound(String(args.id));
      return { transcript: row, segments: data.segments[row.id] ?? [], speakers: [] };
    },
    toggle_star: (args) => {
      const row = existing(args.transcriptId);
      row.isStarred = !row.isStarred;
      return row.isStarred;
    },
    trash_transcript: (args) => {
      existing(args.transcriptId).isDeleted = true;
      return null;
    },
    restore_transcript: (args) => {
      existing(args.transcriptId).isDeleted = false;
      return null;
    },
    permanently_delete_transcript: (args) => {
      existing(args.transcriptId);
      data.transcripts = data.transcripts.filter((t) => t.id !== args.transcriptId);
      return null;
    },

    // ── Editing ────────────────────────────────────────────────────────────
    update_segment: (args) => {
      const segment = Object.values(data.segments)
        .flat()
        .find((s) => s.id === args.segmentId);
      if (!segment) {
        throw appError("StorageError", "DatabaseError", `Segment '${args.segmentId}' not found`);
      }
      segment.text = String(args.text);
      return null;
    },
    undo: () => false,
    redo: () => false,

    // ── Audio and translation on the transcript page ───────────────────────
    allow_transcript_audio: (args) => {
      existing(args.transcriptId);
      return null;
    },
    get_transcription_performance: () => null,
    get_translation: () => [],
    translate_transcript: () => [],

    // ── Models ─────────────────────────────────────────────────────────────
    list_models: () => data.models,
    download_model: () => null,
    cancel_model_download: () => null,
    delete_model: (args) => {
      for (const model of data.models) {
        if (model.id === args.modelId) model.isDownloaded = model.isDefault = false;
      }
      return null;
    },
    set_default_model: (args) => {
      for (const model of data.models) model.isDefault = model.id === args.modelId;
      return null;
    },
    list_translation_models: () => data.translationModels,
    download_translation_model: () => null,
    delete_translation_model: () => null,

    // ── Transcription and import ───────────────────────────────────────────
    transcribe_file: (args) => {
      const { audioPath, existingTranscriptId } = args as {
        audioPath: string;
        existingTranscriptId?: string | null;
      };
      lastJob += 1;
      const transcriptId = existingTranscriptId ?? `transcript-job-${lastJob}`;
      // A new file job has its transcript row from the start.
      if (!find(transcriptId)) {
        data.transcripts.push(
          transcript(transcriptId, {
            title: fileName(audioPath),
            audioPath,
            createdAt: epochSeconds(),
          })
        );
      }
      return { jobId: `job-${lastJob}`, transcriptId };
    },
    cancel_transcription: () => true,
    check_youtube_import_status: () => ({
      available: false,
      ytDlp: { status: "notFound" },
      ffmpegAvailable: false,
    }),
    import_youtube: () => ({ audioPath: "C:/Users/test/Music/video.wav", title: "A video" }),

    // ── Recording and the floating recorder ────────────────────────────────
    get_audio_devices: () => data.audioDevices,
    is_system_audio_available: () => data.systemAudioAvailable,
    get_recording_status: () => data.recorder.status,
    get_recording_level: () => data.recorder,
    start_recording: () => {
      if (data.recorder.status !== "idle") {
        throw appError("AudioError", "CaptureFailure", "Already recording");
      }
      data.recorder = { status: "recording", levelDb: -20, durationMs: 0 };
      return "rec-1";
    },
    pause_recording: () => {
      data.recorder.status = "paused";
      return null;
    },
    resume_recording: () => {
      data.recorder.status = "recording";
      return null;
    },
    stop_recording: () => {
      stopRecorder();
      const audioPath = "C:/Users/test/recordings/rec-1.wav";
      // The backend saves a placeholder transcript before it answers.
      data.transcripts.push(
        transcript("transcript-rec-1", {
          title: "Recording 1",
          sourceType: "mic",
          audioPath,
          createdAt: epochSeconds(),
        })
      );
      return { audioPath, transcriptId: "transcript-rec-1", recordingId: "rec-1" };
    },
    float_stop_recording: () => {
      stopRecorder();
      return null;
    },
    float_ready: () => null,

    // ── Settings ───────────────────────────────────────────────────────────
    is_metal_available: () => false,
    check_api_key_set: () => false,
    set_api_key: () => null,
    delete_api_key: () => null,
    list_ollama_models: () => [],
    list_watch_folders: () =>
      data.settings.watch_folders.filter((f) => f.enabled).map((f) => f.path),
    add_watch_folder: () => null,
    remove_watch_folder: () => null,
    update_watch_folder_event_status: () => null,

    // ── Batch and integrations ─────────────────────────────────────────────
    list_batch_jobs: () => [],
    get_batch_job_items: () => [],
    translate_with_deepl: () => "",
    push_to_notion: () => "https://notion.invalid/page",
    write_to_obsidian: () => "C:/Users/test/vault/note.md",
    fire_webhook: () => null,

    // ── Not reachable from any route today ─────────────────────────────────
    // Answered so that mounting the component later does not fail on the stand-in.
    create_batch_job: () => ({
      id: "batch-1",
      status: "pending",
      items: [],
      createdAt: new Date().toISOString(),
      startedAt: null,
      completedAt: null,
    }),
    start_batch_job: () => null,
    pause_batch_job: () => null,
    resume_batch_job: () => null,
    cancel_batch_job: () => null,
    export_batch_job: () => null,
    merge_segments: () => null,
    split_segment: () => null,
    delete_segment: () => null,
    diarize_transcript: () => null,
    export_transcript: () => "",
    export_to_file: () => null,
    copy_transcript_text: () => "",
    search_transcripts: () => [],
    list_folders: () => [],
    create_folder: () => "folder-1",
    rename_folder: () => null,
    delete_folder: () => null,
    move_to_folder: () => null,
    list_tags: () => [],
    create_tag: () => "tag-1",
    tag_transcript: () => null,
    untag_transcript: () => null,
    start_captions: () => {
      throw appError("AudioError", "CaptureFailure", "Live captions are not available");
    },
    stop_captions: () => null,
    list_ai_providers: () => [],
    run_ai_action: () => "",
    estimate_ai_cost: () => ({ inputTokens: 0, outputTokens: 0, estimatedUsd: 0 }),
    list_ai_templates: () => [],
    create_ai_template: () => null,
    update_ai_template: () => null,
    delete_ai_template: () => null,
    list_cloud_providers: () => [],
    estimate_cloud_cost: () => ({ provider: "none", durationMinutes: 0, estimatedUsd: 0 }),
  };
}
