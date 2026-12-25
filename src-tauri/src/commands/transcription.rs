use crate::audio::decode;
use crate::database::undo::{self, UndoManager};
use crate::database::{segments, transcripts, Database};
use crate::error::{AppError, StorageErrorCode};
use crate::models::{manager::ModelManager, registry::ModelInfo};
use crate::settings::{AccelerationBackend, AppSettings};
use crate::transcription::{engine::TranscriptionParams, pipeline::TranscriptionManager};
use rusqlite::{Connection, OptionalExtension};
use std::path::PathBuf;
use std::sync::Arc;
use tauri::{command, AppHandle, Manager, State};

/// Whether Whisper Metal inference is safe on this build target.
///
/// whisper.cpp Metal is supported only on Apple Silicon in WhisperDesk. Intel
/// Macs must use CPU inference to avoid native aborts and invalid output.
#[command]
pub fn is_metal_available() -> bool {
    cfg!(all(target_os = "macos", target_arch = "aarch64"))
}

/// What this build can do, so that the pages do not offer what is not in it.
#[derive(Debug, Clone, Copy, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlatformSupport {
    /// `macos`, `windows` or `linux`.
    pub os: &'static str,
    /// The whisper engine is built in.
    pub transcription: bool,
    /// The offline (NLLB) translation engine is built in.
    pub translation: bool,
    /// API keys can be stored.
    pub secure_storage: bool,
}

#[command]
pub fn get_platform_support() -> PlatformSupport {
    PlatformSupport {
        os: if cfg!(target_os = "macos") {
            "macos"
        } else if cfg!(target_os = "windows") {
            "windows"
        } else {
            "linux"
        },
        // Each condition is the one that gates the feature itself:
        // whisper-rs in `transcription::engine`, ct2rs in `translation` and
        // the Keychain in `keychain`.
        transcription: crate::transcription::engine::is_built_in(),
        translation: cfg!(target_os = "macos"),
        secure_storage: cfg!(target_os = "macos"),
    }
}

