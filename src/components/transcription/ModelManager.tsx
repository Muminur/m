import { useEffect, useCallback, useId, memo } from "react";
import { useTranslation } from "react-i18next";
import { Star, Download, Trash2, X, CheckCircle } from "lucide-react";
import { useModelStore } from "@/stores/modelStore";
import { PlatformNotice } from "@/components/common/PlatformNotice";
import { useUnavailableReason } from "@/hooks/useUnavailableReason";
import type { WhisperModel } from "@/lib/types";

export function ModelManager() {
  const { t } = useTranslation();
  const models = useModelStore((s) => s.models);
  const downloadProgress = useModelStore((s) => s.downloadProgress);
  const isLoading = useModelStore((s) => s.isLoading);
  const error = useModelStore((s) => s.error);
  const loadModels = useModelStore((s) => s.loadModels);
  const downloadModel = useModelStore((s) => s.downloadModel);
  const cancelDownload = useModelStore((s) => s.cancelDownload);
  const deleteModel = useModelStore((s) => s.deleteModel);
  const setDefaultModel = useModelStore((s) => s.setDefaultModel);
  const initEventListeners = useModelStore((s) => s.initEventListeners);
  const reason = useUnavailableReason("transcription");
  const reasonId = useId();

  useEffect(() => {
    initEventListeners();
    loadModels();
  }, [initEventListeners, loadModels]);

  const handleDownload = useCallback((id: string) => downloadModel(id), [downloadModel]);
  const handleCancel = useCallback((id: string) => cancelDownload(id), [cancelDownload]);
  const handleDelete = useCallback((id: string) => deleteModel(id), [deleteModel]);
  const handleSetDefault = useCallback((id: string) => setDefaultModel(id), [setDefaultModel]);

  return (
    <div className="flex flex-col h-full overflow-auto">
      <div className="sticky top-0 bg-background border-b border-border px-6 py-4 pt-10">
        <h1 className="text-lg font-semibold">{t("models.title")}</h1>
        <p className="text-xs text-muted-foreground mt-0.5">{t("models.subtitle")}</p>
      </div>

      <div className="flex-1 px-6 py-4">
        {reason && (
          <div className="mb-4">
            <PlatformNotice id={reasonId} reason={reason} />
          </div>
        )}

        {error && (
          <div className="mb-4 rounded-md bg-destructive/10 border border-destructive/20 px-3 py-2 text-sm text-destructive">
            {error}
          </div>
        )}

        {isLoading && models.length === 0 ? (
          <div className="flex items-center justify-center h-32 text-muted-foreground">
            <span className="text-sm">{t("models.loading")}</span>
          </div>
        ) : (
          // The columns follow the width of this pane, not of the window: beside
          // the sidebar and the library it is narrow in a small window.
          <div className="@container">
            <div className="grid grid-cols-1 @md:grid-cols-2 @2xl:grid-cols-3 gap-3">
              {models.map((model) => (
                <MemoModelCard
                  key={model.id}
                  model={model}
                  progress={downloadProgress[model.id]}
                  onDownload={handleDownload}
                  onCancel={handleCancel}
                  onDelete={handleDelete}
                  onSetDefault={handleSetDefault}
                  unavailableId={reason ? reasonId : undefined}
                />
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

interface ModelCardProps {
  model: WhisperModel;
  progress?: {
    bytesDownloaded: number;
    totalBytes: number;
    percentage: number;
  };
  onDownload: (id: string) => void;
  onCancel: (id: string) => void;
  onDelete: (id: string) => void;
  onSetDefault: (id: string) => void;
  /** The notice saying why nothing can be downloaded, if nothing can. */
  unavailableId?: string;
}

const MemoModelCard = memo(ModelCard);

function ModelCard({
  model,
  progress,
  onDownload,
  onCancel,
  onDelete,
  onSetDefault,
  unavailableId,
}: ModelCardProps) {
  const { t } = useTranslation();
  const isDownloading = progress !== undefined;
  const percentage = progress ? Math.min(progress.percentage * 100, 100) : 0;
  const handleDownload = useCallback(() => onDownload(model.id), [onDownload, model.id]);
  const handleCancel = useCallback(() => onCancel(model.id), [onCancel, model.id]);
  const handleDelete = useCallback(() => onDelete(model.id), [onDelete, model.id]);
  const handleSetDefault = useCallback(() => onSetDefault(model.id), [onSetDefault, model.id]);

  return (
    <div className="rounded-lg border border-border bg-background p-4 flex flex-col gap-3 hover:border-primary/40 transition-colors">
      {/* Header */}
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          {/* In a narrow card the size moves down; the name is not cut for it. */}
          <div className="flex flex-wrap items-center gap-x-1.5">
            <span className="text-sm font-medium truncate">{model.displayName}</span>
            <span className="flex flex-none items-center gap-1.5 text-xs text-muted-foreground">
              <span>·</span>
              <span>{model.fileSizeMb} MB</span>
            </span>
          </div>
          {model.supportsEnOnly && (
            <span className="inline-block mt-1 text-[10px] font-medium px-1.5 py-0.5 rounded bg-accent text-muted-foreground">
              {t("models.english_only")}
            </span>
          )}
        </div>

        {/* Default star */}
        <button
          type="button"
          title={t(model.isDefault ? "models.default_model" : "models.set_default")}
          onClick={handleSetDefault}
          disabled={!model.isDownloaded || model.isDefault}
          className={[
            "flex-none p-1 rounded transition-colors",
            model.isDefault
              ? "text-yellow-700 dark:text-yellow-400"
              : "text-muted-foreground hover:text-yellow-700 dark:hover:text-yellow-400 disabled:opacity-30 disabled:cursor-not-allowed",
          ].join(" ")}
        >
          <Star size={14} fill={model.isDefault ? "currentColor" : "none"} strokeWidth={1.5} />
        </button>
      </div>

      {/* Status / progress */}
      <div className="flex-1">
        {isDownloading ? (
          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <span className="text-xs text-muted-foreground">{t("models.downloading")}</span>
              <span className="text-xs text-muted-foreground">{percentage.toFixed(0)}%</span>
            </div>
            <div className="bg-primary/20 rounded-full h-1">
              <div
                className="bg-primary h-1 rounded-full transition-all"
                style={{ width: `${percentage}%` }}
              />
            </div>
            <p className="text-[10px] text-muted-foreground">
              {formatBytes(progress.bytesDownloaded)} / {formatBytes(progress.totalBytes)}
            </p>
          </div>
        ) : model.isDownloaded ? (
          <div className="flex items-center gap-1.5 text-xs text-green-700 dark:text-green-500">
            <CheckCircle size={12} strokeWidth={2} />
            <span>{t("models.downloaded")}</span>
          </div>
        ) : (
          <span className="text-xs text-muted-foreground">{t("models.not_downloaded")}</span>
        )}
      </div>

      {/* Actions */}
      <div className="flex items-center gap-2 pt-1 border-t border-border">
        {isDownloading ? (
          <button
            type="button"
            onClick={handleCancel}
            className="flex items-center gap-1 text-xs text-muted-foreground hover:text-destructive transition-colors"
          >
            <X size={12} />
            {t("common.cancel")}
          </button>
        ) : model.isDownloaded ? (
          <button
            type="button"
            onClick={handleDelete}
            className="flex items-center gap-1 text-xs text-muted-foreground hover:text-destructive transition-colors"
          >
            <Trash2 size={12} />
            {t("models.delete")}
          </button>
        ) : (
          <button
            type="button"
            onClick={handleDownload}
            disabled={unavailableId !== undefined}
            aria-describedby={unavailableId}
            className="flex items-center gap-1 text-xs text-primary hover:text-primary/80 transition-colors font-medium disabled:opacity-40 disabled:cursor-not-allowed"
          >
            <Download size={12} />
            {t("models.download")}
          </button>
        )}
      </div>
    </div>
  );
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
