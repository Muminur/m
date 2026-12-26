use crate::audio::decode;
use crate::database::undo::UndoManager;
use crate::database::{segments, transcripts, Database};
use crate::error::{AppError, StorageErrorCode, TranscriptionErrorCode};
use crate::models::manager::ModelManager;
use crate::settings::AccelerationBackend;
use crate::transcription::engine::{
    explicit_language, SegmentResult, TranscriptionParams, WhisperEngine,
};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, Manager};

/// The frontend recognises a busy start by the text "transcription job is
/// already running" and retries. Do not reword it.
const BUSY_ERROR_MESSAGE: &str = "A transcription job is already running";

// ─── Active job ───────────────────────────────────────────────────────────────

#[derive(Debug)]
pub struct ActiveJob {
    pub job_id: String,
    pub model_id: String,
    pub abort_flag: Arc<AtomicBool>,
}

/// Ownership of the single transcription slot. Dropping it frees the slot, so
/// every exit path (error, early return, panic) releases it.
#[derive(Debug)]
pub struct JobSlot {
    manager: Arc<TranscriptionManager>,
    job_id: String,
    abort_flag: Arc<AtomicBool>,
}

impl Drop for JobSlot {
    fn drop(&mut self) {
        self.manager.release(&self.job_id);
    }
}

