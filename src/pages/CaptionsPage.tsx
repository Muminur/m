import { useId } from "react";
import { useTranslation } from "react-i18next";
import { PlatformNotice } from "@/components/common/PlatformNotice";
import { useUnavailableReason } from "@/hooks/useUnavailableReason";

/**
 * There is no inference provider for live captions, so the page offers no
 * control that would only open the microphone. The caption components and
 * store are kept for when there is one.
 */
export default function CaptionsPage() {
  const { t } = useTranslation();
  const unavailable = useUnavailableReason("transcription");
  const noticeId = useId();

  return (
    <div className="flex flex-col h-full overflow-auto">
      <div className="flex-none bg-background border-b border-border px-6 py-4 pt-10">
        <h1 className="text-lg font-semibold">{t("captions.title")}</h1>
        <p className="text-sm text-muted-foreground">{t("captions.subtitle")}</p>
      </div>
      <div className="flex-1 px-6 py-6 max-w-xl">
        {unavailable ? (
          <PlatformNotice id={noticeId} reason={unavailable} />
        ) : (
          <p className="text-sm text-muted-foreground">{t("captions.unavailable_hint")}</p>
        )}
      </div>
    </div>
  );
}
