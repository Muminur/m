use crate::database::Database;
use crate::error::{AppError, ModelErrorCode, NetworkErrorCode, StorageErrorCode};
use crate::models::registry::ModelInfo;
use crate::network::guard::NetworkGuard;
use reqwest::header::{CONTENT_RANGE, RANGE};
use reqwest::{Response, StatusCode};
use sha2::{Digest, Sha256};
use std::future::Future;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::watch;

/// A model download fails when the server sends nothing for this long, either
/// before the response headers or between two parts of the body.
pub(crate) const DOWNLOAD_IDLE_TIMEOUT: Duration = Duration::from_secs(60);

/// Besides once per whole percent, progress is reported at most this often.
const PROGRESS_INTERVAL: Duration = Duration::from_millis(100);

pub struct ModelManager {
    pub models_dir: PathBuf,
    /// The running download. Only one at a time.
    active_download: Mutex<Option<ActiveDownload>>,
}

struct ActiveDownload {
    model_id: String,
    /// `true` asks the task to stop. The task drops its receiver once it has
    /// finished, which closes the channel.
    cancel: watch::Sender<bool>,
}

// ─── Event payloads ───────────────────────────────────────────────────────────

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadProgressEvent {
    pub model_id: String,
    pub bytes_downloaded: u64,
    pub total_bytes: u64,
    pub percentage: f32,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadCompleteEvent {
    pub model_id: String,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadErrorEvent {
    pub model_id: String,
    pub error: String,
    /// The user stopped the download, so there is no failure to show.
    pub cancelled: bool,
}

// ─── Download helpers ────────────────────────────────────────────────────────

/// What one model download fetches.
struct DownloadJob {
    model_id: String,
    url: String,
    expected_sha256: Option<String>,
    file_size_mb: u64,
}

impl DownloadJob {
    /// The checksum to verify. Only a SHA-256 (64 hex characters) counts.
    fn checksum(&self) -> Option<String> {
        self.expected_sha256
            .as_deref()
            .filter(|hash| hash.len() == 64)
            .map(str::to_lowercase)
    }
}

enum DownloadEvent {
    Progress(DownloadProgressEvent),
    Complete(DownloadCompleteEvent),
    Error(DownloadErrorEvent),
}

/// Receives the events of a download. The app forwards them to the window.
type EventSink = Arc<dyn Fn(DownloadEvent) + Send + Sync>;

/// Lets through the first progress update, then one per whole percent or per
/// 100 ms.
#[derive(Default)]
pub(crate) struct ProgressThrottle {
    /// When the last update passed, and its whole percent.
    last: Option<(Instant, u64)>,
}

impl ProgressThrottle {
    pub(crate) fn should_emit(&mut self, now: Instant, downloaded: u64, total: u64) -> bool {
        let percent = downloaded
            .saturating_mul(100)
            .checked_div(total)
            .unwrap_or(0);
        let due = self.last.is_none_or(|(at, last_percent)| {
            percent != last_percent || now.saturating_duration_since(at) >= PROGRESS_INTERVAL
        });
        if due {
            self.last = Some((now, percent));
        }
        due
    }
}

fn progress_event(
    model_id: &str,
    bytes_downloaded: u64,
    total_bytes: u64,
) -> DownloadProgressEvent {
    let percentage = if total_bytes > 0 {
        bytes_downloaded as f32 / total_bytes as f32
    } else {
        0.0
    };
    DownloadProgressEvent {
        model_id: model_id.to_string(),
        bytes_downloaded,
        total_bytes,
        percentage,
    }
}

fn download_error(message: impl Into<String>) -> AppError {
    AppError::ModelError {
        code: ModelErrorCode::DownloadFailed,
        message: message.into(),
    }
}

fn cancelled_error() -> AppError {
    download_error("Download cancelled")
}

pub(crate) fn stalled_error(what: &str, idle: Duration) -> AppError {
    AppError::NetworkError {
        code: NetworkErrorCode::Timeout,
        message: format!("Download of '{what}' stalled: the server sent nothing for {idle:?}"),
    }
}

/// Why a network step of a download ended without a result.
enum Stopped {
    Cancelled,
    Idle,
}

impl Stopped {
    fn into_error(self, what: &str, idle: Duration) -> AppError {
        match self {
            Stopped::Cancelled => cancelled_error(),
            Stopped::Idle => stalled_error(what, idle),
        }
    }
}

/// Run one network step, giving up on cancel or after `idle` without a result.
async fn next_step<T>(
    step: impl Future<Output = T>,
    idle: Duration,
    cancel: &mut watch::Receiver<bool>,
) -> Result<T, Stopped> {
    let cancel_requested = async {
        let sender_gone = cancel.wait_for(|cancelled| *cancelled).await.is_err();
        if sender_gone {
            // Nothing can cancel any more.
            std::future::pending::<()>().await;
        }
    };
    tokio::select! {
        biased;
        () = cancel_requested => Err(Stopped::Cancelled),
        result = tokio::time::timeout(idle, step) => result.map_err(|_| Stopped::Idle),
    }
}

/// Start offset and full size from `Content-Range: bytes start-end/size`.
fn parse_content_range(value: &str) -> Option<(u64, u64)> {
    let (range, size) = value.trim().strip_prefix("bytes ")?.split_once('/')?;
    let (start, end) = range.split_once('-')?;
    let start: u64 = start.parse().ok()?;
    let end: u64 = end.parse().ok()?;
    let size = match size {
        "*" => end.checked_add(1)?,
        size => size.parse().ok()?,
    };
    (start <= end && end < size).then_some((start, size))
}

fn content_range(response: &Response) -> Option<(u64, u64)> {
    parse_content_range(response.headers().get(CONTENT_RANGE)?.to_str().ok()?)
}

/// Free space a download needs: the model plus 10%, less what a partial file
/// already holds.
fn required_disk_bytes(file_size_mb: u64, partial_bytes: u64) -> u64 {
    let size = file_size_mb.saturating_mul(1024 * 1024);
    size.saturating_add(size / 10).saturating_sub(partial_bytes)
}

// ─── Implementation ───────────────────────────────────────────────────────────

impl ModelManager {
    pub fn new(models_dir: PathBuf) -> Self {
        Self {
            models_dir,
            active_download: Mutex::new(None),
        }
    }

    pub fn model_path(&self, model_id: &str) -> PathBuf {
        self.models_dir.join(format!("{}.bin", model_id))
    }

    fn partial_path(&self, model_id: &str) -> PathBuf {
        self.models_dir.join(format!("{}.bin.partial", model_id))
    }

    pub fn is_downloaded(&self, model_id: &str) -> bool {
        self.model_path(model_id).exists()
    }

    /// Query all models from DB ordered by size.
    pub fn list_models(db: &Database) -> Result<Vec<ModelInfo>, AppError> {
        let conn = db.get()?;
        let mut stmt = conn
            .prepare(
                "SELECT id, display_name, file_size_mb, download_url, sha256,
                        supports_en_only, supports_tdrz, is_downloaded, is_default
                 FROM whisper_models ORDER BY file_size_mb ASC",
            )
            .map_err(|e| AppError::StorageError {
                code: StorageErrorCode::DatabaseError,
                message: format!("Failed to prepare list_models: {}", e),
            })?;

        let rows = stmt
            .query_map([], |row| {
                Ok(ModelInfo {
                    id: row.get(0)?,
                    display_name: row.get(1)?,
                    file_size_mb: row.get::<_, i64>(2)? as u64,
                    download_url: row.get(3)?,
                    sha256: row.get(4)?,
                    supports_en_only: row.get::<_, bool>(5)?,
                    supports_tdrz: row.get::<_, bool>(6)?,
                    is_downloaded: row.get::<_, bool>(7)?,
                    is_default: row.get::<_, bool>(8)?,
                })
            })
            .map_err(|e| AppError::StorageError {
                code: StorageErrorCode::DatabaseError,
                message: format!("Failed to query models: {}", e),
            })?;

        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|e| AppError::StorageError {
                code: StorageErrorCode::DatabaseError,
                message: format!("Failed to collect models: {}", e),
            })
    }

    /// Kick off a fire-and-forget download. Returns immediately; progress via events.
    pub fn start_download(
        manager: Arc<ModelManager>,
        model_id: String,
        download_url: String,
        expected_sha256: Option<String>,
        file_size_mb: u64,
        app_handle: AppHandle,
        db: Arc<Database>,
    ) -> Result<(), AppError> {
        let guard = app_handle.state::<Arc<NetworkGuard>>().inner().clone();
        let events: EventSink = Arc::new(move |event| {
            let _ = match event {
                DownloadEvent::Progress(event) => app_handle.emit("model:download-progress", event),
                DownloadEvent::Complete(event) => app_handle.emit("model:download-complete", event),
                DownloadEvent::Error(event) => app_handle.emit("model:download-error", event),
            };
        });
        let job = DownloadJob {
            model_id,
            url: download_url,
            expected_sha256,
            file_size_mb,
        };
        Self::spawn_download(manager, job, guard, db, events, DOWNLOAD_IDLE_TIMEOUT)
    }

    /// [`start_download`](Self::start_download) without the `AppHandle`.
    fn spawn_download(
        manager: Arc<ModelManager>,
        job: DownloadJob,
        guard: Arc<NetworkGuard>,
        db: Arc<Database>,
        events: EventSink,
        idle: Duration,
    ) -> Result<(), AppError> {
        let mut cancel = manager.reserve_slot(&job)?;

        tokio::spawn(async move {
            let progress = |event| events(DownloadEvent::Progress(event));
            let result = manager
                .run_download(&job, &guard, idle, &mut cancel, &progress, &db)
                .await;
            // Clean up and free the slot before reporting how the download ended.
            let cancelled = manager.release_slot(&job.model_id, result.is_err(), &cancel);
            let model_id = job.model_id;
            events(match result {
                Ok(()) => DownloadEvent::Complete(DownloadCompleteEvent { model_id }),
                Err(error) => {
                    let error = if cancelled { cancelled_error() } else { error };
                    DownloadEvent::Error(DownloadErrorEvent {
                        model_id,
                        error: error.to_string(),
                        cancelled,
                    })
                }
            });
            // Only now may a waiting `cancel_download` return.
            drop(cancel);
        });

        Ok(())
    }

    fn lock_slot(&self) -> MutexGuard<'_, Option<ActiveDownload>> {
        // The slot is replaced whole, so a poisoned lock still holds a valid value.
        self.active_download
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Claim the download slot for `job`, after a best-effort disk space check.
    fn reserve_slot(&self, job: &DownloadJob) -> Result<watch::Receiver<bool>, AppError> {
        let mut slot = self.lock_slot();
        if slot.is_some() {
            return Err(download_error("A model download is already in progress"));
        }

        let partial_bytes =
            std::fs::metadata(self.partial_path(&job.model_id)).map_or(0, |m| m.len());
        let required_bytes = required_disk_bytes(job.file_size_mb, partial_bytes);
        if let Some(available) = available_disk_bytes(&self.models_dir) {
            if available < required_bytes {
                return Err(AppError::ModelError {
                    code: ModelErrorCode::InsufficientDisk,
                    message: format!(
                        "Insufficient disk space: need {}MB, available {}MB",
                        required_bytes / 1024 / 1024,
                        available / 1024 / 1024
                    ),
                });
            }
        }

        let (cancel, cancelled) = watch::channel(false);
        *slot = Some(ActiveDownload {
            model_id: job.model_id.clone(),
            cancel,
        });
        Ok(cancelled)
    }

    /// The last step of a download task. It runs under the slot lock, so that a
    /// cancel either arrives in time to delete the partial file or finds nothing
    /// to cancel. Returns whether a cancel ended the download.
    fn release_slot(&self, model_id: &str, failed: bool, cancel: &watch::Receiver<bool>) -> bool {
        let mut slot = self.lock_slot();
        let cancelled = failed && *cancel.borrow();
        if cancelled {
            let _ = std::fs::remove_file(self.partial_path(model_id));
        }
        *slot = None;
        cancelled
    }

    /// Stop the running download of `model_id`. Returns once its task has ended:
    /// partial file deleted (unless the download had already completed) and slot
    /// free, so a new download can start straight away.
    pub async fn cancel_download(&self, model_id: &str) -> Result<(), AppError> {
        let cancel = match self.lock_slot().as_ref() {
            Some(active) if active.model_id == model_id => {
                active.cancel.send_replace(true);
                active.cancel.clone()
            }
            _ => {
                return Err(AppError::ModelError {
                    code: ModelErrorCode::NotFound,
                    message: format!("No active download for model '{}'", model_id),
                })
            }
        };
        cancel.closed().await;
        Ok(())
    }

    pub fn delete_model(
        &self,
        model_id: &str,
        db: &Database,
        transcription_manager: &crate::transcription::pipeline::TranscriptionManager,
    ) -> Result<(), AppError> {
        // Refuse to delete a model that is actively transcribing
        if let Some(active_id) = transcription_manager.active_model_id() {
            if active_id == model_id {
                return Err(AppError::ModelError {
                    code: ModelErrorCode::DownloadFailed,
                    message: format!(
                        "Cannot delete model '{}': it is currently used for transcription",
                        model_id
                    ),
                });
            }
        }

        let path = self.model_path(model_id);
        if path.exists() {
            std::fs::remove_file(&path).map_err(|e| AppError::ModelError {
                code: ModelErrorCode::DownloadFailed,
                message: format!("Failed to delete model file: {}", e),
            })?;
        }

        let conn = db.get()?;
        conn.execute(
            "UPDATE whisper_models SET is_downloaded = 0, file_path = NULL WHERE id = ?1",
            rusqlite::params![model_id],
        )
        .map_err(|e| AppError::StorageError {
            code: StorageErrorCode::DatabaseError,
            message: format!("Failed to update model status: {}", e),
        })?;

        Ok(())
    }

    /// Make `model_id` the default. Any failure leaves the previous default in
    /// place: the transaction rolls back when it is dropped uncommitted.
    pub fn set_default_model(model_id: &str, db: &Database) -> Result<(), AppError> {
        let mut conn = db.get()?;
        let tx = conn.transaction()?;
        tx.execute("UPDATE whisper_models SET is_default = 0", [])
            .map_err(|e| AppError::StorageError {
                code: StorageErrorCode::DatabaseError,
                message: format!("Failed to clear model defaults: {}", e),
            })?;

        let updated = tx
            .execute(
                "UPDATE whisper_models SET is_default = 1 WHERE id = ?1 AND is_downloaded = 1",
                rusqlite::params![model_id],
            )
            .map_err(|e| AppError::StorageError {
                code: StorageErrorCode::DatabaseError,
                message: format!("Failed to set default model: {}", e),
            })?;

        if updated == 0 {
            return Err(AppError::ModelError {
                code: ModelErrorCode::NotFound,
                message: format!("Model '{}' not found or not downloaded", model_id),
            });
        }

        tx.commit()?;
        Ok(())
    }
}

// ─── Download implementation ─────────────────────────────────────────────────

impl ModelManager {
    /// Fetch one model, resuming its partial file where the server allows it.
    ///
    /// The partial file is kept on network errors and timeouts, so a later
    /// attempt resumes. It is deleted here on a checksum mismatch, and by
    /// `release_slot` on cancel.
    async fn run_download(
        &self,
        job: &DownloadJob,
        guard: &NetworkGuard,
        idle: Duration,
        cancel: &mut watch::Receiver<bool>,
        progress: &(dyn Fn(DownloadProgressEvent) + Send + Sync),
        db: &Database,
    ) -> Result<(), AppError> {
        let model_id = job.model_id.as_str();
        std::fs::create_dir_all(&self.models_dir)
            .map_err(|e| download_error(format!("Failed to create models directory: {e}")))?;
        let partial_path = self.partial_path(model_id);

        // Ask for what is missing; if that cannot be used, ask once for everything.
        let mut offset = std::fs::metadata(&partial_path).map_or(0, |m| m.len());
        let mut retried = false;
        let (response, total_bytes) = loop {
            let mut request = guard.client().get(&job.url);
            if offset > 0 {
                tracing::info!("Resuming download of '{}' from byte {}", model_id, offset);
                request = request.header(RANGE, format!("bytes={offset}-"));
            }
            let response = next_step(guard.request(request), idle, cancel)
                .await
                .map_err(|stop| stop.into_error(model_id, idle))??;

            match response.status() {
                StatusCode::OK => {
                    // The whole file: start the partial file over.
                    offset = 0;
                    let total = response.content_length().unwrap_or(0);
                    break (response, total);
                }
                StatusCode::PARTIAL_CONTENT => {
                    // Only a range starting where the partial file ends fits it.
                    if let Some((start, total)) = content_range(&response) {
                        if start == offset {
                            break (response, total);
                        }
                    }
                }
                StatusCode::RANGE_NOT_SATISFIABLE if offset > 0 => {
                    // The partial file may already be the whole model.
                    if let Some(expected) = job.checksum() {
                        if file_sha256(&partial_path, cancel).await? == expected {
                            progress(progress_event(model_id, offset, offset));
                            return self.install(model_id, db);
                        }
                    }
                    let _ = std::fs::remove_file(&partial_path);
                }
                status => {
                    return Err(download_error(format!(
                        "HTTP {status} downloading model '{model_id}'"
                    )));
                }
            }
            if retried {
                return Err(download_error(format!(
                    "Unusable partial response downloading model '{model_id}'"
                )));
            }
            retried = true;
            offset = 0;
        };

        let mut throttle = ProgressThrottle::default();
        let mut report = |downloaded| {
            if throttle.should_emit(Instant::now(), downloaded, total_bytes) {
                progress(progress_event(model_id, downloaded, total_bytes));
            }
        };
        let downloaded = receive(
            response,
            &partial_path,
            offset,
            model_id,
            idle,
            cancel,
            &mut report,
        )
        .await?;

        // A range may stop short of the end: keep it and resume from there later.
        if downloaded < total_bytes {
            return Err(download_error(format!(
                "Download of '{model_id}' is incomplete: {downloaded} of {total_bytes} bytes"
            )));
        }
        progress(progress_event(model_id, downloaded, total_bytes));

        if let Some(expected) = job.checksum() {
            let actual = file_sha256(&partial_path, cancel).await?;
            if actual != expected {
                let _ = std::fs::remove_file(&partial_path);
                return Err(AppError::ModelError {
                    code: ModelErrorCode::ChecksumMismatch,
                    message: format!(
                        "SHA256 mismatch for '{}': expected {}, got {}",
                        model_id, expected, actual
                    ),
                });
            }
            tracing::info!("SHA256 verified for model '{}'", model_id);
        } else if job.expected_sha256.is_some() {
            tracing::warn!(
                "Skipping checksum for '{}': stored hash is not SHA256 (64 hex chars)",
                model_id
            );
        }

        self.install(model_id, db)
    }

    /// Move a complete partial file into place and record it.
    fn install(&self, model_id: &str, db: &Database) -> Result<(), AppError> {
        let final_path = self.model_path(model_id);
        std::fs::rename(self.partial_path(model_id), &final_path)
            .map_err(|e| download_error(format!("Failed to finalize model file: {e}")))?;

        let conn = db.get()?;
        conn.execute(
            "UPDATE whisper_models SET is_downloaded = 1, file_path = ?1 WHERE id = ?2",
            rusqlite::params![final_path.to_string_lossy().as_ref(), model_id],
        )
        .map_err(|e| AppError::StorageError {
            code: StorageErrorCode::DatabaseError,
            message: format!("Failed to mark model as downloaded: {}", e),
        })?;

        tracing::info!("Model '{}' downloaded to {:?}", model_id, final_path);
        Ok(())
    }
}

/// Stream the body into the partial file, appending from `offset` (0 starts the
/// file over). Returns the file's new length.
async fn receive(
    mut response: Response,
    partial_path: &Path,
    offset: u64,
    model_id: &str,
    idle: Duration,
    cancel: &mut watch::Receiver<bool>,
    report: &mut (dyn FnMut(u64) + Send),
) -> Result<u64, AppError> {
    let file = std::fs::OpenOptions::new()
        .create(true)
        .write(true)
        .append(offset > 0)
        .truncate(offset == 0)
        .open(partial_path)
        .map_err(|e| download_error(format!("Failed to open partial download file: {e}")))?;
    // Dropping the writer flushes what arrived, so a failure can be resumed.
    let mut writer = std::io::BufWriter::new(file);
    let mut downloaded = offset;

    while let Some(chunk) = next_step(response.chunk(), idle, cancel)
        .await
        .map_err(|stop| stop.into_error(model_id, idle))?
        .map_err(|e| download_error(format!("Download stream error: {e}")))?
    {
        writer
            .write_all(&chunk)
            .map_err(|e| download_error(format!("Failed to write download chunk: {e}")))?;
        downloaded += chunk.len() as u64;
        report(downloaded);
    }

    writer
        .flush()
        .map_err(|e| download_error(format!("Failed to flush download: {e}")))?;
    Ok(downloaded)
}

/// SHA-256 of a file, computed off the async runtime. A cancel stops it early.
async fn file_sha256(path: &Path, cancel: &watch::Receiver<bool>) -> Result<String, AppError> {
    let (path, cancel) = (path.to_path_buf(), cancel.clone());
    tokio::task::spawn_blocking(move || compute_sha256(&path, &cancel))
        .await
        .map_err(|e| download_error(format!("SHA256 task failed: {e}")))?
}

fn compute_sha256(path: &Path, cancel: &watch::Receiver<bool>) -> Result<String, AppError> {
    use std::io::Read;
    let mut file = std::fs::File::open(path)
        .map_err(|e| download_error(format!("Failed to open file for SHA256: {e}")))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 65536];
    loop {
        if *cancel.borrow() {
            return Err(cancelled_error());
        }
        let n = file
            .read(&mut buf)
            .map_err(|e| download_error(format!("SHA256 read error: {e}")))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(format!("{:x}", hasher.finalize()))
}

/// Best-effort available disk space check. Returns None if unavailable.
fn available_disk_bytes(path: &std::path::Path) -> Option<u64> {
    #[cfg(target_os = "macos")]
    {
        // Use `df -k` and parse available blocks
        let output = std::process::Command::new("df")
            .arg("-k")
            .arg(path)
            .output()
            .ok()?;
        let stdout = String::from_utf8(output.stdout).ok()?;
        let line = stdout.lines().nth(1)?;
        let fields: Vec<&str> = line.split_whitespace().collect();
        // df -k: Filesystem  1K-blocks  Used  Available  ...
        let available_kb: u64 = fields.get(3)?.parse().ok()?;
        Some(available_kb * 1024)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = path;
        None // Skip on dev environment
    }
}

// ─── Tests ───────────────────────────────────────────────────────────────────

/// A scripted HTTP server on a loopback port, for download tests.
#[cfg(test)]
pub(crate) mod test_http {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;
    use tokio::sync::mpsc;

    pub(crate) enum Reply {
        /// Send these bytes, then close the connection.
        Send(Vec<u8>),
        /// Send these bytes (possibly none), then stay connected and silent.
        Stall(Vec<u8>),
    }

    /// A response that announces `length` body bytes and carries `body`, which
    /// may be shorter to imitate a dropped or stalled connection.
    pub(crate) fn response(status: &str, headers: &str, length: usize, body: &[u8]) -> Vec<u8> {
        let mut bytes = format!(
            "HTTP/1.1 {status}\r\nConnection: close\r\nContent-Length: {length}\r\n{headers}\r\n"
        )
        .into_bytes();
        bytes.extend_from_slice(body);
        bytes
    }

    pub(crate) fn ok(body: &[u8]) -> Reply {
        Reply::Send(response("200 OK", "", body.len(), body))
    }

    pub(crate) struct Server {
        pub(crate) url: String,
        /// The head of every request received, lowercased.
        requests: mpsc::UnboundedReceiver<String>,
    }

    impl Server {
        /// The next request the server received.
        pub(crate) async fn request(&mut self) -> String {
            tokio::time::timeout(std::time::Duration::from_secs(10), self.requests.recv())
                .await
                .expect("no request arrived")
                .expect("the server stopped")
        }

        /// Whether another request has arrived.
        pub(crate) fn has_request(&mut self) -> bool {
            self.requests.try_recv().is_ok()
        }
    }

    /// Answer one connection per reply, in order.
    pub(crate) async fn serve(replies: Vec<Reply>) -> Server {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/model", listener.local_addr().unwrap());
        let (seen, requests) = mpsc::unbounded_channel();
        tokio::spawn(async move {
            for reply in replies {
                let Ok((mut stream, _)) = listener.accept().await else {
                    return;
                };
                let mut request = Vec::new();
                let mut buf = [0u8; 1024];
                while !request.windows(4).any(|w| w == b"\r\n\r\n") {
                    match stream.read(&mut buf).await {
                        Ok(0) | Err(_) => break,
                        Ok(n) => request.extend_from_slice(&buf[..n]),
                    }
                }
                let _ = seen.send(String::from_utf8_lossy(&request).to_ascii_lowercase());
                match reply {
                    Reply::Send(bytes) => {
                        let _ = stream.write_all(&bytes).await;
                        let _ = stream.shutdown().await;
                    }
                    Reply::Stall(bytes) => {
                        let _ = stream.write_all(&bytes).await;
                        // Hold the socket open without blocking later connections.
                        tokio::spawn(async move {
                            let _open = stream;
                            std::future::pending::<()>().await;
                        });
                    }
                }
            }
        });
        Server { url, requests }
    }
}

#[cfg(test)]
mod tests {
    use super::test_http::{ok, response, serve, Reply};
    use super::*;
    use crate::settings::NetworkPolicy;
    use tokio::sync::mpsc;

    /// For tests that expect a timeout: short, but ample for loopback headers.
    /// All other tests use the production value, so a slow runner cannot trip them.
    const SHORT_IDLE: Duration = Duration::from_millis(300);
    const IDLE: Duration = DOWNLOAD_IDLE_TIMEOUT;
    /// Only reached when a test is about to fail by hanging.
    const HANG: Duration = Duration::from_secs(10);

    fn model_bytes() -> Vec<u8> {
        (0..1000u32).map(|i| (i % 251) as u8).collect()
    }

    fn sha256_hex(data: &[u8]) -> String {
        format!("{:x}", Sha256::digest(data))
    }

    /// Downloads the "tiny" model, expecting `model_bytes()`, into a temp folder.
    struct Harness {
        dir: tempfile::TempDir,
        manager: Arc<ModelManager>,
        db: Arc<Database>,
        sink: EventSink,
        events: mpsc::UnboundedReceiver<DownloadEvent>,
    }

    impl Harness {
        fn new() -> Self {
            let dir = tempfile::tempdir().unwrap();
            let manager = Arc::new(ModelManager::new(dir.path().to_path_buf()));
            let (sender, events) = mpsc::unbounded_channel();
            let sink: EventSink = Arc::new(move |event| {
                let _ = sender.send(event);
            });
            Self {
                dir,
                manager,
                db: Arc::new(test_db()),
                sink,
                events,
            }
        }

        fn start(&self, url: &str, idle: Duration) -> Result<(), AppError> {
            let job = DownloadJob {
                model_id: "tiny".into(),
                url: url.into(),
                expected_sha256: Some(sha256_hex(&model_bytes())),
                file_size_mb: 1,
            };
            // Local-only: these tests cannot reach the real network.
            let guard = Arc::new(NetworkGuard::new(NetworkPolicy::LocalOnly).unwrap());
            ModelManager::spawn_download(
                Arc::clone(&self.manager),
                job,
                guard,
                Arc::clone(&self.db),
                Arc::clone(&self.sink),
                idle,
            )
        }

        async fn next_event(&mut self) -> DownloadEvent {
            tokio::time::timeout(HANG, self.events.recv())
                .await
                .expect("no download event: the download hangs")
                .unwrap()
        }

        /// The next progress event.
        async fn progress(&mut self) -> DownloadProgressEvent {
            match self.next_event().await {
                DownloadEvent::Progress(event) => event,
                DownloadEvent::Complete(_) => panic!("completed without progress"),
                DownloadEvent::Error(event) => panic!("failed: {}", event.error),
            }
        }

        /// How the download ended, and its last progress event.
        async fn finished(&mut self) -> (Result<(), String>, Option<DownloadProgressEvent>) {
            let mut last = None;
            loop {
                match self.next_event().await {
                    DownloadEvent::Progress(event) => last = Some(event),
                    DownloadEvent::Complete(_) => return (Ok(()), last),
                    DownloadEvent::Error(event) => return (Err(event.error), last),
                }
            }
        }

        async fn error(&mut self) -> String {
            self.finished().await.0.expect_err("download should fail")
        }

        /// The error event a download ends with, as the window receives it.
        async fn error_payload(&mut self) -> serde_json::Value {
            loop {
                match self.next_event().await {
                    DownloadEvent::Progress(_) => {}
                    DownloadEvent::Complete(_) => panic!("the download should fail"),
                    DownloadEvent::Error(event) => return serde_json::to_value(event).unwrap(),
                }
            }
        }

        async fn cancel(&self) {
            tokio::time::timeout(HANG, self.manager.cancel_download("tiny"))
                .await
                .expect("cancel hangs")
                .unwrap();
        }

        fn partial(&self) -> Option<Vec<u8>> {
            std::fs::read(self.dir.path().join("tiny.bin.partial")).ok()
        }

        fn write_partial(&self, bytes: &[u8]) {
            std::fs::write(self.dir.path().join("tiny.bin.partial"), bytes).unwrap();
        }

        fn installed(&self) -> Option<Vec<u8>> {
            std::fs::read(self.manager.model_path("tiny")).ok()
        }

        fn marked_downloaded(&self) -> bool {
            ModelManager::list_models(&self.db)
                .unwrap()
                .iter()
                .any(|m| m.id == "tiny" && m.is_downloaded)
        }
    }

    /// Headers for the whole model, its first 100 bytes, then nothing.
    fn stall_after_100_bytes() -> Reply {
        let body = model_bytes();
        Reply::Stall(response("200 OK", "", body.len(), &body[..100]))
    }

    fn partial_content(start: usize, end: usize) -> Reply {
        let body = model_bytes();
        let range = format!("Content-Range: bytes {start}-{end}/{}\r\n", body.len());
        let part = &body[start..=end];
        Reply::Send(response("206 Partial Content", &range, part.len(), part))
    }

    fn range_not_satisfiable() -> Reply {
        let range = format!("Content-Range: bytes */{}\r\n", model_bytes().len());
        Reply::Send(response("416 Range Not Satisfiable", &range, 0, b""))
    }

    #[tokio::test]
    async fn stalled_download_times_out() {
        let server = serve(vec![stall_after_100_bytes()]).await;
        let mut h = Harness::new();
        h.start(&server.url, SHORT_IDLE).unwrap();

        let error = h.error().await;
        assert!(error.contains("stalled"), "{error}");
        assert_eq!(h.partial().unwrap(), model_bytes()[..100]);
    }

    #[tokio::test]
    async fn silent_server_times_out_before_headers() {
        let server = serve(vec![Reply::Stall(Vec::new())]).await;
        let mut h = Harness::new();
        h.start(&server.url, SHORT_IDLE).unwrap();

        let error = h.error().await;
        assert!(error.contains("stalled"), "{error}");
    }

    #[tokio::test]
    async fn stalled_download_can_be_cancelled() {
        let server = serve(vec![stall_after_100_bytes()]).await;
        let mut h = Harness::new();
        h.start(&server.url, IDLE).unwrap();
        h.progress().await;

        h.cancel().await;

        // Cancel returns after the clean-up, not before it.
        assert_eq!(h.partial(), None);
        let error = h.error().await;
        assert!(error.contains("cancelled"), "{error}");
    }

    #[tokio::test]
    async fn download_waiting_for_headers_can_be_cancelled() {
        let mut server = serve(vec![Reply::Stall(Vec::new())]).await;
        let mut h = Harness::new();
        h.write_partial(b"from an earlier attempt");
        h.start(&server.url, IDLE).unwrap();
        server.request().await;

        h.cancel().await;

        assert_eq!(h.partial(), None);
        assert!(h.error().await.contains("cancelled"));
    }

    /// The window shows no failure for a download the user stopped.
    #[tokio::test]
    async fn only_a_cancelled_download_is_reported_as_cancelled() {
        let server = serve(vec![
            stall_after_100_bytes(),
            Reply::Send(response("503 Service Unavailable", "", 0, b"")),
        ])
        .await;
        let mut h = Harness::new();

        h.start(&server.url, IDLE).unwrap();
        h.progress().await;
        h.cancel().await;
        let stopped = h.error_payload().await;
        assert_eq!(stopped["cancelled"], true, "{stopped}");
        assert_eq!(stopped["modelId"], "tiny");
        assert_eq!(stopped["error"], cancelled_error().to_string());

        h.start(&server.url, IDLE).unwrap();
        let failed = h.error_payload().await;
        assert_eq!(failed["cancelled"], false, "{failed}");
        assert!(
            failed["error"].as_str().unwrap().contains("503"),
            "{failed}"
        );
    }

    #[tokio::test]
    async fn new_download_can_start_after_cancel() {
        let body = model_bytes();
        let server = serve(vec![stall_after_100_bytes(), ok(&body)]).await;
        let mut h = Harness::new();
        h.start(&server.url, IDLE).unwrap();
        h.progress().await;
        let busy = h.start(&server.url, IDLE).unwrap_err().to_string();
        assert!(busy.contains("already in progress"), "{busy}");

        h.cancel().await;
        h.start(&server.url, IDLE)
            .expect("the slot is free once cancel returns");

        assert!(h.error().await.contains("cancelled"));
        let (outcome, last) = h.finished().await;
        outcome.unwrap();
        let last = last.expect("a final progress event");
        assert_eq!((last.bytes_downloaded, last.total_bytes), (1000, 1000));
        assert_eq!(last.percentage, 1.0);
        assert_eq!(h.installed().unwrap(), body);
        assert!(h.marked_downloaded());
        assert!(
            h.manager.cancel_download("tiny").await.is_err(),
            "slot free"
        );
    }

    #[tokio::test]
    async fn partial_is_kept_after_network_error() {
        let body = model_bytes();
        let mut server = serve(vec![
            // The connection drops after 100 bytes.
            Reply::Send(response("200 OK", "", body.len(), &body[..100])),
            Reply::Send(response("503 Service Unavailable", "", 0, b"")),
            partial_content(100, 999),
        ])
        .await;
        let mut h = Harness::new();

        h.start(&server.url, IDLE).unwrap();
        h.error().await;
        assert_eq!(h.partial().unwrap(), body[..100]);

        h.start(&server.url, IDLE).unwrap();
        assert!(h.error().await.contains("503"));
        assert_eq!(h.partial().unwrap(), body[..100]);

        h.start(&server.url, IDLE).unwrap();
        h.finished().await.0.unwrap();
        assert_eq!(h.installed().unwrap(), body);
        server.request().await;
        server.request().await;
        let resumed = server.request().await;
        assert!(resumed.contains("range: bytes=100-"), "{resumed}");
    }

    #[tokio::test]
    async fn full_response_restarts_partial() {
        let body = model_bytes();
        // The server ignores the Range header and sends everything.
        let mut server = serve(vec![ok(&body)]).await;
        let mut h = Harness::new();
        h.write_partial(b"stale bytes");

        h.start(&server.url, IDLE).unwrap();
        h.finished().await.0.unwrap();

        assert_eq!(h.installed().unwrap(), body);
        assert!(server.request().await.contains("range: bytes=11-"));
    }

    #[tokio::test]
    async fn partial_response_with_wrong_start_is_not_appended() {
        let body = model_bytes();
        let mut server = serve(vec![partial_content(50, 999), ok(&body)]).await;
        let mut h = Harness::new();
        h.write_partial(&body[..100]);

        h.start(&server.url, IDLE).unwrap();
        h.finished().await.0.unwrap();

        assert_eq!(h.installed().unwrap(), body);
        server.request().await;
        let second = server.request().await;
        assert!(!second.contains("range:"), "{second}");
    }

    #[tokio::test]
    async fn short_partial_response_keeps_the_partial() {
        let body = model_bytes();
        let server = serve(vec![partial_content(100, 199)]).await;
        let mut h = Harness::new();
        h.write_partial(&body[..100]);

        h.start(&server.url, IDLE).unwrap();
        let error = h.error().await;

        assert!(error.contains("incomplete"), "{error}");
        assert_eq!(h.partial().unwrap(), body[..200]);
    }

    #[tokio::test]
    async fn complete_partial_is_finalised_on_416() {
        let body = model_bytes();
        let mut server = serve(vec![range_not_satisfiable()]).await;
        let mut h = Harness::new();
        h.write_partial(&body);

        h.start(&server.url, IDLE).unwrap();
        let (outcome, last) = h.finished().await;

        outcome.unwrap();
        assert_eq!(last.expect("a final progress event").percentage, 1.0);
        assert_eq!(h.installed().unwrap(), body);
        assert!(h.marked_downloaded());
        assert!(server.request().await.contains("range: bytes=1000-"));
        assert!(!server.has_request(), "no second request");
    }

    #[tokio::test]
    async fn wrong_partial_is_downloaded_again_after_416() {
        let body = model_bytes();
        let mut server = serve(vec![range_not_satisfiable(), ok(&body)]).await;
        let mut h = Harness::new();
        h.write_partial(&[7u8; 1000]);

        h.start(&server.url, IDLE).unwrap();
        h.finished().await.0.unwrap();

        assert_eq!(h.installed().unwrap(), body);
        server.request().await;
        let second = server.request().await;
        assert!(!second.contains("range:"), "{second}");
    }

    #[tokio::test]
    async fn checksum_mismatch_deletes_partial() {
        let server = serve(vec![ok(&[7u8; 1000])]).await;
        let mut h = Harness::new();

        h.start(&server.url, IDLE).unwrap();
        let error = h.error().await;

        assert!(error.contains("SHA256 mismatch"), "{error}");
        assert_eq!(h.partial(), None);
        assert_eq!(h.installed(), None);
    }

    #[test]
    fn progress_is_throttled() {
        let start = Instant::now();
        let mut throttle = ProgressThrottle::default();
        // 10,000 chunks over one second, 0% to 100%.
        let emitted = (0..=10_000u64)
            .filter(|&i| throttle.should_emit(start + Duration::from_micros(i * 100), i, 10_000))
            .count();
        assert!((100..=111).contains(&emitted), "{emitted} events");

        // Without a known size only the clock counts.
        let mut throttle = ProgressThrottle::default();
        let emitted = (0..=10_000u64)
            .filter(|&i| throttle.should_emit(start + Duration::from_micros(i * 100), i, 0))
            .count();
        assert_eq!(emitted, 11);
    }

    #[test]
    fn disk_check_counts_the_partial_download() {
        assert_eq!(required_disk_bytes(100, 0), 110 * 1024 * 1024);
        assert_eq!(required_disk_bytes(100, 60 * 1024 * 1024), 50 * 1024 * 1024);
        assert_eq!(required_disk_bytes(1, u64::MAX), 0);
    }

    #[test]
    fn content_range_is_parsed() {
        assert_eq!(parse_content_range("bytes 100-999/1000"), Some((100, 1000)));
        assert_eq!(parse_content_range("bytes 100-999/*"), Some((100, 1000)));
        for bad in [
            "bytes */1000",
            "bytes 5-1/10",
            "bytes 0-10/10",
            "100-999/1000",
            "",
        ] {
            assert_eq!(parse_content_range(bad), None, "{bad:?}");
        }
    }

    #[test]
    fn checksum_stops_when_cancelled() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("model");
        std::fs::write(&file, b"abc").unwrap();
        let (cancel, cancelled) = watch::channel(false);
        assert_eq!(
            compute_sha256(&file, &cancelled).unwrap(),
            sha256_hex(b"abc")
        );

        cancel.send_replace(true);
        let error = compute_sha256(&file, &cancelled).unwrap_err().to_string();
        assert!(error.contains("cancelled"), "{error}");
    }

    fn test_db() -> Database {
        let mut conn = rusqlite::Connection::open_in_memory().unwrap();
        crate::database::migrations::run(&mut conn).unwrap();
        Database::new(conn)
    }

    fn default_model(db: &Database) -> Option<String> {
        ModelManager::list_models(db)
            .unwrap()
            .into_iter()
            .find(|model| model.is_default)
            .map(|model| model.id)
    }

    #[test]
    fn set_default_model_is_atomic() {
        let db = test_db();
        db.get()
            .unwrap()
            .execute_batch(
                "UPDATE whisper_models SET is_downloaded = 1 WHERE id = 'base';
                 UPDATE whisper_models SET is_default = (id = 'base');",
            )
            .unwrap();

        // Not downloaded: rejected, and the old default stays.
        assert!(ModelManager::set_default_model("small", &db).is_err());
        assert_eq!(default_model(&db).as_deref(), Some("base"));

        // Setting the new default fails in the database: clearing the old one is undone.
        db.get()
            .unwrap()
            .execute_batch(
                "UPDATE whisper_models SET is_downloaded = 1 WHERE id = 'small';
                 CREATE TRIGGER fail_new_default BEFORE UPDATE OF is_default ON whisper_models
                 WHEN NEW.is_default = 1 BEGIN SELECT RAISE(ABORT, 'disk error'); END;",
            )
            .unwrap();
        assert!(ModelManager::set_default_model("small", &db).is_err());
        assert_eq!(default_model(&db).as_deref(), Some("base"));
    }

    #[test]
    fn test_model_path_format() {
        let m = ModelManager::new(PathBuf::from("/models"));
        assert_eq!(m.model_path("tiny"), PathBuf::from("/models/tiny.bin"));
        assert_eq!(
            m.partial_path("tiny.en"),
            PathBuf::from("/models/tiny.en.bin.partial")
        );
    }

    #[test]
    fn test_is_downloaded_nonexistent() {
        let m = ModelManager::new(PathBuf::from("/nonexistent/path/does/not/exist"));
        assert!(!m.is_downloaded("tiny"));
    }

    #[tokio::test]
    async fn test_cancel_no_active_download() {
        let m = ModelManager::new(PathBuf::from("/models"));
        let result = m.cancel_download("tiny").await;
        assert!(result.is_err());
        match result.unwrap_err() {
            AppError::ModelError {
                code: ModelErrorCode::NotFound,
                ..
            } => {}
            other => panic!("Expected NotFound, got {:?}", other),
        }
    }

    #[test]
    fn test_start_download_one_at_a_time() {
        let m = ModelManager::new(PathBuf::from("/models"));
        let job = |id: &str| DownloadJob {
            model_id: id.into(),
            url: String::new(),
            expected_sha256: None,
            file_size_mb: 0,
        };

        let _running = m.reserve_slot(&job("tiny")).unwrap();

        let error = m.reserve_slot(&job("base")).unwrap_err().to_string();
        assert!(error.contains("already in progress"), "{error}");
    }
}
