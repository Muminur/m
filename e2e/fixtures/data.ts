// Seed data for the Tauri stand-in, in the shapes the Rust commands serialise.
import type { AudioDevice, Segment, Transcript, WhisperModel } from "../../src/lib/types";

/** Settings are the one payload the backend sends in snake_case. */
export interface BackendSettings {
  theme: "light" | "dark" | "system";
  language: string;
  default_model_id: string | null;
  network_policy: "offline" | "local_only" | "allow_all";
  logs_enabled: boolean;
  watch_folders: {
    path: string;
    model_id: string | null;
    language: string | null;
    enabled: boolean;
  }[];
  show_onboarding: boolean;
  global_shortcut_transcribe: string | null;
  global_shortcut_dictate: string | null;
  acceleration_backend: "auto" | "cpu" | "metal" | "core_ml";
  auto_translate: boolean;
  auto_translate_target_lang: string | null;
}

export interface TranslationModel {
  id: string;
  displayName: string;
  fileSizeMb: number;
  isDownloaded: boolean;
}

export interface Recorder {
  status: "idle" | "recording" | "paused";
  levelDb: number;
  durationMs: number;
}

/** Everything the fake backend answers from. Specs change it directly. */
export interface BackendData {
  appVersion: string;
  settings: BackendSettings;
  transcripts: Transcript[];
  /** Segments by transcript id. */
  segments: Record<string, Segment[]>;
  models: WhisperModel[];
  translationModels: TranslationModel[];
  audioDevices: AudioDevice[];
  systemAudioAvailable: boolean;
  recorder: Recorder;
}

/** 1 January 2026; transcript dates are epoch seconds. */
const BASE_TIME = 1_767_225_600;

export function transcript(id: string, overrides: Partial<Transcript> = {}): Transcript {
  return {
    id,
    title: id,
    createdAt: BASE_TIME,
    updatedAt: BASE_TIME,
    sourceType: "file",
    isStarred: false,
    isDeleted: false,
    speakerCount: 0,
    wordCount: 0,
    metadata: {},
    ...overrides,
  };
}

/** One segment per text, four seconds each, in order. */
export function segments(transcriptId: string, ...texts: string[]): Segment[] {
  return texts.map((text, index) => ({
    id: `${transcriptId}-s${index}`,
    transcriptId,
    indexNum: index,
    startMs: index * 4000,
    endMs: (index + 1) * 4000,
    text,
    confidence: 0.95,
    isDeleted: false,
  }));
}

export function whisperModel(
  id: string,
  displayName: string,
  fileSizeMb: number,
  overrides: Partial<WhisperModel> = {}
): WhisperModel {
  return {
    id,
    displayName,
    fileSizeMb,
    downloadUrl: `https://models.invalid/${id}.bin`,
    isDownloaded: false,
    isDefault: false,
    supportsTdrz: false,
    supportsEnOnly: id.endsWith(".en"),
    createdAt: BASE_TIME,
    ...overrides,
  };
}

/** A downloaded default model, needed by anything that transcribes. */
export const readyModel = () =>
  whisperModel("base.en", "Base (English)", 142, { isDownloaded: true, isDefault: true });

/** A fresh install: nothing recorded, nothing downloaded, default settings. */
export function freshInstall(): BackendData {
  return {
    appVersion: "1.0.2",
    settings: {
      theme: "system",
      language: "en",
      default_model_id: null,
      network_policy: "allow_all",
      logs_enabled: true,
      watch_folders: [],
      show_onboarding: true,
      global_shortcut_transcribe: null,
      global_shortcut_dictate: null,
      acceleration_backend: "auto",
      auto_translate: false,
      auto_translate_target_lang: null,
    },
    transcripts: [],
    segments: {},
    models: [
      whisperModel("tiny.en", "Tiny (English)", 75),
      whisperModel("base.en", "Base (English)", 142),
      whisperModel("small.en", "Small (English)", 466),
    ],
    translationModels: [
      {
        id: "nllb-200-distilled-600M-int8",
        displayName: "NLLB-200 Distilled 600M",
        fileSizeMb: 620,
        isDownloaded: false,
      },
    ],
    audioDevices: [
      { id: "Built-in Microphone", name: "Built-in Microphone", isDefault: true, isInput: true },
    ],
    systemAudioAvailable: true,
    recorder: { status: "idle", levelDb: -60, durationMs: 0 },
  };
}
