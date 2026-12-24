pub mod handler;

use crate::database::Database;
use crate::error::{AppError, StorageErrorCode};
use crate::settings::WatchFolderConfig;
use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use std::collections::{HashMap, HashSet};
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex as StdMutex};
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::Mutex;

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WatchFolderEvent {
    pub event_id: Option<String>,
    pub folder_path: String,
    pub file_path: String,
    pub file_name: String,
    pub status: String,
}

/// Hands a detected, finished file (folder, file) on to the app.
type Publisher = Arc<dyn Fn(&str, &Path) + Send + Sync>;

pub struct WatchFolderManager {
    watchers: Mutex<HashMap<String, RecommendedWatcher>>,
    /// Set by `init`. Holding this instead of the `AppHandle` keeps the folder
    /// registration free of the app runtime, so that tests can run it.
    publisher: Mutex<Option<Publisher>>,
}

impl Default for WatchFolderManager {
    fn default() -> Self {
        Self::new()
    }
}

impl WatchFolderManager {
    pub fn new() -> Self {
        Self {
            watchers: Mutex::new(HashMap::new()),
            publisher: Mutex::new(None),
        }
    }

    pub async fn init(&self, app: AppHandle, configs: &[WatchFolderConfig]) {
        let publisher: Publisher =
            Arc::new(move |folder: &str, path: &Path| publish_detected_file(&app, folder, path));
        *self.publisher.lock().await = Some(publisher);
        self.watch_configured(configs).await;
    }

    /// Watch every enabled folder. One that cannot be watched is logged and
    /// does not stop the others.
    async fn watch_configured(&self, configs: &[WatchFolderConfig]) {
        for config in configs {
            if config.enabled {
                if let Err(e) = self.add_folder(&config.path).await {
                    tracing::warn!("Failed to watch folder {}: {}", config.path, e);
                }
            }
        }
    }

    pub async fn add_folder(&self, folder_path: &str) -> Result<(), AppError> {
        let path = PathBuf::from(folder_path);
        check_watchable(&path)?;

        let publisher = self.publisher.lock().await.clone();
        let folder_str = folder_path.to_string();
        let pending_paths = Arc::new(StdMutex::new(HashSet::<PathBuf>::new()));

        let mut watcher = notify::recommended_watcher(move |res: Result<Event, notify::Error>| {
            if let Ok(event) = res {
                if is_file_arrival_event(&event.kind) {
                    for path in &event.paths {
                        if handler::is_audio_file(path) {
                            let is_new = pending_paths
                                .lock()
                                .map(|mut pending| pending.insert(path.clone()))
                                .unwrap_or(false);
                            if !is_new {
                                tracing::debug!(
                                    "Ignoring duplicate watch-folder create event: {:?}",
                                    path
                                );
                                continue;
                            }

                            tracing::info!("Watch folder detected new audio file: {:?}", path);

                            if let Some(ref publish) = publisher {
                                let publish = Arc::clone(publish);
                                let folder = folder_str.clone();
                                let detected_path = path.clone();
                                let pending_paths = Arc::clone(&pending_paths);
                                tauri::async_runtime::spawn(async move {
                                    match handler::wait_until_file_stable(&detected_path).await {
                                        Ok(true) => publish(&folder, &detected_path),
                                        Ok(false) => tracing::warn!(
                                            "Gave up on an unfinished watch folder file: {:?}",
                                            detected_path
                                        ),
                                        Err(error) => tracing::warn!(
                                            "Watch folder file disappeared or became unreadable: {:?}: {}",
                                            detected_path,
                                            error
                                        ),
                                    }
                                    if let Ok(mut pending) = pending_paths.lock() {
                                        pending.remove(&detected_path);
                                    }
                                });
                            } else if let Ok(mut pending) = pending_paths.lock() {
                                pending.remove(path);
                            }
                        }
                    }
                }
            }
        })
        .map_err(|e| AppError::StorageError {
            code: StorageErrorCode::IoError,
            message: format!("Failed to create file watcher: {}", e),
        })?;

        watcher
            .watch(&path, RecursiveMode::NonRecursive)
            .map_err(|e| AppError::StorageError {
                code: StorageErrorCode::IoError,
                message: format!("Failed to watch folder: {}", e),
            })?;

        self.watchers
            .lock()
            .await
            .insert(folder_path.to_string(), watcher);

        tracing::info!("Watching folder: {}", folder_path);
        Ok(())
    }

    pub async fn remove_folder(&self, folder_path: &str) -> Result<(), AppError> {
        self.watchers.lock().await.remove(folder_path);
        tracing::info!("Stopped watching folder: {}", folder_path);
        Ok(())
    }

