//! Translation-model registry + download-on-demand commands.
//!
//! Unlike Whisper models (a single `.bin`), the NLLB CTranslate2 model is a
//! *directory* of files (`model.bin`, `config.json`, tokenizer, vocabulary…),
//! so the downloader fetches each required file into `models_dir/<model_id>/`.
//! It mirrors `ModelManager`'s HTTP + `NetworkGuard` + progress-event pattern
//! (see `models/manager.rs::run_download`), emitting `translation-model:*`
//! events instead of `model:*`.
//!
//! CPU int8 only — NEVER enable Metal/GPU here (Intel x86_64 aborts on Metal).

use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tauri::{command, AppHandle, Emitter, Manager, State};

use crate::database::Database;
use crate::database::{segments, translations};
use crate::error::{AppError, ModelErrorCode, StorageErrorCode};
use crate::models::manager::{
    stalled_error, ModelManager, ProgressThrottle, DOWNLOAD_IDLE_TIMEOUT,
};
use crate::network::guard::NetworkGuard;
use crate::translation::manager::TranslationEngineManager;
use crate::translation::{languages, model};

/// Files that make up a functioning NLLB CTranslate2 model directory. The
/// download URL stored in the DB is the HuggingFace repo `resolve/main` base;
/// each file is fetched as `<base>/<file>`.
const MODEL_FILES: &[&str] = &[
    "config.json",
    "generation_config.json",
    "model.bin",
    "sentencepiece.bpe.model",
    "shared_vocabulary.json",
    "special_tokens_map.json",
    "tokenizer.json",
    "tokenizer_config.json",
];

// ─── Response + event payloads ──────────────────────────────────────────────

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TranslationModelInfo {
    pub id: String,
    pub display_name: String,
    pub file_size_mb: i64,
    pub is_downloaded: bool,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct DownloadProgressEvent {
    model_id: String,
    bytes_downloaded: u64,
    total_bytes: u64,
    percentage: f32,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct DownloadCompleteEvent {
    model_id: String,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct DownloadErrorEvent {
    model_id: String,
    error: String,
}

// ─── One download at a time ─────────────────────────────────────────────────

/// Every translation-model download writes the same files, so only one may run.
struct DownloadSlot(AtomicBool);

/// Holds the slot until dropped.
struct SlotPermit<'a>(&'a AtomicBool);

impl Drop for SlotPermit<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

impl DownloadSlot {
    const fn new() -> Self {
        Self(AtomicBool::new(false))
    }

    fn claim(&self) -> Result<SlotPermit<'_>, AppError> {
        self.0
            .compare_exchange(false, true, Ordering::Acquire, Ordering::Relaxed)
            .map(|_| SlotPermit(&self.0))
            .map_err(|_| AppError::ModelError {
                code: ModelErrorCode::DownloadFailed,
                message: "A translation model download is already in progress".into(),
            })
    }
}

static DOWNLOAD_SLOT: DownloadSlot = DownloadSlot::new();

// ─── Commands ───────────────────────────────────────────────────────────────

#[command]
pub async fn list_translation_models(
    db: State<'_, Arc<Database>>,
    model_manager: State<'_, Arc<ModelManager>>,
) -> Result<Vec<TranslationModelInfo>, AppError> {
    let conn = db.get()?;
    let mut stmt = conn
        .prepare("SELECT id, display_name, file_size_mb FROM translation_models ORDER BY id")
        .map_err(|e| AppError::StorageError {
            code: StorageErrorCode::DatabaseError,
            message: format!("prepare: {e}"),
        })?;
    let root = &model_manager.models_dir;
    let rows = stmt
        .query_map([], |row| {
            let id: String = row.get(0)?;
            let display_name: String = row.get(1)?;
            let file_size_mb: i64 = row.get(2)?;
            Ok((id, display_name, file_size_mb))
        })
        .map_err(|e| AppError::StorageError {
            code: StorageErrorCode::DatabaseError,
            message: format!("query: {e}"),
        })?;
    let mut out = Vec::new();
    for r in rows {
        let (id, display_name, file_size_mb) = r.map_err(|e| AppError::StorageError {
            code: StorageErrorCode::DatabaseError,
            message: format!("row: {e}"),
        })?;
        let is_downloaded = model::is_downloaded(root);
        out.push(TranslationModelInfo {
            id,
            display_name,
            file_size_mb,
            is_downloaded,
        });
    }
    Ok(out)
}

#[command]
pub async fn download_translation_model(
    model_id: String,
    app_handle: AppHandle,
    db: State<'_, Arc<Database>>,
    model_manager: State<'_, Arc<ModelManager>>,
    translation_manager: State<'_, Arc<TranslationEngineManager>>,
) -> Result<(), AppError> {
    // Do not download a large model that this platform cannot execute.
    translation_manager.ensure_supported()?;

    // Fetch the download base URL + estimated size from the registry.
    let (base_url, file_size_mb) = {
        let conn = db.get()?;
        conn.query_row(
            "SELECT download_url, file_size_mb FROM translation_models WHERE id = ?1",
            rusqlite::params![model_id],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?)),
        )
        .map_err(|_| AppError::ModelError {
            code: ModelErrorCode::NotFound,
            message: format!("Translation model '{}' not found in registry", model_id),
        })?
    };

    let models_dir = model_manager.models_dir.clone();
    let app_for_task = app_handle.clone();
    let model_id_event = model_id.clone();
    let guard = Arc::clone(app_handle.state::<Arc<NetworkGuard>>().inner());
    let slot = DOWNLOAD_SLOT.claim()?;

    // Fire-and-forget: progress reported via events, mirroring ModelManager.
    tokio::spawn(async move {
        let progress_app = app_for_task.clone();
        let progress = move |event| {
            let _ = progress_app.emit("translation-model:download-progress", event);
        };
        let result = run_translation_download(
            &guard,
            &models_dir,
            &base_url,
            file_size_mb.max(0) as u64,
            DOWNLOAD_IDLE_TIMEOUT,
            &progress,
        )
        .await;
        // Free the slot before reporting how the download ended.
        drop(slot);

        match result {
            Ok(()) => {
                let _ = app_for_task.emit(
                    "translation-model:download-complete",
                    DownloadCompleteEvent {
                        model_id: model_id_event,
                    },
                );
            }
            Err(e) => {
                let _ = app_for_task.emit(
                    "translation-model:download-error",
                    DownloadErrorEvent {
                        model_id: model_id_event,
                        error: e.to_string(),
                    },
                );
            }
        }
    });

    Ok(())
}