// ─── Event payloads ───────────────────────────────────────────────────────────

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptionStartedEvent {
    pub job_id: String,
    pub transcript_id: String,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SegmentEvent {
    pub job_id: String,
    pub transcript_id: String,
    pub segment: SegmentResult,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptionProgressEvent {
    pub job_id: String,
    pub progress: f32,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptionCompleteEvent {
    pub job_id: String,
    pub transcript_id: String,
    pub segment_count: usize,
    pub duration_ms: u64,
    pub backend_used: String,
    pub realtime_factor: f64,
    pub wall_time_ms: u64,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackendFallbackEvent {
    pub job_id: String,
    pub transcript_id: String,
    pub requested_backend: String,
    pub actual_backend: String,
    pub reason: String,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptionErrorEvent {
    pub job_id: String,
    pub transcript_id: Option<String>,
    pub error: String,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptionCancelledEvent {
    pub job_id: String,
    pub transcript_id: String,
    pub segments_saved: usize,
}

/// What a job has in hand before its worker thread starts.
#[derive(Debug)]
struct PreparedJob {
    slot: JobSlot,
    transcript_id: String,
    /// Whether this job made the transcript row, so that a failure removes it.
    created_transcript: bool,
}

/// Claim the slot and record the job in the database. Nothing here needs the
/// window, so it is tested directly. Any early return frees the slot again.
fn prepare_job(
    manager: &Arc<TranscriptionManager>,
    model_manager: &ModelManager,
    db: &Database,
    audio_path: &str,
    model_id: &str,
    language: Option<&str>,
    existing_transcript_id: Option<String>,
) -> Result<PreparedJob, AppError> {
    // Only one job at a time.
    let slot = manager.try_reserve(model_id)?;

    // Validate model is available on disk
    if !model_manager.is_downloaded(model_id) {
        return Err(AppError::ModelError {
            code: crate::error::ModelErrorCode::NotFound,
            message: format!("Model '{}' is not downloaded", model_id),
        });
    }

    // The path comes from the webview and stays on the transcript, from where
    // the player may open it: nothing but audio is stored.
    decode::ensure_supported_format(std::path::Path::new(audio_path))?;

    // Either reuse an existing placeholder transcript (e.g. created by
    // recording-stop) or create a fresh row so the UI can navigate to it.
    let created_transcript = existing_transcript_id.is_none();
    let language = explicit_language(language);
    let transcript_id = if let Some(existing_id) = existing_transcript_id {
        let conn = db.get()?;
        transcripts::attach_to_transcription(
            &conn,
            &existing_id,
            model_id,
            language,
            Some(audio_path),
        )?;
        existing_id
    } else {
        let title = std::path::Path::new(audio_path)
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("Untitled")
            .to_string();
        let conn = db.get()?;
        transcripts::insert(
            &conn,
            &transcripts::NewTranscript {
                title,
                duration_ms: None,
                language: language.map(str::to_string),
                model_id: Some(model_id.to_string()),
                source_type: Some("file".to_string()),
                source_url: None,
                audio_path: Some(audio_path.to_string()),
            },
        )?
    };

    Ok(PreparedJob {
        slot,
        transcript_id,
        created_transcript,
    })
}

/// The one event that ends a job.
#[derive(Debug, Clone)]
pub enum TerminalEvent {
    Complete(TranscriptionCompleteEvent),
    Error(TranscriptionErrorEvent),
    Cancelled(TranscriptionCancelledEvent),
}

impl TerminalEvent {
    fn emit(self, app_handle: &AppHandle) {
        let _ = match self {
            Self::Complete(payload) => app_handle.emit("transcription:complete", payload),
            Self::Error(payload) => app_handle.emit("transcription:error", payload),
            Self::Cancelled(payload) => app_handle.emit("transcription:cancelled", payload),
        };
    }
}

// ─── Manager ─────────────────────────────────────────────────────────────────

#[derive(Debug)]
pub struct TranscriptionManager {
    pub active_job: Mutex<Option<ActiveJob>>,
}

impl TranscriptionManager {
    pub fn new() -> Self {
        Self {
            active_job: Mutex::new(None),
        }
    }

    pub fn is_running(&self) -> bool {
        self.active_job.lock().map(|j| j.is_some()).unwrap_or(false)
    }

    pub fn active_model_id(&self) -> Option<String> {
        self.active_job
            .lock()
            .ok()
            .and_then(|j| j.as_ref().map(|aj| aj.model_id.clone()))
    }

    /// Reserve the single job slot. Checking and claiming happen under one lock,
    /// so of two simultaneous callers exactly one succeeds.
    pub fn try_reserve(self: &Arc<Self>, model_id: &str) -> Result<JobSlot, AppError> {
        let mut active = self
            .active_job
            .lock()
            .map_err(|_| AppError::TranscriptionError {
                code: TranscriptionErrorCode::InferenceFailure,
                message: "Failed to acquire transcription job lock".into(),
            })?;
        if active.is_some() {
            return Err(AppError::TranscriptionError {
                code: TranscriptionErrorCode::InferenceFailure,
                message: BUSY_ERROR_MESSAGE.into(),
            });
        }

        let job_id = uuid::Uuid::new_v4().to_string();
        let abort_flag = Arc::new(AtomicBool::new(false));
        *active = Some(ActiveJob {
            job_id: job_id.clone(),
            model_id: model_id.to_string(),
            abort_flag: Arc::clone(&abort_flag),
        });
        Ok(JobSlot {
            manager: Arc::clone(self),
            job_id,
            abort_flag,
        })
    }

    /// Free the slot, but only if `job_id` still holds it.
    fn release(&self, job_id: &str) {
        let mut active = self
            .active_job
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if active.as_ref().is_some_and(|job| job.job_id == job_id) {
            *active = None;
        }
    }

    /// Ask the running job to stop. With a `job_id`, only that job is
    /// cancelled. Returns whether a job was asked to stop.
    pub fn cancel(&self, job_id: Option<&str>) -> bool {
        let Ok(active) = self.active_job.lock() else {
            return false;
        };
        match active.as_ref() {
            Some(job) if job_id.is_none_or(|id| id == job.job_id) => {
                job.abort_flag.store(true, Ordering::SeqCst);
                true
            }
            _ => false,
        }
    }

    pub fn abort(&self) {
        self.cancel(None);
    }

    /// Kick off transcription. Returns (job_id, transcript_id) immediately.
    /// Progress and results are delivered via Tauri events.
    #[allow(clippy::too_many_arguments)]
    pub fn start_transcription(
        manager: Arc<TranscriptionManager>,
        audio_path: String,
        model_id: String,
        params: TranscriptionParams,
        backend: AccelerationBackend,
        app_handle: AppHandle,
        db: Arc<Database>,
        model_manager: Arc<ModelManager>,
        existing_transcript_id: Option<String>,
    ) -> Result<(String, String), AppError> {
        let PreparedJob {
            slot,
            transcript_id,
            created_transcript,
        } = prepare_job(
            &manager,
            &model_manager,
            &db,
            &audio_path,
            &model_id,
            params.language.as_deref(),
            existing_transcript_id,
        )?;

        let model_path = model_manager.model_path(&model_id);
        let audio_path_buf = std::path::PathBuf::from(&audio_path);

        let job_id = slot.job_id.clone();
        let thread_transcript_id = transcript_id.clone();
        let thread_db = Arc::clone(&db);

        // Spawn a dedicated OS thread — whisper-rs is CPU-bound and synchronous
        let spawned = std::thread::Builder::new()
            .name("transcription".into())
            .spawn(move || {
                let transcript_id = thread_transcript_id;
                // Emitted here so it always comes before the terminal event.
                let _ = app_handle.emit(
                    "transcription:started",
                    TranscriptionStartedEvent {
                        job_id: slot.job_id.clone(),
                        transcript_id: transcript_id.clone(),
                    },
                );

                let result = run_transcription_thread(
                    &audio_path_buf,
                    &model_path,
                    &params,
                    backend,
                    &slot.job_id,
                    &transcript_id,
                    &model_id,
                    &slot.abort_flag,
                    &app_handle,
                    &thread_db,
                );

                finish_job(
                    &thread_db,
                    slot,
                    transcript_id,
                    created_transcript,
                    result,
                    |event| event.emit(&app_handle),
                );
            });

        if let Err(e) = spawned {
            cleanup_failed_job(&db, &transcript_id, created_transcript);
            return Err(AppError::TranscriptionError {
                code: TranscriptionErrorCode::InferenceFailure,
                message: format!("Failed to start the transcription thread: {}", e),
            });
        }

        Ok((job_id, transcript_id))
    }
}

impl Default for TranscriptionManager {
    fn default() -> Self {
        Self::new()
    }
}

// ─── Persistence and job end ──────────────────────────────────────────────────

/// Store the result of a transcription in an existing transcript, replacing any
/// segments it already has. Everything is written in one transaction.
pub fn save_transcription_result(
    db: &Database,
    transcript_id: &str,
    segments: &[SegmentResult],
    duration_ms: u64,
    language: Option<&str>,
) -> Result<(), AppError> {
    let mut conn = db.get()?;
    let tx = conn.transaction()?;
    write_transcription_result(&tx, transcript_id, segments, duration_ms, language)?;
    tx.commit()?;
    Ok(())
}

/// Like [`save_transcription_result`], but also creates the transcript row in
/// the same transaction. Returns the new transcript's id.
pub fn save_as_new_transcript(
    db: &Database,
    new: &transcripts::NewTranscript,
    segments: &[SegmentResult],
    duration_ms: u64,
    language: Option<&str>,
) -> Result<String, AppError> {
    let mut conn = db.get()?;
    let tx = conn.transaction()?;
    let transcript_id = transcripts::insert(&tx, new)?;
    write_transcription_result(&tx, &transcript_id, segments, duration_ms, language)?;
    tx.commit()?;
    Ok(transcript_id)
}

fn write_transcription_result(
    tx: &rusqlite::Transaction<'_>,
    transcript_id: &str,
    segments: &[SegmentResult],
    duration_ms: u64,
    language: Option<&str>,
) -> Result<(), AppError> {
    // A run that recognised nothing must not wipe text the user already has.
    if segments.is_empty() && !segments::get_by_transcript(tx, transcript_id)?.is_empty() {
        return Err(AppError::TranscriptionError {
            code: TranscriptionErrorCode::InferenceFailure,
            message: "No speech was recognised; the existing transcript was kept".into(),
        });
    }

    tx.execute(
        "DELETE FROM segments WHERE transcript_id = ?1",
        rusqlite::params![transcript_id],
    )?;
    segments::insert_batch(tx, transcript_id, segments)?;

    let word_count: i64 = segments
        .iter()
        .map(|s| s.text.split_whitespace().count() as i64)
        .sum();
    let updated = tx
        .execute(
            "UPDATE transcripts
             SET duration_ms = ?1, word_count = ?2, language = COALESCE(?3, language),
                 updated_at = strftime('%s','now')
             WHERE id = ?4",
            rusqlite::params![duration_ms as i64, word_count, language, transcript_id],
        )
        .map_err(|e| AppError::StorageError {
            code: StorageErrorCode::DatabaseError,
            message: format!("Failed to update transcript metadata: {}", e),
        })?;
    if updated == 0 {
        return Err(AppError::StorageError {
            code: StorageErrorCode::DatabaseError,
            message: format!("Transcript '{}' not found", transcript_id),
        });
    }
    Ok(())
}

/// Remove the transcript a failed or cancelled job created for itself, as long
/// as it has no segments. A placeholder that existed before the job (from a
/// recording) is always kept, so the user can retry it.
fn cleanup_failed_job(db: &Database, transcript_id: &str, created_transcript: bool) {
    if !created_transcript {
        return;
    }
    let removed = db.get().and_then(|conn| {
        Ok(conn.execute(
            "DELETE FROM transcripts
             WHERE id = ?1
               AND NOT EXISTS (SELECT 1 FROM segments WHERE transcript_id = ?1)",
            rusqlite::params![transcript_id],
        )?)
    });
    if let Err(error) = removed {
        tracing::warn!(%error, %transcript_id, "failed to remove the empty transcript of a failed job");
    }
}

/// End a job: clean up, free the slot, and only then report the outcome. A
/// listener that starts the next job right away therefore finds the slot free.
fn finish_job(
    db: &Database,
    slot: JobSlot,
    transcript_id: String,
    created_transcript: bool,
    result: Result<TranscriptionCompleteEvent, AppError>,
    emit: impl FnOnce(TerminalEvent),
) {
    let job_id = slot.job_id.clone();
    let event = match result {
        Ok(complete) => TerminalEvent::Complete(complete),
        Err(error) => {
            cleanup_failed_job(db, &transcript_id, created_transcript);
            match error {
                AppError::TranscriptionError {
                    code: TranscriptionErrorCode::Cancelled,
                    ..
                } => TerminalEvent::Cancelled(TranscriptionCancelledEvent {
                    job_id,
                    transcript_id,
                    segments_saved: 0,
                }),
                error => TerminalEvent::Error(TranscriptionErrorEvent {
                    job_id,
                    transcript_id: Some(transcript_id),
                    error: error.to_string(),
                }),
            }
        }
    };

    drop(slot);
    emit(event);
}

// ─── Thread implementation ────────────────────────────────────────────────────

fn ensure_not_cancelled(abort_flag: &AtomicBool) -> Result<(), AppError> {
    if abort_flag.load(Ordering::SeqCst) {
        return Err(AppError::TranscriptionError {
            code: TranscriptionErrorCode::Cancelled,
            message: "Cancelled before inference".into(),
        });
    }
    Ok(())
}

/// Decode, transcribe and store. Returns the completion payload; the caller
/// reports every outcome, including cancellation, through [`finish_job`].
#[allow(clippy::too_many_arguments)]
fn run_transcription_thread(
    audio_path: &std::path::Path,
    model_path: &std::path::Path,
    params: &TranscriptionParams,
    backend: AccelerationBackend,
    job_id: &str,
    transcript_id: &str,
    model_id: &str,
    abort_flag: &Arc<AtomicBool>,
    app_handle: &AppHandle,
    db: &Database,
) -> Result<TranscriptionCompleteEvent, AppError> {
    tracing::info!(
        "Starting transcription job={} transcript={} backend={}",
        job_id,
        transcript_id,
        backend
    );

    // Step 1: Decode audio file
    let decoded = decode::decode_file(audio_path)?;
    let duration_ms = decoded.duration_ms;

    ensure_not_cancelled(abort_flag)?;

    // Step 2: Convert to mono 16kHz PCM for whisper. This consumes the decoded
    // audio, so the native-rate buffer is gone before inference.
    let pcm = decode::resample_to_whisper(decoded)?;

    ensure_not_cancelled(abort_flag)?;

    // Step 3: Load engine and run inference with fallback
    let run_inference = |actual_backend: AccelerationBackend| {
        let engine = WhisperEngine::new(model_path, actual_backend)?;
        let app_for_progress = app_handle.clone();
        let job_id_for_progress = job_id.to_string();
        engine.transcribe(
            params,
            &pcm,
            move |progress| {
                let _ = app_for_progress.emit(
                    "transcription:progress",
                    TranscriptionProgressEvent {
                        job_id: job_id_for_progress.clone(),
                        progress,
                    },
                );
            },
            Arc::clone(abort_flag),
        )
    };

    let output = match run_inference(backend.clone()) {
        Ok(out) => out,
        Err(AppError::TranscriptionError {
            code: TranscriptionErrorCode::BackendUnavailable,
            message: ref reason,
        }) => {
            // Fallback: retry with CPU
            let reason_str = reason.clone();
            let _ = app_handle.emit(
                "transcription:backend_fallback",
                BackendFallbackEvent {
                    job_id: job_id.to_string(),
                    transcript_id: transcript_id.to_string(),
                    requested_backend: backend.to_string(),
                    actual_backend: AccelerationBackend::Cpu.to_string(),
                    reason: reason_str,
                },
            );
            tracing::warn!("Backend {} unavailable, falling back to CPU", backend);
            run_inference(AccelerationBackend::Cpu)?
        }
        Err(e) => return Err(e),
    };

    let segments: Vec<SegmentResult> = output.segments;
    let backend_used = output.backend_used;
    let wall_time_ms = output.wall_time_ms;

    let segment_count = segments.len();

    // Step 4: Persist segments and transcript metadata
    save_transcription_result(
        db,
        transcript_id,
        &segments,
        duration_ms,
        output.language.as_deref(),
    )?;
    // Undo steps recorded before this run refer to the replaced segments.
    app_handle
        .state::<UndoManager>()
        .clear_transcript(transcript_id);

    // Step 5: Stream segments to frontend as individual events
    // (whisper processes all at once; we emit them sequentially for real-time feel)
    for seg in &segments {
        let _ = app_handle.emit(
            "transcription:segment",
            SegmentEvent {
                job_id: job_id.to_string(),
                transcript_id: transcript_id.to_string(),
                segment: seg.clone(),
            },
        );
    }

    // Step 6: Insert acceleration stats (fire-and-forget — log errors but don't fail)
    let realtime_factor = if wall_time_ms > 0 {
        duration_ms as f64 / wall_time_ms as f64
    } else {
        0.0
    };
    {
        let stat_id = uuid::Uuid::new_v4().to_string();
        let backend_name = backend_used.to_string();
        if let Ok(conn) = db.get() {
            if let Err(error) = conn.execute(
                "INSERT INTO acceleration_stats (id, transcript_id, model_id, backend, audio_duration_ms, wall_time_ms, realtime_factor) \
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                rusqlite::params![
                    stat_id,
                    transcript_id,
                    model_id,
                    backend_name,
                    duration_ms as i64,
                    wall_time_ms as i64,
                    realtime_factor
                ],
            ) {
                tracing::warn!(%error, %transcript_id, "failed to persist transcription performance");
            }
        }
    }

    tracing::info!(
        "Transcription done: job={} segments={} duration_ms={} backend={} realtime_factor={:.2}x",
        job_id,
        segment_count,
        duration_ms,
        backend_used,
        realtime_factor
    );

    Ok(TranscriptionCompleteEvent {
        job_id: job_id.to_string(),
        transcript_id: transcript_id.to_string(),
        segment_count,
        duration_ms,
        backend_used: backend_used.to_string(),
        realtime_factor,
        wall_time_ms,
    })
}

// ─── Tests ───────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_manager_not_running_initially() {
        let m = TranscriptionManager::new();
        assert!(!m.is_running());
        assert!(m.active_model_id().is_none());
    }

    #[test]
    fn test_abort_with_no_job_does_not_panic() {
        let m = TranscriptionManager::new();
        m.abort(); // Must not panic
    }

    #[test]
    fn test_abort_sets_flag() {
        let m = TranscriptionManager::new();
        let flag = Arc::new(AtomicBool::new(false));
        *m.active_job
            .lock()
            .expect("test: failed to lock active_job for setup") = Some(ActiveJob {
            job_id: "j1".into(),
            model_id: "tiny".into(),
            abort_flag: Arc::clone(&flag),
        });
        m.abort();
        assert!(flag.load(Ordering::Relaxed));
    }

    #[test]
    fn test_active_model_id() {
        let m = TranscriptionManager::new();
        assert!(m.active_model_id().is_none());
        *m.active_job
            .lock()
            .expect("test: failed to lock active_job for setup") = Some(ActiveJob {
            job_id: "j1".into(),
            model_id: "base.en".into(),
            abort_flag: Arc::new(AtomicBool::new(false)),
        });
        assert_eq!(m.active_model_id(), Some("base.en".into()));
    }

    #[test]
    fn test_is_running_reflects_active_job() {
        let m = TranscriptionManager::new();
        assert!(!m.is_running(), "should not be running initially");

        *m.active_job
            .lock()
            .expect("test: failed to lock active_job for setup") = Some(ActiveJob {
            job_id: "j2".into(),
            model_id: "small".into(),
            abort_flag: Arc::new(AtomicBool::new(false)),
        });
        assert!(m.is_running(), "should be running after setting active job");

        *m.active_job
            .lock()
            .expect("test: failed to lock active_job for teardown") = None;
        assert!(!m.is_running(), "should not be running after clearing job");
    }

    #[test]
    fn test_abort_is_idempotent() {
        let m = TranscriptionManager::new();
        let flag = Arc::new(AtomicBool::new(false));
        *m.active_job
            .lock()
            .expect("test: failed to lock active_job for setup") = Some(ActiveJob {
            job_id: "j3".into(),
            model_id: "tiny".into(),
            abort_flag: Arc::clone(&flag),
        });
        m.abort();
        m.abort(); // second call must not panic
        assert!(flag.load(Ordering::Relaxed));
    }

    #[test]
    fn test_active_model_id_returns_none_after_clear() {
        let m = TranscriptionManager::new();
        *m.active_job
            .lock()
            .expect("test: failed to lock active_job for setup") = Some(ActiveJob {
            job_id: "j4".into(),
            model_id: "large-v3".into(),
            abort_flag: Arc::new(AtomicBool::new(false)),
        });
        assert_eq!(m.active_model_id(), Some("large-v3".into()));

        *m.active_job
            .lock()
            .expect("test: failed to lock active_job for teardown") = None;
        assert!(
            m.active_model_id().is_none(),
            "should return None after job cleared"
        );
    }

    #[test]
    fn test_default_trait() {
        let m = TranscriptionManager::default();
        assert!(!m.is_running());
        assert!(m.active_model_id().is_none());
    }

    // ── Slot ──────────────────────────────────────────────────────────────────

    #[test]
    fn busy_error_text_is_stable() {
        let m = Arc::new(TranscriptionManager::new());
        let _slot = m.try_reserve("base").unwrap();
        let error = m.try_reserve("base").unwrap_err();
        assert!(error
            .to_string()
            .contains("transcription job is already running"));
        // What the frontend receives.
        assert_eq!(
            serde_json::to_value(&error).unwrap()["detail"]["message"],
            "A transcription job is already running"
        );
    }

    #[test]
    fn second_job_is_rejected_while_slot_reserved() {
        for _ in 0..50 {
            let m = Arc::new(TranscriptionManager::new());
            let barrier = std::sync::Barrier::new(4);
            let slots: Vec<_> = std::thread::scope(|scope| {
                let handles: Vec<_> = (0..4)
                    .map(|_| {
                        scope.spawn(|| {
                            barrier.wait();
                            m.try_reserve("base")
                        })
                    })
                    .collect();
                handles.into_iter().map(|h| h.join().unwrap()).collect()
            });
            assert_eq!(slots.iter().filter(|slot| slot.is_ok()).count(), 1);
            assert!(m.is_running());
            drop(slots);
            assert!(!m.is_running());
        }
    }

    #[test]
    fn slot_is_released_when_setup_fails() {
        fn failing_setup(m: &Arc<TranscriptionManager>) -> Result<(), AppError> {
            let _slot = m.try_reserve("base")?;
            Err(AppError::from(rusqlite::Error::InvalidQuery))
        }
        let m = Arc::new(TranscriptionManager::new());
        failing_setup(&m).unwrap_err();
        assert!(!m.is_running());
    }

    #[test]
    fn slot_of_another_job_is_not_released() {
        let m = Arc::new(TranscriptionManager::new());
        let slot = m.try_reserve("base").unwrap();
        m.release("other-job");
        assert!(m.is_running());

        // A guard that outlived its job must not free the next one's slot.
        *m.active_job.lock().unwrap() = Some(ActiveJob {
            job_id: "next".into(),
            model_id: "small".into(),
            abort_flag: Arc::new(AtomicBool::new(false)),
        });
        drop(slot);
        assert_eq!(m.active_model_id().as_deref(), Some("small"));
    }

    #[test]
    fn cancel_with_other_job_id_is_noop() {
        let m = Arc::new(TranscriptionManager::new());
        assert!(!m.cancel(None));
        let slot = m.try_reserve("base").unwrap();

        assert!(!m.cancel(Some("other-job")));
        assert!(!slot.abort_flag.load(Ordering::SeqCst));

        assert!(m.cancel(Some(&slot.job_id)));
        assert!(slot.abort_flag.load(Ordering::SeqCst));
        assert!(m.cancel(None));
    }

    #[test]
    fn started_event_uses_camel_case_fields() {
        let event = TranscriptionStartedEvent {
            job_id: "j".into(),
            transcript_id: "t".into(),
        };
        assert_eq!(
            serde_json::to_value(event).unwrap(),
            serde_json::json!({ "jobId": "j", "transcriptId": "t" })
        );
    }

    // ── Persistence ───────────────────────────────────────────────────────────

    fn test_db() -> Database {
        let mut conn = rusqlite::Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "foreign_keys", "ON").unwrap();
        crate::database::migrations::run(&mut conn).unwrap();
        Database::new(conn)
    }

    fn new_transcript() -> transcripts::NewTranscript {
        transcripts::NewTranscript {
            title: "T".into(),
            duration_ms: None,
            language: None,
            model_id: Some("base".into()),
            source_type: Some("file".into()),
            source_url: None,
            audio_path: None,
        }
    }

    fn insert_transcript(db: &Database) -> String {
        transcripts::insert(&db.get().unwrap(), &new_transcript()).unwrap()
    }

    fn make_segments(texts: &[&str]) -> Vec<SegmentResult> {
        texts
            .iter()
            .enumerate()
            .map(|(index, text)| SegmentResult {
                index,
                start_ms: index as i64 * 1000,
                end_ms: index as i64 * 1000 + 900,
                text: text.to_string(),
                confidence: 0.9,
            })
            .collect()
    }

    fn stored_texts(db: &Database, transcript_id: &str) -> Vec<String> {
        segments::get_by_transcript(&db.get().unwrap(), transcript_id)
            .unwrap()
            .into_iter()
            .map(|segment| segment.text)
            .collect()
    }

    fn stored(db: &Database, transcript_id: &str) -> Option<transcripts::TranscriptRow> {
        transcripts::get_by_id(&db.get().unwrap(), transcript_id).unwrap()
    }

    fn fail_on_second_segment(db: &Database) {
        db.get()
            .unwrap()
            .execute_batch(
                "CREATE TEMP TRIGGER fail_second BEFORE INSERT ON main.segments
                 WHEN new.index_num = 1
                 BEGIN SELECT RAISE(FAIL, 'disk full'); END;",
            )
            .unwrap();
    }

    #[test]
    fn save_stores_segments_and_metadata() {
        let db = test_db();
        let id = insert_transcript(&db);
        let segments = make_segments(&["hello there", "world"]);
        save_transcription_result(&db, &id, &segments, 2500, Some("bn")).unwrap();

        assert_eq!(stored_texts(&db, &id), ["hello there", "world"]);
        let row = stored(&db, &id).unwrap();
        assert_eq!(row.duration_ms, Some(2500));
        assert_eq!(row.word_count, 3);
        assert_eq!(row.language.as_deref(), Some("bn"));
    }

    #[test]
    fn segments_and_metadata_commit_together() {
        let db = test_db();
        let id = insert_transcript(&db);
        fail_on_second_segment(&db);

        save_transcription_result(&db, &id, &make_segments(&["a", "b", "c"]), 3000, Some("de"))
            .unwrap_err();

        assert!(stored_texts(&db, &id).is_empty());
        let row = stored(&db, &id).unwrap();
        assert_eq!(row.duration_ms, None);
        assert_eq!(row.word_count, 0);
        assert_eq!(row.language, None);
    }

    #[test]
    fn failed_resave_keeps_the_previous_segments() {
        let db = test_db();
        let id = insert_transcript(&db);
        save_transcription_result(&db, &id, &make_segments(&["old"]), 1000, None).unwrap();
        fail_on_second_segment(&db);

        save_transcription_result(&db, &id, &make_segments(&["a", "b"]), 2000, None).unwrap_err();
        assert_eq!(stored_texts(&db, &id), ["old"]);
    }

    #[test]
    fn resave_replaces_existing_segments() {
        let db = test_db();
        let id = insert_transcript(&db);
        save_transcription_result(
            &db,
            &id,
            &make_segments(&["old one", "old two"]),
            2000,
            None,
        )
        .unwrap();
        save_transcription_result(&db, &id, &make_segments(&["new"]), 1000, None).unwrap();

        assert_eq!(stored_texts(&db, &id), ["new"]);
        assert_eq!(stored(&db, &id).unwrap().word_count, 1);
    }

    #[test]
    fn empty_result_does_not_wipe_existing_segments() {
        let db = test_db();
        let id = insert_transcript(&db);
        // Silence in a new transcript is a valid, empty result.
        save_transcription_result(&db, &id, &[], 1000, None).unwrap();

        save_transcription_result(&db, &id, &make_segments(&["kept"]), 1000, None).unwrap();
        save_transcription_result(&db, &id, &[], 1000, None).unwrap_err();
        assert_eq!(stored_texts(&db, &id), ["kept"]);
    }

    #[test]
    fn save_reports_a_deleted_transcript() {
        let db = test_db();
        save_transcription_result(&db, "gone", &[], 1000, None).unwrap_err();
    }

    #[test]
    fn new_transcript_is_created_only_with_its_segments() {
        let db = test_db();
        let segments = make_segments(&["a", "b"]);
        let requested = transcripts::NewTranscript {
            language: Some("en".into()),
            ..new_transcript()
        };
        let id = save_as_new_transcript(&db, &requested, &segments, 2000, Some("bn")).unwrap();
        assert_eq!(stored_texts(&db, &id), ["a", "b"]);
        let language = stored(&db, &id).unwrap().language;
        assert_eq!(language.as_deref(), Some("bn"), "detected language wins");

        fail_on_second_segment(&db);
        save_as_new_transcript(&db, &new_transcript(), &segments, 2000, None).unwrap_err();
        let count: i64 = db
            .get()
            .unwrap()
            .query_row("SELECT COUNT(*) FROM transcripts", [], |row| row.get(0))
            .unwrap();
        assert_eq!(count, 1, "the failed save must not leave a transcript");
    }

    // ── Job start ─────────────────────────────────────────────────────────────

    /// The webview chooses the path and the player may open it later, so a
    /// path that does not name an audio file is never stored.
    #[test]
    fn refused_start_stores_nothing_and_frees_the_slot() {
        let db = test_db();
        let existing = insert_transcript(&db);
        let models = tempfile::tempdir().unwrap();
        std::fs::write(models.path().join("base.bin"), b"model").unwrap();
        let model_manager = ModelManager::new(models.path().to_path_buf());
        let m = Arc::new(TranscriptionManager::new());
        let start = |path: &str, existing_id: Option<String>| {
            prepare_job(&m, &model_manager, &db, path, "base", None, existing_id)
        };

        for path in ["/home/me/.ssh/id_rsa", "/home/me/notes.txt"] {
            for existing_id in [Some(existing.clone()), None] {
                let refusal = start(path, existing_id).map(|job| job.transcript_id);
                assert!(
                    matches!(
                        refusal,
                        Err(AppError::AudioError {
                            code: crate::error::AudioErrorCode::UnsupportedFormat,
                            ..
                        })
                    ),
                    "{path}: {refusal:?}"
                );
                assert!(!m.is_running(), "the slot was not freed");
            }
        }
        assert_eq!(stored(&db, &existing).unwrap().audio_path, None);
        let count: i64 = db
            .get()
            .unwrap()
            .query_row("SELECT COUNT(*) FROM transcripts", [], |row| row.get(0))
            .unwrap();
        assert_eq!(count, 1, "a refused start left a transcript behind");

        // An audio file is attached as before.
        let job = start("/recordings/take.wav", Some(existing.clone())).unwrap();
        assert_eq!(job.transcript_id, existing);
        assert_eq!(
            stored(&db, &existing).unwrap().audio_path.as_deref(),
            Some("/recordings/take.wav")
        );
    }

    // ── Job end ───────────────────────────────────────────────────────────────

    #[test]
    fn failed_file_job_removes_its_empty_transcript() {
        let db = test_db();
        let id = insert_transcript(&db);
        cleanup_failed_job(&db, &id, true);
        assert!(stored(&db, &id).is_none());
    }

    #[test]
    fn failed_recording_job_keeps_its_placeholder() {
        let db = test_db();
        let id = insert_transcript(&db);
        cleanup_failed_job(&db, &id, false);
        assert!(stored(&db, &id).is_some());
    }

    #[test]
    fn cleanup_keeps_a_transcript_with_segments() {
        let db = test_db();
        let id = insert_transcript(&db);
        save_transcription_result(&db, &id, &make_segments(&["text"]), 1000, None).unwrap();
        cleanup_failed_job(&db, &id, true);
        assert!(stored(&db, &id).is_some());
    }

    #[test]
    fn slot_is_free_and_cleanup_done_before_terminal_event() {
        let cancelled = || AppError::TranscriptionError {
            code: TranscriptionErrorCode::Cancelled,
            message: "Cancelled".into(),
        };
        let failed = || AppError::from(rusqlite::Error::InvalidQuery);
        for (error, is_cancel) in [(cancelled(), true), (failed(), false)] {
            let db = test_db();
            let id = insert_transcript(&db);
            let m = Arc::new(TranscriptionManager::new());
            let slot = m.try_reserve("base").unwrap();
            let job_id = slot.job_id.clone();

            let mut emitted = None;
            finish_job(&db, slot, id.clone(), true, Err(error), |event| {
                assert!(!m.is_running(), "slot still taken at the terminal event");
                assert!(stored(&db, &id).is_none(), "cleanup not finished");
                emitted = Some(event);
            });

            match emitted.expect("no terminal event") {
                TerminalEvent::Cancelled(event) => {
                    assert!(is_cancel);
                    assert_eq!((event.job_id, event.transcript_id), (job_id, id));
                }
                TerminalEvent::Error(event) => {
                    assert!(!is_cancel);
                    assert_eq!((event.job_id, event.transcript_id), (job_id, Some(id)));
                }
                TerminalEvent::Complete(_) => panic!("a failed job completed"),
            }
        }
    }

    #[test]
    fn completed_job_frees_the_slot_before_its_event() {
        let db = test_db();
        let id = insert_transcript(&db);
        let m = Arc::new(TranscriptionManager::new());
        let slot = m.try_reserve("base").unwrap();
        let complete = TranscriptionCompleteEvent {
            job_id: slot.job_id.clone(),
            transcript_id: id.clone(),
            segment_count: 0,
            duration_ms: 1000,
            backend_used: "cpu".into(),
            realtime_factor: 1.0,
            wall_time_ms: 1000,
        };
        let mut emitted = false;
        finish_job(&db, slot, id.clone(), true, Ok(complete), |event| {
            assert!(!m.is_running());
            assert!(matches!(event, TerminalEvent::Complete(_)));
            emitted = true;
        });
        assert!(emitted);
        assert!(stored(&db, &id).is_some(), "a silent result is kept");
    }
}
