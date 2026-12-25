import { useCallback, useEffect, useId, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { FolderOpen, Plus, Trash2, Eye, EyeOff } from "lucide-react";
import { toast } from "sonner";
import { useTranslation } from "react-i18next";
import { useSettingsStore } from "@/stores/settingsStore";
import { useModelStore } from "@/stores/modelStore";
import { TRANSCRIPTION_LANGUAGES } from "@/constants/transcriptionLanguages";
import { formatError } from "@/lib/formatError";
import { PlatformNotice } from "@/components/common/PlatformNotice";
import { useUnavailableReason } from "@/hooks/useUnavailableReason";
import type { WatchFolderConfig } from "@/lib/types";

/**
 * How long a folder has to be missing from the backend's list before that is
 * said: at startup the folders are registered in the background.
 */
const RECHECK_MS = 2000;

/**
 * Changes run one at a time, across remounts too: each one reads the saved list
 * only when the one before it has finished, so none writes over another.
 */
let lastChange: Promise<void> = Promise.resolve();

function queueChange(change: (folders: WatchFolderConfig[]) => Promise<void>): Promise<void> {
  lastChange = lastChange
    .then(() => change(useSettingsStore.getState().settings?.watchFolders ?? []))
    .catch((error) => console.error("Watch folder change failed:", error));
  return lastChange;
}

/** Those of `paths` that the backend is not watching; none when it cannot say. */
async function findUnwatched(paths: string[]): Promise<string[]> {
  try {
    const watched = new Set(await invoke<string[]>("list_watch_folders"));
    return paths.filter((path) => !watched.has(path));
  } catch {
    return [];
  }
}

export function WatchFolderSettings() {
  const { t } = useTranslation();
  const unavailable = useUnavailableReason("watchFolders");
  const noticeId = useId();
  const ruledOutBy = unavailable ? noticeId : undefined;
  const { settings, updateSettings } = useSettingsStore();
  const { models, loadModels } = useModelStore();
  const watchFolders = useMemo(() => settings?.watchFolders ?? [], [settings?.watchFolders]);
  const downloadedModels = useMemo(() => models.filter((model) => model.isDownloaded), [models]);
  /** Enabled folders the backend is not watching. */
  const [unwatched, setUnwatched] = useState<string[]>([]);
  /** Counts finished additions, removals and toggles: each is checked. */
  const [changes, setChanges] = useState(0);
  // A string, so that the check runs when the enabled folders change and not
  // for every new settings object.
  const enabledPaths = JSON.stringify(
    watchFolders.filter((folder) => folder.enabled).map((folder) => folder.path)
  );

  useEffect(() => {
    if (models.length === 0) void loadModels();
  }, [loadModels, models.length]);

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const paths = JSON.parse(enabledPaths) as string[];
    void findUnwatched(paths).then((missing) => {
      if (cancelled) return;
      // A folder that is watched now loses its note at once. A new one gets it
      // only if it is still missing a little later.
      setUnwatched((shown) => shown.filter((path) => missing.includes(path)));
      if (missing.length === 0) return;
      timer = setTimeout(() => {
        void findUnwatched(paths).then((stillMissing) => {
          if (!cancelled) setUnwatched(stillMissing);
        });
      }, RECHECK_MS);
    });
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [enabledPaths, changes]);

  /** Run a change in its turn, then look again at what is being watched. */
  const applyAndCheck = useCallback((change: (folders: WatchFolderConfig[]) => Promise<void>) => {
    void queueChange(change).then(() => setChanges((count) => count + 1));
  }, []);

  const addFolder = useCallback(async () => {
    const selected = await open({ directory: true, multiple: false });
    if (typeof selected !== "string") return;

    const path = trimTrailingSeparators(selected);
    applyAndCheck(async (folders) => {
      const pathKey = normalizedPathKey(path);
      if (folders.some((folder) => normalizedPathKey(folder.path) === pathKey)) {
        toast.error(t("watch_folders.duplicate"));
        return;
      }

      const newFolder: WatchFolderConfig = {
        path,
        enabled: true,
      };

      // Start watching the folder in the backend
      let nativeStarted = false;
      try {
        await invoke("add_watch_folder", { folderPath: path });
        nativeStarted = true;
        await updateSettings({ watchFolders: [...folders, newFolder] });
      } catch (err) {
        if (nativeStarted) {
          await invoke("remove_watch_folder", { folderPath: path }).catch((rollbackError) => {
            console.error("Failed to roll back watch folder:", rollbackError);
          });
        }
        console.error("Failed to add watch folder:", err);
        toast.error(t("watch_folders.watch_failed", { error: formatError(err) }));
      }
    });
  }, [applyAndCheck, updateSettings, t]);

  const removeFolder = useCallback(
    (path: string) => {
      applyAndCheck(async (folders) => {
        if (!folders.some((folder) => folder.path === path)) return;

        let nativeStopped = false;
        try {
          await invoke("remove_watch_folder", { folderPath: path });
          nativeStopped = true;
          await updateSettings({ watchFolders: folders.filter((folder) => folder.path !== path) });
        } catch (err) {
          if (nativeStopped) {
            await invoke("add_watch_folder", { folderPath: path }).catch((rollbackError) => {
              console.error("Failed to restore watch folder after save error:", rollbackError);
            });
          }
          console.error("Failed to remove watch folder:", err);
          toast.error(t("watch_folders.stop_failed", { error: formatError(err) }));
        }
      });
    },
    [applyAndCheck, updateSettings, t]
  );

  /** `enabled` is what the clicked button offered, so a double click stays one change. */
  const setFolderEnabled = useCallback(
    (path: string, enabled: boolean) => {
      applyAndCheck(async (folders) => {
        const current = folders.find((folder) => folder.path === path);
        if (!current || current.enabled === enabled) return;

        let nativeChanged = false;
        try {
          await invoke(enabled ? "add_watch_folder" : "remove_watch_folder", { folderPath: path });
          nativeChanged = true;
          await updateSettings({
            watchFolders: folders.map((f) => (f.path === path ? { ...f, enabled } : f)),
          });
        } catch (err) {
          if (nativeChanged) {
            const rollbackCommand = enabled ? "remove_watch_folder" : "add_watch_folder";
            await invoke(rollbackCommand, { folderPath: path }).catch((rollbackError) => {
              console.error("Failed to roll back watch folder toggle:", rollbackError);
            });
          }
          console.error("Failed to toggle watch folder:", err);
          toast.error(t("watch_folders.update_failed", { error: formatError(err) }));
        }
      });
    },
    [applyAndCheck, updateSettings, t]
  );

  const changeFolder = useCallback(
    (path: string, changes: Partial<WatchFolderConfig>, failureKey: string) => {
      queueChange(async (folders) => {
        if (!folders.some((folder) => folder.path === path)) return;
        try {
          await updateSettings({
            watchFolders: folders.map((f) => (f.path === path ? { ...f, ...changes } : f)),
          });
        } catch (error) {
          toast.error(t(failureKey, { error: formatError(error) }));
        }
      });
    },
    [updateSettings, t]
  );

  return (
    <section className="space-y-4">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <h3 className="text-sm font-semibold">{t("watch_folders.title")}</h3>
          <p className="text-xs text-muted-foreground">{t("watch_folders.description")}</p>
        </div>
        <button
          onClick={addFolder}
          disabled={!!unavailable}
          aria-describedby={ruledOutBy}
          // The description beside it wraps; a button's label should not.
          className="flex flex-none items-center gap-1 whitespace-nowrap px-3 py-1.5 text-xs bg-primary text-primary-foreground rounded-md hover:opacity-90 transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
        >
          <Plus size={14} />
          {t("watch_folders.add")}
        </button>
      </div>

      {unavailable && <PlatformNotice id={noticeId} reason={unavailable} />}

      {watchFolders.length === 0 ? (
        <div className="flex flex-col items-center py-8 text-muted-foreground">
          <FolderOpen size={32} className="mb-2 opacity-50" />
          <p className="text-sm">{t("watch_folders.empty")}</p>
          {!unavailable && <p className="text-xs mt-1">{t("watch_folders.empty_hint")}</p>}
        </div>
      ) : (
        <div className="space-y-3">
          {watchFolders.map((folder) => (
            <div
              key={folder.path}
              data-testid="watch-folder"
              className={`p-3 rounded-md border transition-colors ${
                folder.enabled
                  ? "border-border bg-background"
                  : "border-border/50 bg-muted/50 opacity-60"
              }`}
            >
              <div className="flex items-center justify-between mb-2">
                <div className="flex items-center gap-2 min-w-0 flex-1">
                  <FolderOpen size={14} className="text-muted-foreground shrink-0" />
                  <span className="text-sm truncate" title={folder.path}>
                    {folder.path}
                  </span>
                </div>
                <div className="flex items-center gap-1 shrink-0">
                  <button
                    onClick={() => setFolderEnabled(folder.path, !folder.enabled)}
                    // Switching one on is adding it again; it can still be switched off.
                    disabled={!!unavailable && !folder.enabled}
                    aria-describedby={folder.enabled ? undefined : ruledOutBy}
                    className="p-1.5 rounded hover:bg-accent transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
                    title={folder.enabled ? t("watch_folders.disable") : t("watch_folders.enable")}
                  >
                    {folder.enabled ? <Eye size={14} /> : <EyeOff size={14} />}
                  </button>
                  <button
                    onClick={() => removeFolder(folder.path)}
                    className="p-1.5 rounded hover:bg-destructive/10 text-destructive transition-colors"
                    title={t("watch_folders.remove")}
                  >
                    <Trash2 size={14} />
                  </button>
                </div>
              </div>

              {folder.enabled && unwatched.includes(folder.path) && (
                <p className="text-xs text-amber-700 dark:text-amber-400">
                  <span className="font-medium">{t("watch_folders.not_watching")}</span>
                  {": "}
                  <span>{t("watch_folders.not_watching_hint")}</span>
                </p>
              )}

              {folder.enabled && (
                <div className="flex gap-2 mt-2">
                  <label className="flex-1 space-y-1 text-xs text-muted-foreground">
                    <span>{t("watch_folders.language")}</span>
                    <select
                      aria-label={t("watch_folders.language_for", { path: folder.path })}
                      value={folder.language ?? "auto"}
                      onChange={(e) =>
                        changeFolder(
                          folder.path,
                          { language: e.target.value === "auto" ? undefined : e.target.value },
                          "watch_folders.language_save_failed"
                        )
                      }
                      disabled={!!unavailable}
                      aria-describedby={ruledOutBy}
                      className="w-full px-2 py-1 text-xs text-foreground border border-border rounded bg-background focus:outline-none focus:ring-1 focus:ring-ring disabled:opacity-50"
                    >
                      {folder.language &&
                        !TRANSCRIPTION_LANGUAGES.some(
                          (language) => language.value === folder.language
                        ) && (
                          <option value={folder.language} disabled>
                            {t("watch_folders.custom_value", { value: folder.language })}
                          </option>
                        )}
                      {TRANSCRIPTION_LANGUAGES.map((language) => (
                        <option key={language.value} value={language.value}>
                          {t(language.nameKey)}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="flex-1 space-y-1 text-xs text-muted-foreground">
                    <span>{t("watch_folders.model")}</span>
                    <select
                      aria-label={t("watch_folders.model_for", { path: folder.path })}
                      value={folder.modelId ?? ""}
                      onChange={(e) =>
                        changeFolder(
                          folder.path,
                          { modelId: e.target.value || undefined },
                          "watch_folders.model_save_failed"
                        )
                      }
                      disabled={!!unavailable}
                      aria-describedby={ruledOutBy}
                      className="w-full px-2 py-1 text-xs text-foreground border border-border rounded bg-background focus:outline-none focus:ring-1 focus:ring-ring disabled:opacity-50"
                    >
                      <option value="">{t("watch_folders.default_model")}</option>
                      {folder.modelId &&
                        !downloadedModels.some((model) => model.id === folder.modelId) && (
                          <option value={folder.modelId} disabled>
                            {t("watch_folders.unavailable_value", { value: folder.modelId })}
                          </option>
                        )}
                      {downloadedModels.map((model) => (
                        <option key={model.id} value={model.id}>
                          {model.displayName}
                          {model.isDefault ? t("watch_folders.default_suffix") : ""}
                        </option>
                      ))}
                    </select>
                    {folder.modelId &&
                      !downloadedModels.some((model) => model.id === folder.modelId) && (
                        <p className="text-xs text-amber-700 dark:text-amber-400 mt-1">
                          {t("watch_folders.model_unavailable_warning")}
                        </p>
                      )}
                  </label>
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

function trimTrailingSeparators(path: string): string {
  if (path === "/" || /^[A-Za-z]:[\\/]$/.test(path)) return path;
  return path.replace(/[\\/]+$/, "");
}

function normalizedPathKey(path: string): string {
  return trimTrailingSeparators(path.trim()).replace(/\\/g, "/").toLowerCase();
}