#[command]
pub async fn delete_translation_model(
    _model_id: String,
    model_manager: State<'_, Arc<ModelManager>>,
) -> Result<(), AppError> {
    let dir = model::model_dir(&model_manager.models_dir);
    if dir.exists() {
        std::fs::remove_dir_all(&dir).map_err(|e| AppError::StorageError {
            code: StorageErrorCode::DatabaseError,
            message: format!("delete model dir: {e}"),
        })?;
    }
    Ok(())
}

// ─── Download implementation ────────────────────────────────────────────────

/// The file a download is still writing. Dropping it removes it; once it has
/// been renamed into place there is nothing left to remove.
struct PartialFile(PathBuf);

impl Drop for PartialFile {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

/// Download every file in [`MODEL_FILES`] from `<base_url>/<file>` into
/// `models_root/<model_id>/`, reporting cumulative progress. Files are written
/// to `.partial` names and renamed on success; the dir is only considered
/// "downloaded" once `model.bin` exists (see `model::is_downloaded`), so
/// `model.bin` is fetched last. A failure removes only the file this download
/// had not finished, so an installed model survives it.
async fn run_translation_download(
    guard: &NetworkGuard,
    models_root: &Path,
    base_url: &str,
    file_size_mb: u64,
    idle: Duration,
    progress: &(dyn Fn(DownloadProgressEvent) + Send + Sync),
) -> Result<(), AppError> {
    let dir = model::model_dir(models_root);
    std::fs::create_dir_all(&dir).map_err(|e| AppError::ModelError {
        code: ModelErrorCode::DownloadFailed,
        message: format!("Failed to create model directory: {}", e),
    })?;

    // Estimated total (bytes) for percentage reporting; the model row size is a
    // close upper bound since model.bin dominates.
    let total_bytes = file_size_mb.saturating_mul(1024 * 1024);
    let mut bytes_downloaded: u64 = 0;
    let mut throttle = ProgressThrottle::default();
    let event = |bytes_downloaded, total_bytes, percentage| DownloadProgressEvent {
        model_id: model::NLLB_MODEL_ID.to_string(),
        bytes_downloaded,
        total_bytes,
        percentage,
    };

    let base = base_url.trim_end_matches('/');

    // model.bin last so is_downloaded() only flips true once everything is present.
    let mut files: Vec<&str> = MODEL_FILES
        .iter()
        .filter(|f| **f != "model.bin")
        .copied()
        .collect();
    files.push("model.bin");

    for file in files {
        let url = format!("{}/{}", base, file);
        let req = guard.client().get(&url);
        let mut response = tokio::time::timeout(idle, guard.request(req))
            .await
            .map_err(|_| stalled_error(file, idle))??;
        let status = response.status();
        if !status.is_success() {
            return Err(AppError::ModelError {
                code: ModelErrorCode::DownloadFailed,
                message: format!("HTTP {} downloading '{}'", status, file),
            });
        }

        let partial_path = dir.join(format!("{}.partial", file));
        let final_path = dir.join(file);

        let out_file = std::fs::File::create(&partial_path).map_err(|e| AppError::ModelError {
            code: ModelErrorCode::DownloadFailed,
            message: format!("Failed to open '{}': {}", file, e),
        })?;
        let partial = PartialFile(partial_path);
        let mut writer = std::io::BufWriter::new(out_file);

        while let Some(chunk) = tokio::time::timeout(idle, response.chunk())
            .await
            .map_err(|_| stalled_error(file, idle))?
            .map_err(|e| AppError::ModelError {
                code: ModelErrorCode::DownloadFailed,
                message: format!("Download stream error on '{}': {}", file, e),
            })?
        {
            writer.write_all(&chunk).map_err(|e| AppError::ModelError {
                code: ModelErrorCode::DownloadFailed,
                message: format!("Failed to write '{}': {}", file, e),
            })?;
            bytes_downloaded += chunk.len() as u64;
            if throttle.should_emit(Instant::now(), bytes_downloaded, total_bytes) {
                let percentage = if total_bytes > 0 {
                    (bytes_downloaded as f32 / total_bytes as f32).min(1.0)
                } else {
                    0.0
                };
                progress(event(bytes_downloaded, total_bytes, percentage));
            }
        }

        writer.flush().map_err(|e| AppError::ModelError {
            code: ModelErrorCode::DownloadFailed,
            message: format!("Failed to flush '{}': {}", file, e),
        })?;
        drop(writer);

        std::fs::rename(&partial.0, &final_path).map_err(|e| AppError::ModelError {
            code: ModelErrorCode::DownloadFailed,
            message: format!("Failed to finalize '{}': {}", file, e),
        })?;
    }

    // The estimate is now replaced by the real size.
    progress(event(bytes_downloaded, bytes_downloaded, 1.0));
    tracing::info!("Translation model downloaded to {:?}", dir);
    Ok(())
}

// ─── Offline translation commands ────────────────────────────────────────────

/// Translate every segment of a transcript into `target_lang` (a FLORES-200
/// code, e.g. "ben_Beng") using the offline NLLB engine, cache the results, and
/// return them. Loads the model lazily on first use.
#[command]
pub async fn translate_transcript(
    transcript_id: String,
    target_lang: String, // FLORES code e.g. "ben_Beng"
    app_handle: AppHandle,
    db: State<'_, Arc<Database>>,
    model_manager: State<'_, Arc<ModelManager>>,
    translation_manager: State<'_, Arc<TranslationEngineManager>>,
) -> Result<Vec<translations::TranslationRow>, AppError> {
    // Keep this command registered on every desktop target, but fail before
    // touching the model or database when the native NLLB runtime is absent.
    translation_manager.ensure_supported()?;

    if !languages::is_supported(&target_lang) {
        return Err(AppError::StorageError {
            code: StorageErrorCode::DatabaseError,
            message: format!("unsupported translation target language: {target_lang}"),
        });
    }

    let models_root = model_manager.models_dir.clone();
    if !model::is_downloaded(&models_root) {
        let _ = app_handle.emit("translation:model-missing", model::NLLB_MODEL_ID);
        return Err(AppError::StorageError {
            code: StorageErrorCode::DatabaseError,
            message: "translation model not downloaded".into(),
        });
    }

    // Load source segments + detected source language (mapped to FLORES-200).
    let (segs, source_flores) = {
        let conn = db.get()?;
        let segs = segments::get_by_transcript(&conn, &transcript_id)?;
        let lang: Option<String> = conn
            .query_row(
                "SELECT language FROM transcripts WHERE id = ?1",
                rusqlite::params![&transcript_id],
                |row| row.get(0),
            )
            .map_err(|e| AppError::StorageError {
                code: StorageErrorCode::DatabaseError,
                message: format!("load transcript language: {e}"),
            })?;
        let source_code = lang.as_deref().unwrap_or("en");
        let src = languages::to_flores(source_code)
            .ok_or_else(|| AppError::StorageError {
                code: StorageErrorCode::DatabaseError,
                message: format!("unsupported translation source language: {source_code}"),
            })?
            .to_string();
        (segs, src)
    };

    // Skip if source == target (no-op).
    if source_flores == target_lang {
        return Ok(Vec::new());
    }

    let texts: Vec<String> = segs.iter().map(|s| s.text.clone()).collect();
    let engine_manager = Arc::clone(translation_manager.inner());
    let source_for_job = source_flores.clone();
    let target_for_job = target_lang.clone();
    let translated = tauri::async_runtime::spawn_blocking(move || {
        engine_manager.ensure_loaded(&models_root)?;
        engine_manager.translate(&texts, &source_for_job, &target_for_job)
    })
    .await
    .map_err(|e| AppError::StorageError {
        code: StorageErrorCode::DatabaseError,
        message: format!("translation worker failed: {e}"),
    })??;

    let rows: Vec<(String, String)> = segs
        .iter()
        .zip(translated.iter())
        .map(|(s, t)| (s.id.clone(), t.clone()))
        .collect();

    {
        let conn = db.get()?;
        translations::insert_batch(
            &conn,
            &transcript_id,
            &target_lang,
            Some(&source_flores),
            &rows,
        )?;
    }

    let result = {
        let conn = db.get()?;
        translations::get_by_transcript_lang(&conn, &transcript_id, &target_lang)?
    };
    let _ = app_handle.emit("translation:complete", &transcript_id);
    Ok(result)
}

/// Return cached translations for a transcript in `target_lang`, if any.
#[command]
pub async fn get_translation(
    transcript_id: String,
    target_lang: String,
    db: State<'_, Arc<Database>>,
) -> Result<Vec<translations::TranslationRow>, AppError> {
    let conn = db.get()?;
    translations::get_by_transcript_lang(&conn, &transcript_id, &target_lang)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::database::migrations;
    use crate::models::manager::test_http::{ok, response, serve, Reply};
    use crate::settings::NetworkPolicy;
    use rusqlite::Connection;
    use std::path::Path;
    use std::sync::Mutex;

    /// Download from `url` into `root`; returns the result and the progress events.
    async fn download(
        root: &Path,
        url: &str,
        idle: Duration,
    ) -> (Result<(), AppError>, Vec<DownloadProgressEvent>) {
        // Local-only: these tests cannot reach the real network.
        let guard = NetworkGuard::new(NetworkPolicy::LocalOnly).unwrap();
        let events = Mutex::new(Vec::new());
        let progress = |event| events.lock().unwrap().push(event);
        let download = run_translation_download(&guard, root, url, 1, idle, &progress);
        let result = tokio::time::timeout(Duration::from_secs(10), download)
            .await
            .expect("the download hangs");
        (result, events.into_inner().unwrap())
    }

    /// An installed model, plus a partial file left by some other download.
    fn installed_model() -> (tempfile::TempDir, std::path::PathBuf) {
        let root = tempfile::tempdir().unwrap();
        let dir = model::model_dir(root.path());
        std::fs::create_dir_all(&dir).unwrap();
        for name in ["model.bin", "config.json", "tokenizer.json.partial"] {
            std::fs::write(dir.join(name), b"installed").unwrap();
        }
        (root, dir)
    }

    fn file_names(dir: &Path) -> Vec<String> {
        let mut names: Vec<String> = std::fs::read_dir(dir)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().into_string().unwrap())
            .collect();
        names.sort();
        names
    }

