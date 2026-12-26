import { useState, useEffect, useCallback, useId } from "react";
import { useTranslation } from "react-i18next";
import { invoke } from "@tauri-apps/api/core";
import { Key, Check, Trash2, Search, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { formatError } from "@/lib/formatError";
import { PlatformNotice } from "@/components/common/PlatformNotice";
import { useUnavailableReason } from "@/hooks/useUnavailableReason";
import { usePlatformStore } from "@/stores/platformStore";

interface ProviderKeyConfig {
  service: string;
  label: string;
  placeholder: string;
}

const PROVIDERS: ProviderKeyConfig[] = [
  { service: "openai", label: "OpenAI", placeholder: "sk-..." },
  { service: "anthropic", label: "Anthropic", placeholder: "sk-ant-..." },
  { service: "groq", label: "Groq", placeholder: "gsk_..." },
  { service: "deepgram", label: "Deepgram", placeholder: "..." },
  { service: "elevenlabs", label: "ElevenLabs", placeholder: "..." },
];

export function ApiKeySettings() {
  const { t } = useTranslation();
  const [keyInputs, setKeyInputs] = useState<Record<string, string>>({});
  const [keyStatus, setKeyStatus] = useState<Record<string, boolean>>({});
  const [saving, setSaving] = useState<string | null>(null);
  const [ollamaModels, setOllamaModels] = useState<string[]>([]);
  const [ollamaLoading, setOllamaLoading] = useState(false);
  const unavailable = useUnavailableReason("secureStorage");
  const noticeId = useId();
  const ruledOutBy = unavailable ? noticeId : undefined;

  const checkKeyStatus = useCallback(async () => {
    // Without secure storage no key can be set, and every check would fail.
    await usePlatformStore.getState().load();
    if (!usePlatformStore.getState().secureStorage) return;

    const status: Record<string, boolean> = {};
    for (const provider of PROVIDERS) {
      try {
        const hasKey = await invoke<boolean>("check_api_key_set", {
          service: provider.service,
        });
        status[provider.service] = hasKey;
      } catch {
        status[provider.service] = false;
      }
    }
    setKeyStatus(status);
  }, []);

  useEffect(() => {
    checkKeyStatus();
  }, [checkKeyStatus]);

  const handleSave = async (service: string) => {
    const key = keyInputs[service];
    if (!key) return;

    setSaving(service);
    try {
      await invoke("set_api_key", { service, key });
      setKeyStatus((prev) => ({ ...prev, [service]: true }));
      setKeyInputs((prev) => ({ ...prev, [service]: "" }));
      toast.success(t("api_keys.saved", { service }));
    } catch (err) {
      toast.error(t("api_keys.save_failed", { error: formatError(err) }));
    } finally {
      setSaving(null);
    }
  };

  const handleDelete = async (service: string) => {
    try {
      await invoke("delete_api_key", { service });
      setKeyStatus((prev) => ({ ...prev, [service]: false }));
      toast.success(t("api_keys.removed", { service }));
    } catch (err) {
      toast.error(t("api_keys.delete_failed", { error: formatError(err) }));
    }
  };

  const handleDetectOllama = async () => {
    setOllamaLoading(true);
    try {
      const models = await invoke<string[]>("list_ollama_models");
      setOllamaModels(models);
      if (models.length > 0) {
        toast.success(t("api_keys.ollama_found", { count: models.length }));
      } else {
        toast.info(t("api_keys.ollama_none"));
      }
    } catch {
      toast.error(t("api_keys.ollama_unreachable"));
      setOllamaModels([]);
    } finally {
      setOllamaLoading(false);
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2">
        <Key className="h-5 w-5" />
        <h2 className="text-base font-semibold">{t("api_keys.title")}</h2>
      </div>
      {unavailable ? (
        <PlatformNotice id={noticeId} reason={unavailable} />
      ) : (
        <p className="text-sm text-muted-foreground">{t("api_keys.description")}</p>
      )}

      <div className="space-y-3">
        {PROVIDERS.map((provider) => (
          <div key={provider.service} className="space-y-1.5">
            <div className="flex items-center gap-2">
              <label className="text-sm font-medium">{provider.label}</label>
              {keyStatus[provider.service] && (
                <span className="flex items-center gap-1 text-xs text-green-700 dark:text-green-400">
                  <Check className="h-3 w-3" />
                  {t("api_keys.configured")}
                </span>
              )}
            </div>
            <div className="flex gap-2">
              <input
                type="password"
                value={keyInputs[provider.service] ?? ""}
                onChange={(e) =>
                  setKeyInputs((prev) => ({
                    ...prev,
                    [provider.service]: e.target.value,
                  }))
                }
                placeholder={
                  keyStatus[provider.service] ? t("api_keys.replace") : provider.placeholder
                }
                disabled={!!unavailable}
                aria-describedby={ruledOutBy}
                className="flex-1 rounded-md border border-border bg-background px-3 py-1.5 text-sm disabled:opacity-50"
              />
              <button
                onClick={() => handleSave(provider.service)}
                disabled={
                  !keyInputs[provider.service] || saving === provider.service || !!unavailable
                }
                aria-describedby={ruledOutBy}
                className="rounded-md bg-primary text-primary-foreground px-3 py-1.5 text-sm font-medium hover:bg-primary/90 disabled:opacity-50"
              >
                {saving === provider.service ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  t("common.save")
                )}
              </button>
              {keyStatus[provider.service] && (
                <button
                  onClick={() => handleDelete(provider.service)}
                  className="rounded-md border border-border px-2 py-1.5 text-sm hover:bg-red-50 dark:hover:bg-red-950/20"
                  aria-label={t("api_keys.delete_named", { provider: provider.label })}
                >
                  <Trash2 className="h-4 w-4 text-red-700 dark:text-red-500" />
                </button>
              )}
            </div>
          </div>
        ))}
      </div>

      {/* Ollama Section */}
      <div className="border-t border-border pt-4 space-y-2">
        <div className="flex items-center justify-between">
          <div>
            <h3 className="text-sm font-medium">{t("api_keys.ollama_title")}</h3>
            <p className="text-xs text-muted-foreground">{t("api_keys.ollama_hint")}</p>
          </div>
          <button
            onClick={handleDetectOllama}
            disabled={ollamaLoading}
            className="flex items-center gap-1.5 rounded-md border border-border px-3 py-1.5 text-sm hover:bg-muted"
          >
            {ollamaLoading ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <Search className="h-4 w-4" />
            )}
            {t("api_keys.detect")}
          </button>
        </div>
        {ollamaModels.length > 0 && (
          <div className="text-xs text-muted-foreground bg-muted/50 rounded-md px-3 py-2">
            <span className="font-medium">{t("api_keys.available_models")}</span>{" "}
            {ollamaModels.join(", ")}
          </div>
        )}
      </div>
    </div>
  );
}
