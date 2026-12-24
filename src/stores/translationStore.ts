import { create } from "zustand";
import { invoke } from "@tauri-apps/api/core";
import { formatError } from "@/lib/formatError";
import { NLLB_MODEL_ID } from "@/constants/translationLanguages";
import { useTranslationModelStore } from "@/stores/translationModelStore";
import i18n from "@/i18n";

interface TranslationRow {
  id: string;
  transcriptId: string;
  segmentId: string;
  targetLang: string;
  sourceLang?: string;
  text: string;
  engine: string;
  createdAt: string;
}

interface TranslationState {
  translations: Record<string, string>; // segmentId -> text
  isTranslating: boolean;
  error: string | null;
  translate: (transcriptId: string, targetLang: string) => Promise<void>;
  loadCached: (transcriptId: string, targetLang: string) => Promise<void>;
  clear: () => void;
}

function toMap(rows: TranslationRow[]): Record<string, string> {
  const m: Record<string, string> = {};
  for (const r of rows) m[r.segmentId] = r.text;
  return m;
}

let requestVersion = 0;

export const useTranslationStore = create<TranslationState>((set) => ({
  translations: {},
  isTranslating: false,
  error: null,
  translate: async (transcriptId, targetLang) => {
    const request = ++requestVersion;
    // A newer request owns the view; nothing from an older one may reach it.
    const settle = (state: Partial<TranslationState>) => {
      if (request === requestVersion) set({ isTranslating: false, ...state });
    };
    set({ translations: {}, isTranslating: true, error: null });
    try {
      await useTranslationModelStore.getState().loadModels();
      if (request !== requestVersion) return;

      const { models, downloadProgress, downloadModel, error } =
        useTranslationModelStore.getState();
      const model = models.find((candidate) => candidate.id === NLLB_MODEL_ID);
      if (!model?.isDownloaded) {
        // Only a list that was read can say the model is missing: downloading
        // over an installed one on a guess could lose it.
        if (error || !model) {
          settle({ error: error ?? i18n.t("translation_model.unavailable") });
        } else if (downloadProgress[NLLB_MODEL_ID]) {
          settle({ error: i18n.t("translation_model.in_progress") });
        } else {
          await downloadModel(NLLB_MODEL_ID);
          // The command only starts the download, so there is nothing to
          // translate with yet.
          settle({
            error:
              useTranslationModelStore.getState().error ?? i18n.t("translation_model.downloading"),
          });
        }
        return;
      }

      const rows = await invoke<TranslationRow[]>("translate_transcript", {
        transcriptId,
        targetLang,
      });
      settle({ translations: toMap(rows) });
    } catch (err) {
      settle({ error: formatError(err) });
    }
  },
  loadCached: async (transcriptId, targetLang) => {
    const request = ++requestVersion;
    set({ translations: {}, isTranslating: false, error: null });
    try {
      const rows = await invoke<TranslationRow[]>("get_translation", { transcriptId, targetLang });
      if (request === requestVersion) {
        set({ translations: toMap(rows) });
      }
    } catch (err) {
      if (request === requestVersion) {
        set({ error: formatError(err) });
      }
    }
  },
  clear: () => {
    requestVersion += 1;
    set({ translations: {}, isTranslating: false, error: null });
  },
}));