    #[test]
    fn second_translation_download_is_rejected() {
        let slot = DownloadSlot::new();
        let first = slot.claim().unwrap();

        let second = slot.claim().map(drop);
        let error = second.expect_err("one download at a time").to_string();
        assert!(error.contains("already in progress"), "{error}");

        drop(first);
        assert!(slot.claim().is_ok(), "free once the first download ends");
    }

    #[tokio::test]
    async fn translation_download_installs_every_file() {
        let server = serve((0..MODEL_FILES.len()).map(|_| ok(b"content")).collect()).await;
        let root = tempfile::tempdir().unwrap();

        let (result, events) = download(root.path(), &server.url, Duration::from_secs(60)).await;

        result.unwrap();
        let mut expected: Vec<&str> = MODEL_FILES.to_vec();
        expected.sort_unstable();
        assert_eq!(file_names(&model::model_dir(root.path())), expected);
        let last = events.last().expect("a final progress event");
        assert_eq!(last.percentage, 1.0);
        assert_eq!(last.bytes_downloaded, 7 * MODEL_FILES.len() as u64);
        assert_eq!(last.total_bytes, last.bytes_downloaded);
    }

    #[tokio::test]
    async fn failed_translation_download_keeps_the_installed_model() {
        // The connection drops while the second file is arriving.
        let server = serve(vec![
            ok(b"new config"),
            Reply::Send(response("200 OK", "", 100, b"only part")),
        ])
        .await;
        let (root, dir) = installed_model();

        let (result, _) = download(root.path(), &server.url, Duration::from_secs(60)).await;

        assert!(result.is_err());
        assert_eq!(std::fs::read(dir.join("model.bin")).unwrap(), b"installed");
        // Only this task's unfinished file is gone.
        assert_eq!(
            file_names(&dir),
            ["config.json", "model.bin", "tokenizer.json.partial"]
        );
    }

