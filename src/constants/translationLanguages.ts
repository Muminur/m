// FLORES-200 codes understood by NLLB. value = FLORES code, nameKey = its name in the catalogs.
export const TRANSLATION_LANGUAGES: { value: string; nameKey: string }[] = [
  { value: "ben_Beng", nameKey: "languages.bn" },
  { value: "eng_Latn", nameKey: "languages.en" },
  { value: "zho_Hans", nameKey: "languages.zh_hans" },
  { value: "hin_Deva", nameKey: "languages.hi" },
  { value: "spa_Latn", nameKey: "languages.es" },
  { value: "arb_Arab", nameKey: "languages.ar" },
  { value: "por_Latn", nameKey: "languages.pt" },
  { value: "rus_Cyrl", nameKey: "languages.ru" },
  { value: "fra_Latn", nameKey: "languages.fr" },
  { value: "urd_Arab", nameKey: "languages.ur" },
  { value: "jpn_Jpan", nameKey: "languages.ja" },
];

// The offline NLLB translation model id (matches the Rust NLLB_MODEL_ID).
export const NLLB_MODEL_ID = "nllb-200-distilled-600M-int8";

// Whisper ISO 639-1 source codes → FLORES-200 codes, for the supported target
// languages. Used only to skip auto-translation when the detected source
// language already equals the target (e.g. English → English).
export const ISO_TO_FLORES: Record<string, string> = {
  en: "eng_Latn",
  bn: "ben_Beng",
  ar: "arb_Arab",
  hi: "hin_Deva",
  ur: "urd_Arab",
  es: "spa_Latn",
  fr: "fra_Latn",
  de: "deu_Latn",
  nl: "nld_Latn",
  pt: "por_Latn",
  it: "ita_Latn",
  ja: "jpn_Jpan",
  zh: "zho_Hans",
  ru: "rus_Cyrl",
  ko: "kor_Hang",
};
