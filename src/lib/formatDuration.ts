import type { TFunction } from "i18next";

/**
 * A length of time for display: whole seconds under a minute ("4 s"), then
 * "1:05", and "1:02:03" from an hour.
 */
export function formatDuration(ms: number, t: TFunction): string {
  const totalSeconds = Math.floor(ms / 1000);
  if (totalSeconds < 60) return t("common.duration_seconds", { seconds: totalSeconds });

  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = String(totalSeconds % 60).padStart(2, "0");
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, "0")}:${seconds}`
    : `${minutes}:${seconds}`;
}