    #[tokio::test]
    async fn stalled_translation_download_times_out() {
        let server = serve(vec![Reply::Stall(response(
            "200 OK",
            "",
            100,
            b"only part",
        ))])
        .await;
        let (root, dir) = installed_model();

        let (result, _) = download(root.path(), &server.url, Duration::from_millis(300)).await;

        let error = result.expect_err("must time out").to_string();
        assert!(error.contains("stalled"), "{error}");
        assert_eq!(
            file_names(&dir),
            ["config.json", "model.bin", "tokenizer.json.partial"]
        );
    }

    #[test]
    fn v018_seeds_nllb_row() {
        let mut conn = Connection::open_in_memory().unwrap();
        migrations::run(&mut conn).unwrap();

        let (id, display_name, download_url, file_size_mb): (String, String, String, i64) = conn
            .query_row(
                "SELECT id, display_name, download_url, file_size_mb \
                 FROM translation_models WHERE id = 'nllb-200-distilled-600M-int8'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )
            .expect("seed row should exist");

        assert_eq!(id, "nllb-200-distilled-600M-int8");
        assert_eq!(display_name, "NLLB-200 Distilled 600M (int8)");
        assert!(
            download_url.starts_with("https://huggingface.co/"),
            "download_url should be a real HuggingFace URL, got {download_url:?}"
        );
        assert!(file_size_mb > 0, "file_size_mb should be positive");
    }

    #[test]
    fn v018_seed_is_idempotent() {
        // Running migrations is a no-op the second time; the INSERT OR IGNORE
        // must not produce a duplicate row.
        let mut conn = Connection::open_in_memory().unwrap();
        migrations::run(&mut conn).unwrap();
        migrations::run(&mut conn).unwrap();

        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM translation_models", [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 1, "exactly one translation model should be seeded");
    }
}