// ─── Response types ───────────────────────────────────────────────────────────

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Speaker {
    pub id: String,
    pub label: String,
    pub color: Option<String>,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptDetail {
    pub transcript: transcripts::TranscriptRow,
    pub segments: Vec<segments::SegmentRow>,
    pub speakers: Vec<Speaker>,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StartTranscriptionResult {
    pub job_id: String,
    pub transcript_id: String,
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptionPerformance {
    pub realtime_factor: f64,
    pub backend_used: String,
    pub wall_time_ms: i64,
    pub transcript_id: String,
}

fn load_transcription_performance(
    conn: &Connection,
    transcript_id: &str,
) -> Result<Option<TranscriptionPerformance>, AppError> {
    conn.query_row(
        "SELECT realtime_factor, backend, wall_time_ms, transcript_id
         FROM acceleration_stats
         WHERE transcript_id = ?1
         ORDER BY recorded_at DESC
         LIMIT 1",
        [transcript_id],
        |row| {
            Ok(TranscriptionPerformance {
                realtime_factor: row.get(0)?,
                backend_used: row.get(1)?,
                wall_time_ms: row.get(2)?,
                transcript_id: row.get(3)?,
            })
        },
    )
    .optional()
    .map_err(AppError::from)
}

// ─── Model commands ───────────────────────────────────────────────────────────

#[command]
pub async fn list_models(db: State<'_, Arc<Database>>) -> Result<Vec<ModelInfo>, AppError> {
    ModelManager::list_models(&db)
}

#[command]
pub async fn download_model(
    model_id: String,
    app_handle: AppHandle,
    db: State<'_, Arc<Database>>,
    model_manager: State<'_, Arc<ModelManager>>,
) -> Result<(), AppError> {
    // Fetch download metadata from DB
    let (download_url, sha256, file_size_mb) = {
        let conn = db.get()?;
        conn.query_row(
            "SELECT download_url, sha256, file_size_mb FROM whisper_models WHERE id = ?1",
            rusqlite::params![model_id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, Option<String>>(1)?,
                    row.get::<_, i64>(2)?,
                ))
            },
        )
        .map_err(|_| AppError::ModelError {
            code: crate::error::ModelErrorCode::NotFound,
            message: format!("Model '{}' not found in registry", model_id),
        })?
    };

    ModelManager::start_download(
        Arc::clone(&model_manager),
        model_id,
        download_url,
        sha256,
        file_size_mb as u64,
        app_handle,
        Arc::clone(&db),
    )
}

#[command]
pub async fn cancel_model_download(
    model_id: String,
    model_manager: State<'_, Arc<ModelManager>>,
) -> Result<(), AppError> {
    model_manager.cancel_download(&model_id).await
}

#[command]
pub async fn delete_model(
    model_id: String,
    db: State<'_, Arc<Database>>,
    model_manager: State<'_, Arc<ModelManager>>,
    transcription_manager: State<'_, Arc<TranscriptionManager>>,
) -> Result<(), AppError> {
    model_manager.delete_model(&model_id, &db, &transcription_manager)
}

#[command]
pub async fn set_default_model(
    model_id: String,
    db: State<'_, Arc<Database>>,
) -> Result<(), AppError> {
    ModelManager::set_default_model(&model_id, &db)
}

// ─── Transcription commands ───────────────────────────────────────────────────

#[command]
#[allow(clippy::too_many_arguments)]
pub async fn transcribe_file(
    audio_path: String,
    model_id: String,
    params: Option<TranscriptionParams>,
    existing_transcript_id: Option<String>,
    app_handle: AppHandle,
    db: State<'_, Arc<Database>>,
    transcription_manager: State<'_, Arc<TranscriptionManager>>,
    model_manager: State<'_, Arc<ModelManager>>,
    settings_state: State<'_, std::sync::Mutex<AppSettings>>,
) -> Result<StartTranscriptionResult, AppError> {
    let params = params.unwrap_or_default();

    let backend = settings_state
        .lock()
        .map(|s| s.acceleration_backend.clone())
        .unwrap_or(AccelerationBackend::Auto);

    let (job_id, transcript_id) = TranscriptionManager::start_transcription(
        Arc::clone(&transcription_manager),
        audio_path,
        model_id,
        params,
        backend,
        app_handle,
        Arc::clone(&db),
        Arc::clone(&model_manager),
        existing_transcript_id,
    )?;

    Ok(StartTranscriptionResult {
        job_id,
        transcript_id,
    })
}

#[command]
pub async fn get_transcription_performance(
    transcript_id: String,
    db: State<'_, Arc<Database>>,
) -> Result<Option<TranscriptionPerformance>, AppError> {
    let conn = db.get()?;
    load_transcription_performance(&conn, &transcript_id)
}

/// Cancel the running transcription. With `job_id`, only that job is cancelled.
/// Returns false when there was nothing (matching) to cancel.
#[command]
pub async fn cancel_transcription(
    job_id: Option<String>,
    transcription_manager: State<'_, Arc<TranscriptionManager>>,
) -> Result<bool, AppError> {
    Ok(transcription_manager.cancel(job_id.as_deref()))
}

fn transcript_not_found(id: &str) -> AppError {
    AppError::StorageError {
        code: StorageErrorCode::DatabaseError,
        message: format!("Transcript '{id}' not found"),
    }
}

fn audio_unavailable(message: String) -> AppError {
    AppError::StorageError {
        code: StorageErrorCode::IoError,
        message,
    }
}

/// The audio file stored for a transcript. An unknown transcript, one without
/// audio, a stored path that is not a file and a file that is not audio are each
/// refused: the webview chose the path.
fn transcript_audio_file(db: &Database, transcript_id: &str) -> Result<PathBuf, AppError> {
    // The database lock ends with this statement: a sleeping or network drive
    // can take seconds to answer the look at the file below.
    let transcript = transcripts::get_by_id(&*db.get()?, transcript_id)?
        .ok_or_else(|| transcript_not_found(transcript_id))?;
    let Some(path) = transcript.audio_path.filter(|path| !path.is_empty()) else {
        return Err(audio_unavailable(format!(
            "Transcript '{transcript_id}' has no audio file"
        )));
    };
    let path = PathBuf::from(path);
    if !path.is_file() {
        return Err(audio_unavailable(format!(
            "The audio file is missing or not a file: {}",
            path.display()
        )));
    }
    decode::ensure_supported_audio_file(&path)?;
    Ok(path)
}

// ─── Transcript query commands ────────────────────────────────────────────────

#[command]
pub async fn get_transcript(
    id: String,
    db: State<'_, Arc<Database>>,
) -> Result<TranscriptDetail, AppError> {
    let conn = db.get()?;
    load_transcript_detail(&conn, &id)
}

fn load_transcript_detail(conn: &Connection, id: &str) -> Result<TranscriptDetail, AppError> {
    let transcript = transcripts::get_by_id(conn, id)?.ok_or_else(|| transcript_not_found(id))?;

    let segs = segments::get_by_transcript(conn, id)?;

    // Query speakers for this transcript
    let mut stmt = conn
        .prepare(
            "SELECT id, label, color FROM speakers WHERE transcript_id = ?1 ORDER BY rowid ASC",
        )
        .map_err(|e| AppError::StorageError {
            code: crate::error::StorageErrorCode::DatabaseError,
            message: format!("Failed to query speakers: {}", e),
        })?;

    let speakers: Vec<Speaker> = stmt
        .query_map(rusqlite::params![id], |row| {
            Ok(Speaker {
                id: row.get(0)?,
                label: row.get(1)?,
                color: row.get(2)?,
            })
        })
        .map_err(|e| AppError::StorageError {
            code: crate::error::StorageErrorCode::DatabaseError,
            message: format!("Failed to map speakers: {}", e),
        })?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| AppError::StorageError {
            code: crate::error::StorageErrorCode::DatabaseError,
            message: format!("Failed to collect speakers: {}", e),
        })?;

    Ok(TranscriptDetail {
        transcript,
        segments: segs,
        speakers,
    })
}

