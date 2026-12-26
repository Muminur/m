import { useTranslation } from "react-i18next";
import { osName, usePlatformStore } from "@/stores/platformStore";

/** For each thing that can be missing: what decides it and how it is put. */
const REASONS = {
  transcription: ["transcription", "platform.no_transcription"],
  watchFolders: ["transcription", "platform.watch_folders_unavailable"],
  translation: ["translation", "platform.no_translation"],
  secureStorage: ["secureStorage", "platform.no_secure_storage"],
} as const;

/** Why this build cannot do `feature`, in the user's language; null if it can. */
export function useUnavailableReason(feature: keyof typeof REASONS): string | null {
  const { t } = useTranslation();
  const [needs, key] = REASONS[feature];
  const supported = usePlatformStore((s) => s[needs]);
  const os = usePlatformStore((s) => s.os);
  return supported ? null : t(key, { os: osName(os) });
}