    pub async fn list_watched(&self) -> Vec<String> {
        self.watchers.lock().await.keys().cloned().collect()
    }
}

/// Refuse a folder that cannot be watched, so that it is not listed as watched.
/// `notify` by itself accepts a file, and may accept a folder that the app is
/// not allowed to read.
fn check_watchable(path: &Path) -> Result<(), AppError> {
    let problem = match std::fs::metadata(path) {
        Err(error) if error.kind() == ErrorKind::NotFound => "does not exist".to_string(),
        Err(error) => format!("cannot be opened ({error})"),
        Ok(metadata) if !metadata.is_dir() => "is not a folder".to_string(),
        Ok(_) => match std::fs::read_dir(path) {
            Ok(_) => return Ok(()),
            Err(error) => format!("cannot be read ({error})"),
        },
    };
    Err(AppError::StorageError {
        code: StorageErrorCode::IoError,
        message: format!("Watch folder {problem}: {}", path.display()),
    })
}

fn is_file_arrival_event(kind: &EventKind) -> bool {
    matches!(
        kind,
        EventKind::Create(_) | EventKind::Modify(notify::event::ModifyKind::Name(_))
    )
}

fn publish_detected_file(app: &AppHandle, folder_path: &str, path: &Path) {
    let file_path = path.to_string_lossy().to_string();
    let file_name = path
        .file_name()
        .map(|name| name.to_string_lossy().to_string())
        .unwrap_or_default();

    let event_id = if let Some(db) = app.try_state::<Arc<Database>>() {
        match db.get() {
            Ok(conn) => match crate::database::recordings::insert_watch_event(
                &conn,
                folder_path,
                &file_path,
                &file_name,
            ) {
                Ok(id) => Some(id),
                Err(error) => {
                    tracing::error!(
                        "Failed to record watch folder event for {:?}: {}",
                        path,
                        error
                    );
                    None
                }
            },
            Err(error) => {
                tracing::error!("Failed to get DB connection for watch event: {}", error);
                None
            }
        }
    } else {
        None
    };

    let _ = app.emit(
        "watch:file-detected",
        WatchFolderEvent {
            event_id,
            folder_path: folder_path.to_string(),
            file_path,
            file_name,
            status: "detected".into(),
        },
    );
}

#[cfg(test)]
mod tests {
    use super::*;
    use notify::event::{CreateKind, DataChange, ModifyKind, RenameMode};

    fn configured(path: &Path, enabled: bool) -> WatchFolderConfig {
        WatchFolderConfig {
            path: path.to_string_lossy().into_owned(),
            model_id: None,
            language: None,
            enabled,
        }
    }

    #[tokio::test]
    async fn unwatchable_folders_are_left_out_and_the_rest_are_watched() {
        let dir = tempfile::tempdir().unwrap();
        let missing = dir.path().join("unplugged");
        let not_a_folder = dir.path().join("notes.txt");
        std::fs::write(&not_a_folder, b"x").unwrap();
        let inbox = dir.path().join("inbox");
        std::fs::create_dir(&inbox).unwrap();
        let switched_off = dir.path().join("switched off");
        std::fs::create_dir(&switched_off).unwrap();

        let manager = WatchFolderManager::new();
        manager
            .watch_configured(&[
                configured(&missing, true),
                configured(&not_a_folder, true),
                configured(&inbox, true),
                configured(&switched_off, false),
            ])
            .await;

        assert_eq!(
            manager.list_watched().await,
            [inbox.to_string_lossy().into_owned()]
        );
    }

    #[tokio::test]
    async fn adding_an_unwatchable_folder_says_why() {
        let dir = tempfile::tempdir().unwrap();
        let not_a_folder = dir.path().join("notes.txt");
        std::fs::write(&not_a_folder, b"x").unwrap();
        let manager = WatchFolderManager::new();

        for (path, reason) in [
            (dir.path().join("unplugged"), "does not exist"),
            (not_a_folder, "is not a folder"),
        ] {
            let error = manager
                .add_folder(&path.to_string_lossy())
                .await
                .expect_err("must be refused")
                .to_string();
            assert!(error.contains(reason), "{error}");
        }
        assert!(manager.list_watched().await.is_empty());
    }

    #[test]
    fn recognizes_created_and_renamed_files_as_arrivals() {
        assert!(is_file_arrival_event(&EventKind::Create(CreateKind::File)));
        assert!(is_file_arrival_event(&EventKind::Modify(ModifyKind::Name(
            RenameMode::To
        ))));
        assert!(!is_file_arrival_event(&EventKind::Modify(
            ModifyKind::Data(DataChange::Content)
        )));
        assert!(!is_file_arrival_event(&EventKind::Remove(
            notify::event::RemoveKind::File
        )));
    }
}