/// Let the webview play the audio of one transcript wherever it is stored. The
/// asset protocol scope in tauri.conf.json covers only the app data and home
/// folders; this adds exactly the stored file to it, until the app quits.
#[command]
pub async fn allow_transcript_audio(
    transcript_id: String,
    app: AppHandle,
    db: State<'_, Arc<Database>>,
) -> Result<(), AppError> {
    let audio = transcript_audio_file(&db, &transcript_id)?;
    app.asset_protocol_scope()
        .allow_file(&audio)
        .map_err(|error| {
            audio_unavailable(format!("Could not allow access to the audio file: {error}"))
        })
}

#[command]
pub async fn list_transcripts(
    page: Option<u32>,
    page_size: Option<u32>,
    filter: Option<transcripts::ListFilter>,
    sort: Option<transcripts::ListSort>,
    db: State<'_, Arc<Database>>,
) -> Result<serde_json::Value, AppError> {
    let page = page.unwrap_or(0);
    let page_size = page_size.unwrap_or(50);
    let filter = filter.unwrap_or_default();
    let sort = sort.unwrap_or_default();

    let conn = db.get()?;
    let (rows, total) = transcripts::list_filtered(&conn, &filter, &sort, page, page_size)?;

    Ok(serde_json::json!({
        "items": rows,
        "total": total,
        "page": page,
        "pageSize": page_size,
    }))
}

