import { useState, useCallback, useRef, useEffect, useMemo, useId } from "react";
import { Link, useNavigate } from "react-router-dom";
import { Trans, useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { open } from "@tauri-apps/plugin-dialog";
import { Upload, FileAudio, AlertCircle, Loader2, Youtube } from "lucide-react";
import { useModelStore } from "@/stores/modelStore";
import { isFileJobActive, useTranscriptionJobStore } from "@/stores/transcriptionJobStore";
import { usePlatformStore, type PlatformOs } from "@/stores/platformStore";
import { PlatformNotice } from "@/components/common/PlatformNotice";
import { useUnavailableReason } from "@/hooks/useUnavailableReason";
import { TranscriptionSettings } from "./TranscriptionSettings";
import { DEFAULT_PARAMS, type TranscriptionParams } from "./transcriptionParams";

interface DropZoneProps {
  onTranscriptionStart?: (jobId: string, transcriptId: string) => void;
}

const ACCEPTED_EXTENSIONS = ["mp3", "wav", "m4a", "flac", "ogg", "oga"];

interface YouTubeImportStatus {
  available: boolean;
  ytDlp: {
    status: "available" | "notFound" | "outdated";
    version?: string;
    minimum?: string;
  };
  ffmpegAvailable: boolean;
}

function getExtension(filename: string): string {
  return filename.split(".").pop()?.toLowerCase() ?? "";
}

function isAccepted(filename: string): boolean {
  return ACCEPTED_EXTENSIONS.includes(getExtension(filename));
}

function isWma(filename: string): boolean {
  return getExtension(filename) === "wma";
}

/** Why YouTube import is not ready, with install help that fits the system. */
function youtubeDependencyMessage(
  t: TFunction,
  os: PlatformOs | null,
  status: YouTubeImportStatus | null,
  checkFailed: boolean
): string | null {
  if (checkFailed) return t("youtube.check_failed");
  if (status === null) return t("youtube.checking");
  if (status.available) return null;

  // Homebrew exists only on macOS; elsewhere no installer command is assumed.
  const withHint = (problem: string, elsewhere: string[] = []) =>
    [problem, ...(os === "macos" ? [t("youtube.brew_hint")] : elsewhere)].join(" ");

  if (status.ytDlp.status === "outdated") {
    const version = status.ytDlp.minimum ?? t("youtube.current_version");
    const update = status.ffmpegAvailable ? "youtube.update" : "youtube.update_and_ffmpeg";
    return withHint(t(update, { version }), [t("youtube.path_hint")]);
  }

  const ytDlpMissing = status.ytDlp.status === "notFound";
  const tools =
    ytDlpMissing && !status.ffmpegAvailable
      ? t("youtube.both_tools")
      : ytDlpMissing
        ? "yt-dlp"
        : "ffmpeg";
  return withHint(t("youtube.requires", { tools }));
}

export function DropZone({ onTranscriptionStart }: DropZoneProps) {
  const navigate = useNavigate();
  const { t } = useTranslation();
  const models = useModelStore((s) => s.models);
  const loadModels = useModelStore((s) => s.loadModels);
  const initEventListeners = useModelStore((s) => s.initEventListeners);

  const defaultModel = models.find((m) => m.isDefault && m.isDownloaded);
  const firstDownloaded = models.find((m) => m.isDownloaded);
  const initialModelId = defaultModel?.id ?? firstDownloaded?.id ?? "";

  const selectedFile = useTranscriptionJobStore((s) => s.selectedFile);
  const fileJob = useTranscriptionJobStore((s) => s.fileJob);
  const youtubeImport = useTranscriptionJobStore((s) => s.youtubeImport);
  const selectFile = useTranscriptionJobStore((s) => s.selectFile);
  const startFileJob = useTranscriptionJobStore((s) => s.startFileJob);
  const cancelFileJob = useTranscriptionJobStore((s) => s.cancelFileJob);
  const importYouTube = useTranscriptionJobStore((s) => s.importYouTube);

  const os = usePlatformStore((s) => s.os);
  const unavailable = useUnavailableReason("transcription");
  const noticeId = useId();
  /** Ties a control this build cannot serve to the notice that says why. */
  const ruledOutBy = unavailable ? noticeId : undefined;

  const [isDragging, setIsDragging] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);
  const [params, setParams] = useState<TranscriptionParams>(DEFAULT_PARAMS);
  const [selectedModelId, setSelectedModelId] = useState(initialModelId);

  // Keep the link of an import that is still running or has failed.
  const [youtubeUrl, setYoutubeUrl] = useState(() => {
    const current = useTranscriptionJobStore.getState().youtubeImport;
    return current && current.status !== "done" ? current.url : "";
  });
  const [youtubeStatus, setYoutubeStatus] = useState<YouTubeImportStatus | null>(null);
  const [youtubeStatusError, setYoutubeStatusError] = useState(false);

  const dragCounter = useRef(0);

  useEffect(() => {
    initEventListeners();
    loadModels();
    invoke<YouTubeImportStatus>("check_youtube_import_status")
      .then(setYoutubeStatus)
      .catch(() => setYoutubeStatusError(true));
  }, [initEventListeners, loadModels]);

  // Keep selectedModelId in sync if models load after mount
  useEffect(() => {
    if (!selectedModelId) {
      const def = models.find((m) => m.isDefault && m.isDownloaded);
      const first = models.find((m) => m.isDownloaded);
      const id = def?.id ?? first?.id ?? "";
      if (id) setSelectedModelId(id);
    }
  }, [models, selectedModelId]);

  useEffect(() => useTranscriptionJobStore.getState().attachView(), []);

  // Open the transcript of a job that finishes while this page is shown. One
  // that finished while it was closed was announced by a toast instead.
  useEffect(() => {
    if (fileJob?.status !== "complete" || !fileJob.watched) return;
    useTranscriptionJobStore.getState().dismissFileJob();
    navigate(`/library/${fileJob.transcriptId}`);
  }, [fileJob, navigate]);

  const applyFile = useCallback(
    (path: string, name: string) => {
      // Read when a file arrives: the drag-and-drop listener stays registered.
      if (!usePlatformStore.getState().transcription) return;
      setFileError(null);
      if (isWma(name)) {
        setFileError(t("drop_zone.wma"));
        return;
      }
      if (!isAccepted(name)) {
        setFileError(
          t("drop_zone.unsupported", {
            extension: getExtension(name),
            accepted: ACCEPTED_EXTENSIONS.join(", "),
          })
        );
        return;
      }
      selectFile({ path, name });
    },
    [selectFile, t]
  );

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | null = null;
    getCurrentWebview()
      .onDragDropEvent((event) => {
        if (event.payload.type === "enter") {
          setIsDragging(true);
        } else if (event.payload.type === "leave") {
          setIsDragging(false);
        } else if (event.payload.type === "drop") {
          setIsDragging(false);
          dragCounter.current = 0;
          const path = event.payload.paths[0];
          if (path) {
            const name = path.split(/[\\/]/).pop() ?? path;
            applyFile(path, name);
          }
        }
      })
      .then((dispose) => {
        if (disposed) dispose();
        else unlisten = dispose;
      })
      .catch(() => {
        // Browser-only development/test environments use the React fallback.
      });

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [applyFile]);

  const handleDragEnter = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    dragCounter.current += 1;
    setIsDragging(true);
  }, []);

  const handleDragLeave = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    dragCounter.current -= 1;
    if (dragCounter.current === 0) setIsDragging(false);
  }, []);

  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
  }, []);

  const handleDrop = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
      dragCounter.current = 0;
      setIsDragging(false);

      const file = e.dataTransfer.files[0];
      if (!file) return;
      const path = (file as unknown as { path?: string }).path;
      if (path) applyFile(path, file.name);
    },
    [applyFile]
  );

  async function handleClick() {
    if (unavailable) return;
    const result = await open({
      multiple: false,
      filters: [
        {
          name: t("drop_zone.audio_files"),
          extensions: ACCEPTED_EXTENSIONS,
        },
      ],
    });
    if (!result) return;
    const path = result as string;
    const name = path.split(/[\\/]/).pop() ?? path;
    applyFile(path, name);
  }

  async function handleTranscribe() {
    if (!selectedFile || !selectedModelId) return;
    const started = await startFileJob(selectedModelId, params);
    if (started) onTranscriptionStart?.(started.jobId, started.transcriptId);
  }

  async function handleYoutubeImport() {
    // Without the engine the downloaded audio could be neither found nor used.
    if (unavailable) return;
    const trimmed = youtubeUrl.trim();
    if (!trimmed || youtubeStatus?.available !== true) return;
    // The store selects the downloaded audio, even if this page has closed.
    if (await importYouTube(trimmed)) {
      setFileError(null);
      setYoutubeUrl("");
    }
  }

  const downloadedModels = useMemo(() => models.filter((m) => m.isDownloaded), [models]);
  const noModels = downloadedModels.length === 0;
  // Installing tools would not help where the import is ruled out.
  const youtubeUnavailableMessage = unavailable
    ? null
    : youtubeDependencyMessage(t, os, youtubeStatus, youtubeStatusError);
  const isImportingYt = youtubeImport?.status === "importing";
  const ytError = youtubeImport?.status === "error" ? youtubeImport.error : null;
  const isTranscribing = isFileJobActive(fileJob);
  const transcribeError = fileJob?.rejectedBusy
    ? t("transcription_jobs.busy")
    : (fileJob?.error ?? (fileJob?.status === "cancelled" ? t("transcription.cancelled") : null));

  return (
    <div className="flex flex-col h-full overflow-auto">
      <div className="sticky top-0 bg-background border-b border-border px-6 py-4 pt-10">
        <h1 className="text-lg font-semibold">{t("drop_zone.title")}</h1>
        <p className="text-xs text-muted-foreground mt-0.5">{t("drop_zone.subtitle")}</p>
      </div>

      <div className="flex-1 px-6 py-6 flex flex-col gap-6 max-w-2xl">
        {unavailable && <PlatformNotice id={noticeId} reason={unavailable} />}

        {/* Drop area */}
        <div
          role="button"
          tabIndex={0}
          aria-disabled={unavailable ? true : undefined}
          aria-describedby={ruledOutBy}
          onClick={handleClick}
          onKeyDown={(e) => e.key === "Enter" && handleClick()}
          onDragEnter={handleDragEnter}
          onDragLeave={handleDragLeave}
          onDragOver={handleDragOver}
          onDrop={handleDrop}
          className={[
            "rounded-xl border-2 border-dashed transition-colors select-none",
            "flex flex-col items-center justify-center gap-3 py-12 px-6",
            unavailable
              ? "border-border cursor-not-allowed opacity-60"
              : isDragging
                ? "border-primary bg-primary/5 cursor-pointer"
                : "border-border hover:border-primary/50 hover:bg-accent/30 cursor-pointer",
          ].join(" ")}
        >
          {selectedFile ? (
            <>
              <FileAudio size={36} strokeWidth={1} className="text-primary" />
              <div className="text-center">
                <p className="text-sm font-medium text-foreground">{selectedFile.name}</p>
                {!unavailable && (
                  <p className="text-xs text-muted-foreground mt-0.5">
                    {t("drop_zone.change_file")}
                  </p>
                )}
              </div>
            </>
          ) : (
            <>
              <Upload size={36} strokeWidth={1} className="text-muted-foreground" />
              <div className="text-center">
                <p className="text-sm text-muted-foreground">
                  <Trans
                    i18nKey="drop_zone.drop_here"
                    components={{ browse: <span className="text-primary font-medium" /> }}
                  />
                </p>
                <p className="text-xs text-muted-foreground mt-1">MP3, WAV, M4A, FLAC, OGG, OGA</p>
              </div>
            </>
          )}
        </div>

        {/* File error */}
        {fileError && (
          <div className="flex items-start gap-2 rounded-md bg-destructive/10 border border-destructive/20 px-3 py-2 text-sm text-destructive">
            <AlertCircle size={14} className="mt-0.5 flex-none" />
            <span>{fileError}</span>
          </div>
        )}

        {/* YouTube import */}
        <div className="rounded-lg border border-border p-4 space-y-2">
          <p className="text-xs font-medium text-muted-foreground flex items-center gap-1.5">
            <Youtube size={13} />
            {t("youtube.title")}
          </p>
          <div className="flex gap-2">
            <input
              type="text"
              value={youtubeUrl}
              onChange={(e) => setYoutubeUrl(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && handleYoutubeImport()}
              placeholder="https://youtube.com/watch?v=..."
              disabled={!!unavailable || isImportingYt || youtubeStatus?.available !== true}
              aria-describedby={ruledOutBy}
              className="flex-1 rounded-md border border-input bg-background px-3 py-1.5 text-sm placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring disabled:opacity-50"
            />
            <button
              type="button"
              disabled={
                !!unavailable ||
                !youtubeUrl.trim() ||
                isImportingYt ||
                youtubeStatus?.available !== true
              }
              aria-describedby={ruledOutBy}
              onClick={handleYoutubeImport}
              className="rounded-md px-3 py-1.5 text-xs font-medium bg-primary text-primary-foreground hover:bg-primary/90 disabled:opacity-40 disabled:cursor-not-allowed transition-colors inline-flex items-center gap-1.5"
            >
              {isImportingYt ? (
                <>
                  <Loader2 size={11} className="animate-spin" />
                  {t("youtube.importing")}
                </>
              ) : (
                t("youtube.import")
              )}
            </button>
          </div>
          {youtubeUnavailableMessage && (
            <p className="text-xs text-muted-foreground">{youtubeUnavailableMessage}</p>
          )}
          {ytError && (
            <div className="flex items-start gap-2 rounded-md bg-destructive/10 border border-destructive/20 px-3 py-1.5 text-xs text-destructive">
              <AlertCircle size={12} className="mt-0.5 flex-none" />
              <span>{ytError}</span>
            </div>
          )}
        </div>

        {/* Settings */}
        {!noModels && (
          <div className="rounded-lg border border-border p-4 space-y-1">
            <p className="text-xs font-medium text-muted-foreground mb-3">{t("settings.title")}</p>
            <TranscriptionSettings
              params={params}
              onChange={setParams}
              models={models}
              selectedModelId={selectedModelId}
              onModelChange={setSelectedModelId}
            />
          </div>
        )}

        {noModels && !unavailable && (
          <div className="rounded-md bg-accent/50 border border-border px-3 py-2 text-sm text-muted-foreground">
            <Trans
              i18nKey="drop_zone.no_models"
              components={{
                models: <Link to="/models" className="text-primary underline underline-offset-2" />,
              }}
            />
          </div>
        )}

        {/* Transcription error */}
        {transcribeError && (
          <div className="flex items-start gap-2 rounded-md bg-destructive/10 border border-destructive/20 px-3 py-2 text-sm text-destructive">
            <AlertCircle size={14} className="mt-0.5 flex-none" />
            <span>{transcribeError}</span>
          </div>
        )}

        {/* Progress */}
        {fileJob && isTranscribing && (
          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <span className="text-xs text-muted-foreground flex items-center gap-1.5">
                <Loader2 size={11} className="animate-spin" />
                {fileJob.cancelRequested
                  ? t("transcription_jobs.cancelling")
                  : t("transcription.in_progress")}
              </span>
              <span className="flex items-center gap-3">
                <span className="text-xs text-muted-foreground">
                  {(Math.min(fileJob.progress, 1) * 100).toFixed(0)}%
                </span>
                {fileJob.jobId && (
                  <button
                    type="button"
                    onClick={() => void cancelFileJob()}
                    disabled={fileJob.cancelRequested}
                    className="text-xs font-medium text-muted-foreground underline underline-offset-2 hover:text-foreground disabled:opacity-40 disabled:cursor-not-allowed"
                  >
                    {t("common.cancel")}
                  </button>
                )}
              </span>
            </div>
            <div className="bg-primary/20 rounded-full h-1">
              <div
                className="bg-primary h-1 rounded-full transition-all"
                style={{ width: `${Math.min(fileJob.progress, 1) * 100}%` }}
              />
            </div>
          </div>
        )}

        {/* Transcribe button */}
        <button
          type="button"
          disabled={
            !selectedFile || !selectedModelId || isTranscribing || noModels || !!unavailable
          }
          aria-describedby={ruledOutBy}
          onClick={handleTranscribe}
          className={[
            "w-full rounded-lg px-4 py-2.5 text-sm font-medium transition-colors",
            "bg-primary text-primary-foreground",
            "hover:bg-primary/90 disabled:opacity-40 disabled:cursor-not-allowed",
          ].join(" ")}
        >
          {t(isTranscribing ? "transcription.in_progress" : "transcript.transcribe")}
        </button>
      </div>
    </div>
  );
}
