import { toast } from "sonner";
import i18n from "@/i18n";

/**
 * Say that a change to a setting could not be saved, in the same words for every
 * control. One id: trying again does not pile up notices.
 */
export function notifySaveFailed(error: string) {
  toast.error(i18n.t("settings.save_failed", { error }), {
    id: "settings-save-failed",
    duration: 8000,
  });
}