/// Change a segment's text. Edits with the same `undo_group`, such as those of
/// one Replace All, are undone and redone as one step.
#[command]
pub async fn update_segment(
    segment_id: String,
    text: String,
    undo_group: Option<String>,
    db: State<'_, Arc<Database>>,
    undo_mgr: State<'_, UndoManager>,
) -> Result<(), AppError> {
    let mut conn = db.get()?;
    undo::edit_text(
        &mut conn,
        &undo_mgr,
        &segment_id,
        &text,
        undo_group.as_deref(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::database::migrations;
    use crate::transcription::engine::WhisperEngine;
    use crate::translation::manager::TranslationEngineManager;
    use std::sync::atomic::AtomicBool;

    #[test]
    fn metal_capability_matches_build_target() {
        assert_eq!(
            is_metal_available(),
            cfg!(all(target_os = "macos", target_arch = "aarch64"))
        );
    }

    #[test]
    fn platform_support_has_the_keys_the_frontend_reads() {
        let json = serde_json::to_value(get_platform_support()).unwrap();
        let mut keys: Vec<&str> = json
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        keys.sort_unstable();
        assert_eq!(
            keys,
            ["os", "secureStorage", "transcription", "translation"]
        );
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn windows_build_has_none_of_the_macos_features() {
        assert_eq!(
            serde_json::to_value(get_platform_support()).unwrap(),
            serde_json::json!({
                "os": "windows",
                "transcription": false,
                "translation": false,
                "secureStorage": false,
            })
        );
    }

    #[test]
    fn platform_flags_use_the_conditions_that_gate_the_features() {
        let support = get_platform_support();
        // whisper-rs in transcription/engine.rs, ct2rs in translation/mod.rs
        // and the keychain in keychain.rs.
        assert_eq!(support.transcription, cfg!(target_os = "macos"));
        assert_eq!(support.translation, cfg!(target_os = "macos"));
        assert_eq!(support.secure_storage, cfg!(target_os = "macos"));
        assert_eq!(support.os, std::env::consts::OS);
    }

    /// Ask the features themselves, so that a change to what gates one of them
    /// cannot leave this answer behind.
    #[test]
    fn platform_flags_agree_with_what_the_features_do() {
        let support = get_platform_support();

        // The engine gets as far as looking at the audio only where whisper is
        // built in.
        let model = tempfile::NamedTempFile::new().unwrap();
        let attempt = WhisperEngine::new(model.path(), AccelerationBackend::Cpu)
            .unwrap()
            .transcribe(
                &TranscriptionParams::default(),
                &[],
                |_| {},
                Arc::new(AtomicBool::new(false)),
            );
        assert_eq!(
            support.transcription,
            matches!(attempt, Err(AppError::AudioError { .. })),
            "{attempt:?}"
        );
        assert_eq!(
            support.translation,
            TranslationEngineManager::new().ensure_supported().is_ok()
        );
        assert_eq!(
            support.secure_storage,
            crate::keychain::get("whisperdesk-test", "absent").is_ok()
        );
    }

    #[test]
    fn loads_latest_performance_for_transcript() {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "foreign_keys", "ON").unwrap();
        migrations::run(&mut conn).unwrap();
        let transcript_id = transcripts::insert(
            &conn,
            &transcripts::NewTranscript {
                title: "Performance test".into(),
                duration_ms: None,
                language: None,
                model_id: None,
                source_type: None,
                source_url: None,
                audio_path: None,
            },
        )
        .unwrap();
        conn.execute(
            "INSERT INTO acceleration_stats
             (id, transcript_id, model_id, backend, audio_duration_ms, wall_time_ms, realtime_factor)
             VALUES ('stat-1', ?1, 'base', 'cpu', 6000, 3000, 2.0)",
            [&transcript_id],
        )
        .unwrap();

        let stats = load_transcription_performance(&conn, &transcript_id)
            .unwrap()
            .unwrap();
        assert_eq!(stats.transcript_id, transcript_id);
        assert_eq!(stats.backend_used, "cpu");
        assert_eq!(stats.wall_time_ms, 3000);
        assert_eq!(stats.realtime_factor, 2.0);
        assert!(load_transcription_performance(&conn, "missing")
            .unwrap()
            .is_none());
    }

    /// A database with one transcript whose stored audio path is `audio_path`.
    fn database_with_audio(audio_path: Option<&str>) -> (Database, String) {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "foreign_keys", "ON").unwrap();
        migrations::run(&mut conn).unwrap();
        let id = transcripts::insert(
            &conn,
            &transcripts::NewTranscript {
                title: "Talk".into(),
                duration_ms: None,
                language: None,
                model_id: None,
                source_type: None,
                source_url: None,
                audio_path: audio_path.map(str::to_string),
            },
        )
        .unwrap();
        (Database::new(conn), id)
    }

    /// Why no access is given to the audio of this transcript.
    fn audio_refusal(db: &Database, id: &str) -> String {
        match transcript_audio_file(db, id) {
            Ok(path) => panic!("access would be given to '{}'", path.display()),
            Err(error) => error.to_string(),
        }
    }

    #[test]
    fn stored_audio_file_of_a_transcript_can_be_allowed() {
        let folder = tempfile::tempdir().unwrap();
        let audio = folder.path().join("Gespräch [1].mp3");
        std::fs::write(&audio, b"audio").unwrap();
        let (db, id) = database_with_audio(audio.to_str());

        assert_eq!(transcript_audio_file(&db, &id).unwrap(), audio);
    }

    #[test]
    fn audio_of_an_unknown_transcript_is_refused() {
        let folder = tempfile::tempdir().unwrap();
        let audio = folder.path().join("talk.mp3");
        std::fs::write(&audio, b"audio").unwrap();
        let (db, id) = database_with_audio(audio.to_str());

        assert!(audio_refusal(&db, "no-such-id").contains("Transcript 'no-such-id' not found"));

        // A transcript in the trash is not opened either.
        transcripts::soft_delete(&db.get().unwrap(), &id).unwrap();
        assert!(audio_refusal(&db, &id).contains("not found"));
    }

    #[test]
    fn transcript_without_audio_gets_no_access() {
        for audio_path in [None, Some("")] {
            let (db, id) = database_with_audio(audio_path);
            let refusal = audio_refusal(&db, &id);
            assert!(refusal.contains("has no audio file"), "{refusal}");
        }
    }

    #[test]
    fn missing_audio_file_gets_no_access() {
        let folder = tempfile::tempdir().unwrap();
        let (db, id) = database_with_audio(folder.path().join("gone.wav").to_str());

        let refusal = audio_refusal(&db, &id);

        assert!(refusal.contains("missing or not a file"), "{refusal}");
        assert!(refusal.contains("gone.wav"), "{refusal}");
    }

    #[test]
    fn folder_stored_as_audio_gets_no_access() {
        let folder = tempfile::tempdir().unwrap();
        let (db, id) = database_with_audio(folder.path().to_str());

        let refusal = audio_refusal(&db, &id);

        assert!(refusal.contains("missing or not a file"), "{refusal}");
    }

    /// The stored path was chosen by the webview, and access to it would last
    /// until the app quits.
    #[test]
    fn file_that_is_not_audio_gets_no_access() {
        let folder = tempfile::tempdir().unwrap();
        for name in ["id_rsa", "notes.txt"] {
            let secret = folder.path().join(name);
            std::fs::write(&secret, b"secret").unwrap();
            let (db, id) = database_with_audio(secret.to_str());

            let refusal = audio_refusal(&db, &id);

            assert!(refusal.contains("Unsupported audio format"), "{refusal}");
        }
    }

    /// Access is given to the file a link points to, whatever the link is named.
    /// Unix only: Windows lets few accounts create such a link.
    #[cfg(unix)]
    #[test]
    fn link_named_like_audio_to_another_file_gets_no_access() {
        let folder = tempfile::tempdir().unwrap();
        let secret = folder.path().join("id_rsa");
        std::fs::write(&secret, b"secret").unwrap();
        let link = folder.path().join("talk.wav");
        std::os::unix::fs::symlink(&secret, &link).unwrap();
        let (db, id) = database_with_audio(link.to_str());

        let refusal = audio_refusal(&db, &id);

        assert!(refusal.contains("Unsupported audio format"), "{refusal}");
    }

    /// The frontend has no error code to go by: it tells a transcript that does
    /// not exist from any other load failure by the exact message, and then
    /// leaves the page. Both sides of that contract are checked here.
    #[test]
    fn missing_transcript_message_is_the_one_the_frontend_compares() {
        const EXPECTED: &str = "Transcript '${id}' not found";
        let store = include_str!("../../../src/stores/transcriptStore.ts");
        assert!(
            store.contains(&format!("message === `{EXPECTED}`")),
            "transcriptStore.ts no longer compares the message with `{EXPECTED}`"
        );

        let (db, trashed) = database_with_audio(None);
        let conn = db.get().unwrap();
        transcripts::soft_delete(&conn, &trashed).unwrap();

        for id in ["no-such-id", trashed.as_str()] {
            let Err(error) = load_transcript_detail(&conn, id) else {
                panic!("'{id}' was loaded");
            };
            // What the webview receives.
            let sent = serde_json::to_value(&error).unwrap();
            assert_eq!(sent["detail"]["message"], EXPECTED.replace("${id}", id));
        }
    }
}
