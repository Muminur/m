import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { invoke } from "@tauri-apps/api/core";
import { useSettingsStore } from "@/stores/settingsStore";
import type { AccelerationBackend } from "@/lib/types";
import { formatError } from "@/lib/formatError";
import { useUnavailableReason } from "@/hooks/useUnavailableReason";

interface Option {
  value: AccelerationBackend;
  label: string;
  description: string;
  disabled?: boolean;
  disabledReason?: string;
}

export function AccelerationSettings({
  ruledOutBy,
}: {
  /** The notice that says nothing can be transcribed, where the page has one. */
  ruledOutBy?: string;
}) {
  const { t } = useTranslation();
  const unavailable = useUnavailableReason("transcription");
  const { settings, updateSettings } = useSettingsStore();
  const current = settings?.accelerationBackend ?? "auto";
  const [metalAvailable, setMetalAvailable] = useState<boolean | null>(null);

  useEffect(() => {
    let cancelled = false;
    invoke<boolean>("is_metal_available")
      .then((available) => {
        if (!cancelled) setMetalAvailable(available);
      })
      .catch(() => {
        if (!cancelled) setMetalAvailable(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const options: Option[] = [
    { value: "auto", label: t("acceleration.auto"), description: t("acceleration.auto_hint") },
    { value: "cpu", label: t("acceleration.cpu"), description: t("acceleration.cpu_hint") },
    {
      value: "metal",
      label: t("acceleration.metal"),
      description: t("acceleration.metal_hint"),
      disabled: metalAvailable !== true,
      disabledReason:
        metalAvailable === null ? t("acceleration.checking") : t("acceleration.metal_unavailable"),
    },
    {
      value: "core_ml",
      label: t("acceleration.core_ml"),
      description: t("acceleration.core_ml_hint"),
      disabled: true,
      disabledReason: t("acceleration.coming_soon"),
    },
  ];

  return (
    <div className="space-y-3">
      <div>
        <h3 className="text-sm font-medium">{t("acceleration.title")}</h3>
        <p className="text-xs text-muted-foreground mt-0.5">{t("acceleration.description")}</p>
      </div>

      <div className="space-y-2">
        {options.map((opt) => {
          // A choice with a reason of its own keeps it; the others work unless
          // nothing can be transcribed here at all.
          const ruledOut = !!unavailable && !opt.disabled;
          const disabled = opt.disabled || ruledOut;
          return (
            <label
              key={opt.value}
              className={`flex items-start gap-3 p-3 rounded-md border cursor-pointer transition-colors ${
                disabled
                  ? "opacity-50 cursor-not-allowed border-border"
                  : current === opt.value
                    ? "border-primary bg-primary/5"
                    : "border-border hover:border-primary/50 hover:bg-accent/50"
              }`}
            >
              <input
                type="radio"
                name="acceleration_backend"
                value={opt.value}
                checked={current === opt.value}
                disabled={disabled}
                aria-describedby={ruledOut ? ruledOutBy : undefined}
                onChange={() => {
                  void updateSettings({ accelerationBackend: opt.value }).catch((error) => {
                    console.error("Failed to update acceleration backend:", formatError(error));
                  });
                }}
                className="mt-0.5 flex-none"
              />
              <div className="min-w-0">
                <span className="text-sm font-medium">{opt.label}</span>
                <p className="text-xs text-muted-foreground mt-0.5">
                  {opt.disabled ? opt.disabledReason : opt.description}
                </p>
              </div>
            </label>
          );
        })}
      </div>

      {!unavailable && current === "metal" && metalAvailable === false && (
        <p className="text-xs text-amber-700 dark:text-amber-400">
          {t("acceleration.metal_fallback")}
        </p>
      )}
    </div>
  );
}
