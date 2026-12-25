import { useEffect, useId } from "react";
import { Link } from "react-router-dom";
import { Trans, useTranslation } from "react-i18next";
import { useModelStore } from "@/stores/modelStore";
import { notifySaveFailed } from "@/lib/notifySaveFailed";
import { useUnavailableReason } from "@/hooks/useUnavailableReason";
import { PlatformNotice } from "@/components/common/PlatformNotice";

/**
 * Lets the user pick which downloaded model should be used by default for
 * auto-transcription (tray Stop and Transcribe, watch folders, etc).
 *
 * Mirrors the AccelerationSettings UI pattern (radio cards) and uses the
 * existing modelStore.setDefaultModel action, which calls the backend
 * set_default_model command and persists the choice in the DB.
 */
export function DefaultModelSettings({
  noticeId,
}: {
  /** For the page to point its other transcription choices at the same notice. */
  noticeId?: string;
}) {
  const { t } = useTranslation();
  const ownId = useId();
  const reasonId = noticeId ?? ownId;
  const { models, loadModels } = useModelStore();
  const unavailable = useUnavailableReason("transcription");

  useEffect(() => {
    if (models.length === 0) {
      loadModels();
    }
  }, [models.length, loadModels]);

  const downloaded = models.filter((m) => m.isDownloaded);
  const currentDefault = downloaded.find((m) => m.isDefault);

  const chooseDefault = async (modelId: string) => {
    // The store keeps the reason for the model manager to show. This page says it
    // as it does for its other settings.
    const failure = await useModelStore.getState().setDefaultModel(modelId);
    if (failure !== null) notifySaveFailed(failure);
  };

  return (
    <div className="space-y-3">
      <div>
        <h3 className="text-sm font-medium">{t("default_model.title")}</h3>
        {!unavailable && (
          <p className="text-xs text-muted-foreground mt-0.5">{t("default_model.description")}</p>
        )}
      </div>

      {/* Where nothing can be transcribed there is no model to ask for. */}
      {unavailable && <PlatformNotice id={reasonId} reason={unavailable} />}

      {downloaded.length === 0 ? (
        !unavailable && (
          <div className="rounded-md border border-dashed border-border p-4 text-sm text-muted-foreground">
            <p>{t("default_model.none")}</p>
            <p className="mt-2">
              <Trans
                i18nKey="default_model.hint"
                components={{
                  models: <Link to="/models" className="text-primary underline" />,
                  mono: <span className="font-mono" />,
                }}
              />
            </p>
          </div>
        )
      ) : (
        <div className="space-y-2">
          {downloaded.map((m) => {
            const isCurrent = currentDefault?.id === m.id;
            return (
              <label
                key={m.id}
                className={`flex items-start gap-3 p-3 rounded-md border cursor-pointer transition-colors ${
                  unavailable
                    ? "opacity-50 cursor-not-allowed border-border"
                    : isCurrent
                      ? "border-primary bg-primary/5"
                      : "border-border hover:border-primary/50 hover:bg-accent/50"
                }`}
              >
                <input
                  type="radio"
                  name="default_model"
                  value={m.id}
                  checked={isCurrent}
                  disabled={!!unavailable}
                  aria-describedby={unavailable ? reasonId : undefined}
                  onChange={() => void chooseDefault(m.id)}
                  className="mt-0.5 flex-none"
                />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span className="text-sm font-medium">{m.displayName}</span>
                    {isCurrent && (
                      <span className="text-xs px-1.5 py-0.5 rounded bg-primary/10 text-primary font-medium">
                        {t("models.default")}
                      </span>
                    )}
                  </div>
                  <p className="text-xs text-muted-foreground mt-0.5">
                    {m.fileSizeMb} MB
                    {m.supportsEnOnly && ` · ${t("models.english_only")}`}
                    {m.supportsTdrz && ` · ${t("models.speaker_diarization")}`}
                  </p>
                </div>
              </label>
            );
          })}
        </div>
      )}
    </div>
  );
}
