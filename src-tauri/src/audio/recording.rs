//! Recording lifecycle: start, pause, stop, capture failures, shutdown and
//! recovery of recordings that were cut short.
//!
//! Everything that needs a running app goes through [`RecordingHost`], and
//! everything that needs an audio device through [`Capture`], so the rules in
//! this file are tested without either.

use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};
use uuid::Uuid;

use crate::audio::combined::CombinedCapture;
use crate::audio::mic::{self, CaptureFailure, MicRecorder};
#[cfg(target_os = "windows")]
use crate::audio::system_audio::wasapi_loopback::SystemAudioCapture;
use crate::database::recordings::NewRecording;
use crate::database::{self, Database};
use crate::error::{AppError, AudioErrorCode};

/// Longest time an exiting process waits for a recording to be saved. What is
/// not saved by then is recovered at the next start.
const EXIT_BUDGET: Duration = Duration::from_secs(10);

/// How often a running recording is checked for a capture failure.
const SUPERVISION_INTERVAL: Duration = Duration::from_millis(250);

/// Supervision rounds between two syncs of the audio files to the disk.
const SYNC_EVERY_ROUNDS: u32 = 20;

const MARKER_SUFFIX: &str = ".recording.json";

const NOT_RECORDING: &str = "Not recording";
const STOPPED_DURING_START: &str = "The recording was stopped before it started";

/// Recording status as the UI knows it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum RecordingStatus {
    Idle,
    Recording,
    Paused,
    Stopping,
}

/// Where the manager really is. Unlike [`RecordingStatus`] this has a
/// `Starting` phase, which must not reach the UI.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Phase {
    Idle,
    Starting,
    Recording,
    Paused,
    Stopping,
}

impl Phase {
    fn status(self) -> RecordingStatus {
        match self {
            Phase::Idle | Phase::Starting => RecordingStatus::Idle,
            Phase::Recording => RecordingStatus::Recording,
            Phase::Paused => RecordingStatus::Paused,
            Phase::Stopping => RecordingStatus::Stopping,
        }
    }

    fn is_capturing(self) -> bool {
        matches!(self, Phase::Recording | Phase::Paused)
    }
}

/// Whether the process must not exit yet because a recording is being made,
/// opened or saved.
fn exit_requires_finalization(phase: Phase) -> bool {
    match phase {
        Phase::Idle => false,
        Phase::Starting | Phase::Recording | Phase::Paused | Phase::Stopping => true,
    }
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum AudioSource {
    Microphone,
    System,
    Both,
}

impl AudioSource {
    pub fn as_db_str(&self) -> &str {
        match self {
            AudioSource::Microphone => "mic",
            AudioSource::System => "system",
            AudioSource::Both => "both",
        }
    }

    fn as_transcript_source_type(&self) -> &str {
        match self {
            AudioSource::Both => "meeting",
            _ => self.as_db_str(),
        }
    }
}

impl std::str::FromStr for AudioSource {
    type Err = AppError;
    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s {
            "Microphone" | "mic" => Ok(AudioSource::Microphone),
            "System" | "system" => Ok(AudioSource::System),
            "Both" | "both" => Ok(AudioSource::Both),
            _ => Err(AppError::AudioError {
                code: AudioErrorCode::CaptureFailure,
                message: format!("Unknown audio source: {}", s),
            }),
        }
    }
}

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordingLevelEvent {
    pub level_db: f32,
    pub duration_ms: u64,
    pub status: RecordingStatus,
}

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordingStatusEvent {
    pub status: RecordingStatus,
    pub recording_id: Option<String>,
}

/// Result of stopping a recording — includes the placeholder transcript id
/// so the frontend can pass it to `transcribe_file` to reuse the same row
/// instead of creating a duplicate.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StopRecordingResult {
    pub audio_path: String,
    pub transcript_id: String,
    pub recording_id: String,
}

/// Payload of `recording:error`: a capture ended by itself. `transcript_id` is
/// the saved partial recording, or `None` when nothing could be saved.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordingErrorEvent {
    pub recording_id: String,
    pub transcript_id: Option<String>,
    pub reason: String,
}

fn capture_error(message: impl Into<String>) -> AppError {
    AppError::AudioError {
        code: AudioErrorCode::CaptureFailure,
        message: message.into(),
    }
}

/// True for the errors `stop` returns when there was nothing left to stop.
pub fn is_stale_stop(error: &AppError) -> bool {
    matches!(
        error,
        AppError::AudioError { message, .. }
            if message == NOT_RECORDING || message == STOPPED_DURING_START
    )
}

// ─── Files on disk ───────────────────────────────────────────────────────────

/// Audio files of one recording.
#[derive(Debug, Clone, PartialEq, Eq)]
struct RecordingFiles {
    audio: PathBuf,
    system: Option<PathBuf>,
}

impl RecordingFiles {
    fn new(dir: &Path, id: &str, source: &AudioSource) -> Self {
        let mic_half = dir.join(format!("{id}_mic.wav"));
        let system = dir.join(format!("{id}_system.wav"));
        match source {
            AudioSource::Microphone => Self {
                audio: dir.join(format!("{id}.wav")),
                system: None,
            },
            AudioSource::System => Self {
                audio: system,
                system: None,
            },
            AudioSource::Both => Self {
                audio: mic_half,
                system: Some(system),
            },
        }
    }

    fn iter(&self) -> impl Iterator<Item = &PathBuf> {
        std::iter::once(&self.audio).chain(self.system.as_ref())
    }

    fn remove(&self) {
        self.iter().for_each(|path| remove_file(path));
    }

    /// Push written audio out of the OS cache, so it survives a power loss.
    fn sync(&self) {
        for path in self.iter().filter(|path| path.is_file()) {
            let synced = std::fs::OpenOptions::new()
                .write(true)
                .open(path)
                .and_then(|file| file.sync_data());
            if let Err(error) = synced {
                tracing::debug!(%error, path = %path.display(), "failed to sync recording");
            }
        }
    }
}

fn remove_file(path: &Path) {
    match std::fs::remove_file(path) {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => {
            tracing::warn!(%error, path = %path.display(), "failed to remove recording file");
        }
        _ => {}
    }
}

/// Sidecar file that exists from the start of a recording until its database
/// rows are committed. Only recordings with a marker are ever recovered; any
/// other WAV file may belong to a recording the user deleted.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct Marker {
    source: String,
    device_id: Option<String>,
    started_at: i64,
}

fn marker_path(dir: &Path, id: &str) -> PathBuf {
    dir.join(format!("{id}{MARKER_SUFFIX}"))
}

fn write_marker(dir: &Path, id: &str, marker: &Marker) -> std::io::Result<()> {
    let mut file = std::fs::File::create(marker_path(dir, id))?;
    file.write_all(&serde_json::to_vec(marker)?)?;
    file.sync_all()
}

/// Ids of the recordings that were never completed.
fn interrupted_recordings(dir: &Path) -> Vec<String> {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    entries
        .filter_map(|entry| entry.ok()?.file_name().into_string().ok())
        .filter_map(|name| name.strip_suffix(MARKER_SUFFIX).map(str::to_owned))
        .filter(|id| Uuid::parse_str(id).is_ok())
        .collect()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct WavInfo {
    frames: u64,
    sample_rate: u32,
    channels: u16,
}

impl WavInfo {
    fn duration_ms(&self) -> u64 {
        self.frames * 1000 / u64::from(self.sample_rate.max(1))
    }
}

/// Make the header of a WAV file match the audio that is really in the file.
/// Returns `None` when the file holds no complete frame.
fn repair_wav(path: &Path) -> Result<Option<WavInfo>, AppError> {
    let mut file = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(path)?;
    let file_len = file.metadata()?.len();
    let invalid = || AppError::AudioError {
        code: AudioErrorCode::InvalidAudioFormat,
        message: format!("'{}' is not a WAV recording", path.display()),
    };

    let mut riff = [0u8; 12];
    if file_len < riff.len() as u64 {
        return Ok(None);
    }
    file.read_exact(&mut riff)?;
    if &riff[0..4] != b"RIFF" || &riff[8..12] != b"WAVE" {
        return Err(invalid());
    }

    // (channels, sample rate, bytes per frame)
    let mut format: Option<(u16, u32, u16)> = None;
    let mut position = riff.len() as u64;
    loop {
        if position + 8 > file_len {
            return Ok(None);
        }
        let mut chunk = [0u8; 8];
        file.seek(SeekFrom::Start(position))?;
        file.read_exact(&mut chunk)?;
        let size = u32::from_le_bytes([chunk[4], chunk[5], chunk[6], chunk[7]]);
        position += 8;

        if &chunk[0..4] == b"data" {
            break;
        }
        if &chunk[0..4] == b"fmt " {
            if position + 16 > file_len {
                return Ok(None);
            }
            let mut fmt = [0u8; 16];
            file.read_exact(&mut fmt)?;
            format = Some((
                u16::from_le_bytes([fmt[2], fmt[3]]),
                u32::from_le_bytes([fmt[4], fmt[5], fmt[6], fmt[7]]),
                u16::from_le_bytes([fmt[12], fmt[13]]),
            ));
        }
        // Chunks are padded to an even size.
        position += u64::from(size) + u64::from(size % 2);
    }

    let (channels, sample_rate, block_align) = format
        .filter(|&(channels, rate, block)| channels > 0 && rate > 0 && block > 0)
        .ok_or_else(invalid)?;
    let block = u64::from(block_align);
    let max_data = u64::from(u32::MAX) - position;
    let frames = (file_len - position).min(max_data) / block;
    if frames == 0 {
        return Ok(None);
    }

    let data_len = frames * block;
    let end = position + data_len;
    if end < file_len {
        file.set_len(end)?;
    }
    file.seek(SeekFrom::Start(4))?;
    file.write_all(&((end - 8) as u32).to_le_bytes())?;
    file.seek(SeekFrom::Start(position - 4))?;
    file.write_all(&(data_len as u32).to_le_bytes())?;
    file.sync_all()?;

    Ok(Some(WavInfo {
        frames,
        sample_rate,
        channels,
    }))
}

/// Repair one file of a recording; a file without any audio is deleted.
fn salvage_file(path: &Path) -> Result<Option<WavInfo>, AppError> {
    if !path.is_file() {
        return Ok(None);
    }
    let info = repair_wav(path)?;
    if info.is_none() {
        remove_file(path);
    }
    Ok(info)
}

/// Repair whatever a recording left on disk. Returns `None` when it holds no
/// audio at all, and an error when nothing could be saved or the first file may
/// still be readable later.
fn salvage(files: &RecordingFiles) -> Result<Option<(RecordingFiles, WavInfo)>, AppError> {
    let audio = salvage_file(&files.audio);
    // One unreadable half must not cost the user the other one.
    let system = match &files.system {
        Some(path) => salvage_file(path)
            .unwrap_or_else(|error| {
                tracing::warn!(%error, "system audio could not be recovered");
                None
            })
            .map(|info| (path.clone(), info)),
        None => None,
    };
    let audio = match audio {
        Ok(info) => info,
        // A file that is not a WAV stays that way, so the other half is saved
        // without it and it is left on disk. Any other failure may pass: it is
        // returned, the marker stays and the next start tries again.
        Err(
            error @ AppError::AudioError {
                code: AudioErrorCode::InvalidAudioFormat,
                ..
            },
        ) if system.is_some() => {
            tracing::warn!(%error, "microphone audio could not be recovered");
            None
        }
        Err(error) => return Err(error),
    };
    Ok(match (audio, system) {
        (Some(info), system) => Some((
            RecordingFiles {
                audio: files.audio.clone(),
                system: system.map(|(path, _)| path),
            },
            info,
        )),
        (None, Some((path, info))) => Some((
            RecordingFiles {
                audio: path,
                system: None,
            },
            info,
        )),
        (None, None) => None,
    })
}

/// Database form of a finished recording. `at` names it in the library.
fn new_recording(
    id: &str,
    source: &AudioSource,
    device_id: Option<&str>,
    files: &RecordingFiles,
    audio: (u64, u32, u16),
    at: chrono::DateTime<chrono::Local>,
) -> NewRecording {
    let (duration_ms, sample_rate, channels) = audio;
    NewRecording {
        id: id.to_owned(),
        source: source.as_db_str().to_owned(),
        transcript_source_type: source.as_transcript_source_type().to_owned(),
        title: format!("Recording {}", at.format("%Y-%m-%d %H:%M")),
        device_id: device_id.map(str::to_owned),
        audio_path: files.audio.to_string_lossy().into_owned(),
        system_audio_path: files
            .system
            .as_ref()
            .map(|path| path.to_string_lossy().into_owned()),
        duration_ms: duration_ms as i64,
        sample_rate: i64::from(sample_rate),
        channels: i64::from(channels),
        created_at: None,
    }
}

/// When an interrupted recording was started: what its marker says, else when
/// its audio file was created, else now.
fn recording_start(marker: Option<&Marker>, audio: &Path) -> chrono::DateTime<chrono::Local> {
    marker
        .and_then(|marker| chrono::DateTime::from_timestamp(marker.started_at, 0))
        .map(|time| time.with_timezone(&chrono::Local))
        .or_else(|| Some(std::fs::metadata(audio).ok()?.created().ok()?.into()))
        .unwrap_or_else(chrono::Local::now)
}

/// Finish one recording that was cut short. Returns whether it was added to
/// the library. On an error the marker stays, so the next start tries again.
fn recover_recording<H: RecordingHost>(host: &H, dir: &Path, id: &str) -> Result<bool, AppError> {
    let marker_file = marker_path(dir, id);
    if host.is_saved(id)? {
        remove_file(&marker_file);
        return Ok(false);
    }

    // The marker itself may be damaged; its name still identifies the files.
    let marker: Option<Marker> = std::fs::read(&marker_file)
        .ok()
        .and_then(|json| serde_json::from_slice(&json).ok());
    let source = marker
        .as_ref()
        .and_then(|marker| marker.source.parse().ok())
        .unwrap_or_else(|| {
            [AudioSource::Both, AudioSource::Microphone]
                .into_iter()
                .find(|source| RecordingFiles::new(dir, id, source).audio.is_file())
                .unwrap_or(AudioSource::System)
        });

    let files = RecordingFiles::new(dir, id, &source);
    let Some((files, info)) = salvage(&files)? else {
        remove_file(&marker_file);
        return Ok(false);
    };

    let started_at = recording_start(marker.as_ref(), &files.audio);
    let mut recording = new_recording(
        id,
        &source,
        marker
            .as_ref()
            .and_then(|marker| marker.device_id.as_deref()),
        &files,
        (info.duration_ms(), info.sample_rate, info.channels),
        started_at,
    );
    // Listed by when it was made, and marked so that the user knows that it
    // was not stopped normally.
    recording.title.push_str(" (recovered)");
    recording.created_at = Some(started_at.timestamp());
    host.save(&recording)?;
    remove_file(&marker_file);
    Ok(true)
}

/// Recover each recording on its own: one failure does not stop the others.
/// Returns how many were added to the library.
fn recover_recordings<H: RecordingHost>(host: &H, dir: &Path, ids: &[String]) -> usize {
    ids.iter()
        .filter(|id| match recover_recording(host, dir, id) {
            Ok(recovered) => {
                tracing::info!(recording_id = %id, recovered, "handled an interrupted recording");
                recovered
            }
            Err(error) => {
                tracing::error!(recording_id = %id, %error, "failed to recover a recording");
                false
            }
        })
        .count()
}

// ─── Capture and host interfaces ─────────────────────────────────────────────

/// A running audio capture.
trait Capture {
    fn pause(&self);
    fn resume(&self);
    fn level_db(&self) -> f32;
    fn duration_ms(&self) -> u64;
    fn sample_rate(&self) -> u32;
    fn channels(&self) -> u16;
    /// Why the capture ended by itself, if it did.
    fn failure(&self) -> Option<CaptureFailure>;
    /// Release the device and complete the files.
    fn stop(self: Box<Self>) -> Result<RecordingFiles, AppError>;
}

impl Capture for MicRecorder {
    fn pause(&self) {
        MicRecorder::pause(self);
    }
    fn resume(&self) {
        MicRecorder::resume(self);
    }
    fn level_db(&self) -> f32 {
        self.get_level_db()
    }
    fn duration_ms(&self) -> u64 {
        MicRecorder::duration_ms(self)
    }
    fn sample_rate(&self) -> u32 {
        MicRecorder::sample_rate(self)
    }
    fn channels(&self) -> u16 {
        MicRecorder::channels(self)
    }
    fn failure(&self) -> Option<CaptureFailure> {
        MicRecorder::failure(self)
    }
    fn stop(self: Box<Self>) -> Result<RecordingFiles, AppError> {
        MicRecorder::stop(*self).map(|audio| RecordingFiles {
            audio,
            system: None,
        })
    }
}

#[cfg(target_os = "windows")]
impl Capture for SystemAudioCapture {
    fn pause(&self) {
        SystemAudioCapture::pause(self);
    }
    fn resume(&self) {
        SystemAudioCapture::resume(self);
    }
    fn level_db(&self) -> f32 {
        self.get_level_db()
    }
    fn duration_ms(&self) -> u64 {
        SystemAudioCapture::duration_ms(self)
    }
    fn sample_rate(&self) -> u32 {
        SystemAudioCapture::sample_rate(self)
    }
    fn channels(&self) -> u16 {
        SystemAudioCapture::channels(self)
    }
    /// The loopback capture reports no errors of its own; only its length cap
    /// is visible from outside.
    fn failure(&self) -> Option<CaptureFailure> {
        (SystemAudioCapture::duration_ms(self) >= mic::MAX_RECORDING_DURATION_SECS * 1000)
            .then_some(CaptureFailure::LimitReached)
    }
    fn stop(self: Box<Self>) -> Result<RecordingFiles, AppError> {
        SystemAudioCapture::stop(*self).map(|audio| RecordingFiles {
            audio,
            system: None,
        })
    }
}

impl Capture for CombinedCapture {
    fn pause(&self) {
        CombinedCapture::pause(self);
    }
    fn resume(&self) {
        CombinedCapture::resume(self);
    }
    fn level_db(&self) -> f32 {
        self.get_mic_level_db()
    }
    fn duration_ms(&self) -> u64 {
        CombinedCapture::duration_ms(self)
    }
    fn sample_rate(&self) -> u32 {
        self.mic_sample_rate()
    }
    fn channels(&self) -> u16 {
        self.mic_channels()
    }
    fn failure(&self) -> Option<CaptureFailure> {
        CombinedCapture::failure(self)
    }
    fn stop(self: Box<Self>) -> Result<RecordingFiles, AppError> {
        CombinedCapture::stop(*self).map(|(audio, system)| RecordingFiles { audio, system })
    }
}

fn open_capture(
    source: &AudioSource,
    device_id: Option<&str>,
    files: &RecordingFiles,
) -> Result<Box<dyn Capture>, AppError> {
    match (source, &files.system) {
        (AudioSource::Both, Some(system)) => {
            let capture = CombinedCapture::new(device_id, files.audio.clone(), system.clone())?;
            capture.start()?;
            Ok(Box::new(capture))
        }
        #[cfg(target_os = "windows")]
        (AudioSource::System, _) => {
            let capture = SystemAudioCapture::new(files.audio.clone())?;
            capture.start()?;
            Ok(Box::new(capture))
        }
        #[cfg(not(target_os = "windows"))]
        (AudioSource::System, _) => Err(capture_error(
            "System audio capture not supported on this platform",
        )),
        _ => {
            let device = mic::get_device_by_id(device_id)?;
            let recorder = MicRecorder::new(&device, files.audio.clone())?;
            recorder.start()?;
            Ok(Box::new(recorder))
        }
    }
}

/// What the manager needs from the application around it. None of these may
/// wait for the main thread: it can be waiting for the manager during exit.
trait RecordingHost {
    fn emit_status(&self, event: RecordingStatusEvent);
    fn emit_error(&self, event: RecordingErrorEvent);
    /// Store the recording with its placeholder transcript; returns the
    /// transcript id.
    fn save(&self, recording: &NewRecording) -> Result<String, AppError>;
    fn is_saved(&self, recording_id: &str) -> Result<bool, AppError>;
}

impl RecordingHost for AppHandle {
    fn emit_status(&self, event: RecordingStatusEvent) {
        let tray_state = match event.status {
            RecordingStatus::Recording => crate::tray::TrayState::Recording,
            RecordingStatus::Paused => crate::tray::TrayState::Paused,
            RecordingStatus::Idle | RecordingStatus::Stopping => crate::tray::TrayState::Idle,
        };
        let _ = self.emit("recording:status", event);
        crate::tray::update_tray_state(self, tray_state);
    }

    fn emit_error(&self, event: RecordingErrorEvent) {
        let _ = self.emit("recording:error", event);
    }

    fn save(&self, recording: &NewRecording) -> Result<String, AppError> {
        let db = self.state::<Arc<Database>>();
        let mut conn = db.get()?;
        database::recordings::insert_with_transcript(&mut conn, recording)
    }

    fn is_saved(&self, recording_id: &str) -> Result<bool, AppError> {
        let db = self.state::<Arc<Database>>();
        let conn = db.get()?;
        Ok(database::recordings::get_by_id(&conn, recording_id)?.is_some())
    }
}

// ─── Manager ─────────────────────────────────────────────────────────────────

struct ActiveRecording {
    capture: Box<dyn Capture>,
    dir: PathBuf,
    files: RecordingFiles,
    source: AudioSource,
    device_id: Option<String>,
}

struct RecordingManagerInner {
    phase: Phase,
    active: Option<ActiveRecording>,
    recording_id: Option<String>,
    /// Requests made while the device was still being opened.
    stop_requested: bool,
    pause_requested: bool,
    /// Set once the process is exiting; no recording may start after that.
    exit_deadline: Option<Instant>,
}

// Safety: RecordingManager protects all access to RecordingManagerInner through
// a single std::sync::Mutex, ensuring atomic state transitions. cpal::Stream
// is !Send because platform audio backends (WASAPI/COM on Windows, CoreAudio
// on macOS) may use thread-local state. In practice, Tauri command handlers run
// on a tokio thread pool and the Mutex ensures exclusive access. cpal internally
// initializes COM per-thread on Windows. The stream callbacks run on cpal's own
// audio thread, not through the Mutex. We only call play()/pause() and drop
// through the Mutex, which are safe across threads in cpal's WASAPI backend.
unsafe impl Send for RecordingManager {}
unsafe impl Sync for RecordingManager {}

pub struct RecordingManager {
    inner: Mutex<RecordingManagerInner>,
    /// Signalled when a start or stop has settled.
    settled: Condvar,
    /// Keeps published statuses in order; never taken while `inner` is held.
    publishing: Mutex<()>,
}

/// Whether a recording still needs supervision.
#[derive(Debug, PartialEq, Eq)]
enum Supervision {
    Continue,
    Done,
}

impl Default for RecordingManager {
    fn default() -> Self {
        Self::new()
    }
}

impl RecordingManager {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(RecordingManagerInner {
                phase: Phase::Idle,
                active: None,
                recording_id: None,
                stop_requested: false,
                pause_requested: false,
                exit_deadline: None,
            }),
            settled: Condvar::new(),
            publishing: Mutex::new(()),
        }
    }

    pub fn start(
        &self,
        app: &AppHandle,
        source: AudioSource,
        device_id: Option<String>,
    ) -> Result<String, AppError> {
        let dir = recordings_dir(app)?;
        std::fs::create_dir_all(&dir)?;

        let id = self.start_with(app, &dir, source, device_id, open_capture)?;
        supervise(app.clone(), id.clone());
        Ok(id)
    }

    /// Finalize the audio files and the database rows, then report `idle`.
    ///
    /// While the device is still being opened there is nothing to save: the
    /// start is told to give the device up, and this returns an error that
    /// [`is_stale_stop`] recognises.
    pub fn stop(&self, app: &AppHandle) -> Result<StopRecordingResult, AppError> {
        self.finish(app, None)
    }

    pub fn pause(&self, app: &AppHandle) -> Result<(), AppError> {
        self.pause_with(app)
    }

    pub fn resume(&self, app: &AppHandle) -> Result<(), AppError> {
        self.resume_with(app)
    }

    pub fn get_level(&self) -> RecordingLevelEvent {
        let inner = self.lock();
        let (level_db, duration_ms) = inner.active.as_ref().map_or((-60.0, 0), |active| {
            (active.capture.level_db(), active.capture.duration_ms())
        });
        RecordingLevelEvent {
            level_db,
            duration_ms,
            status: inner.phase.status(),
        }
    }

    pub fn status(&self) -> RecordingStatus {
        self.lock().phase.status()
    }

    /// True from the moment a recording is requested until it is saved.
    pub fn is_busy(&self) -> bool {
        self.lock().phase != Phase::Idle
    }

    fn lock(&self) -> MutexGuard<'_, RecordingManagerInner> {
        self.inner.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Report the current status. Reading it here, instead of passing it in,
    /// means the last event always matches the real state even when several
    /// threads report at once.
    fn publish<H: RecordingHost>(&self, host: &H) {
        let _in_order = self
            .publishing
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        let event = {
            let inner = self.lock();
            let status = inner.phase.status();
            RecordingStatusEvent {
                status,
                recording_id: match status {
                    RecordingStatus::Idle => None,
                    _ => inner.recording_id.clone(),
                },
            }
        };
        host.emit_status(event);
    }

    /// Return to idle and wake whoever waits for that, then report it.
    fn settle_idle<H: RecordingHost>(&self, host: &H) {
        {
            let mut inner = self.lock();
            inner.phase = Phase::Idle;
            inner.recording_id = None;
            inner.active = None;
            inner.stop_requested = false;
            inner.pause_requested = false;
        }
        self.settled.notify_all();
        self.publish(host);
    }

    fn start_with<H: RecordingHost>(
        &self,
        host: &H,
        dir: &Path,
        source: AudioSource,
        device_id: Option<String>,
        open: impl FnOnce(
            &AudioSource,
            Option<&str>,
            &RecordingFiles,
        ) -> Result<Box<dyn Capture>, AppError>,
    ) -> Result<String, AppError> {
        let id = Uuid::new_v4().to_string();
        {
            let mut inner = self.lock();
            if inner.exit_deadline.is_some() {
                return Err(capture_error("WhisperDesk is closing"));
            }
            if inner.phase != Phase::Idle {
                return Err(capture_error("Already recording"));
            }
            inner.phase = Phase::Starting;
            inner.recording_id = Some(id.clone());
        }

        let files = RecordingFiles::new(dir, &id, &source);
        let marker = Marker {
            source: source.as_db_str().to_owned(),
            device_id: device_id.clone(),
            started_at: chrono::Utc::now().timestamp(),
        };
        if let Err(error) = write_marker(dir, &id, &marker) {
            // Recording still works; it just cannot be recovered after a crash.
            tracing::warn!(%error, "failed to write the recording marker");
        }

        // The device is opened without holding the lock: it can take seconds.
        let discard = || {
            files.remove();
            remove_file(&marker_path(dir, &id));
            self.settle_idle(host);
        };
        let capture = match open(&source, device_id.as_deref(), &files) {
            Ok(capture) => capture,
            Err(error) => {
                discard();
                return Err(error);
            }
        };

        let mut inner = self.lock();
        if inner.stop_requested {
            drop(inner);
            if let Err(error) = capture.stop() {
                tracing::debug!(%error, "a recording stopped during start was not finalized");
            }
            discard();
            return Err(capture_error(STOPPED_DURING_START));
        }
        inner.phase = if std::mem::take(&mut inner.pause_requested) {
            capture.pause();
            Phase::Paused
        } else {
            Phase::Recording
        };
        inner.active = Some(ActiveRecording {
            capture,
            dir: dir.to_path_buf(),
            files,
            source,
            device_id,
        });
        drop(inner);
        self.settled.notify_all();
        self.publish(host);

        Ok(id)
    }

    /// Complete the active recording. With `only`, nothing happens unless that
    /// recording is still the active one.
    fn finish<H: RecordingHost>(
        &self,
        host: &H,
        only: Option<&str>,
    ) -> Result<StopRecordingResult, AppError> {
        let (id, active) = {
            let mut inner = self.lock();
            if only.is_some() && inner.recording_id.as_deref() != only {
                return Err(capture_error(NOT_RECORDING));
            }
            if inner.phase == Phase::Starting {
                inner.stop_requested = true;
                return Err(capture_error(STOPPED_DURING_START));
            }
            let taken = if inner.phase.is_capturing() {
                inner.active.take()
            } else {
                None
            };
            let Some(active) = taken else {
                return Err(capture_error(NOT_RECORDING));
            };
            inner.phase = Phase::Stopping;
            (inner.recording_id.clone().unwrap_or_default(), active)
        };

        // No lock is held and no status is reported until everything is saved:
        // the process may be exiting, with the main thread waiting for this.
        let (saved, failure) = save_capture(host, &id, active);
        self.settle_idle(host);

        if let Some(failure) = failure {
            // A caller that gets an error reports it itself.
            if saved.is_ok() || only.is_some() {
                host.emit_error(RecordingErrorEvent {
                    recording_id: id,
                    transcript_id: saved.as_ref().ok().map(|s| s.transcript_id.clone()),
                    reason: failure.to_string(),
                });
            }
        }
        saved
    }

    fn pause_with<H: RecordingHost>(&self, host: &H) -> Result<(), AppError> {
        {
            let mut inner = self.lock();
            match inner.phase {
                Phase::Starting => {
                    inner.pause_requested = true;
                    return Ok(());
                }
                Phase::Recording => {}
                _ => return Err(capture_error(NOT_RECORDING)),
            }
            inner.phase = Phase::Paused;
            if let Some(active) = &inner.active {
                active.capture.pause();
            }
        }
        self.publish(host);
        Ok(())
    }

    fn resume_with<H: RecordingHost>(&self, host: &H) -> Result<(), AppError> {
        {
            let mut inner = self.lock();
            if inner.phase == Phase::Starting && inner.pause_requested {
                inner.pause_requested = false;
                return Ok(());
            }
            if inner.phase != Phase::Paused {
                return Err(capture_error("Not paused"));
            }
            inner.phase = Phase::Recording;
            if let Some(active) = &inner.active {
                active.capture.resume();
            }
        }
        self.publish(host);
        Ok(())
    }

    /// One round of supervision: complete the recording if its capture failed.
    fn supervise_once<H: RecordingHost>(&self, host: &H, id: &str) -> Supervision {
        let failed = {
            let inner = self.lock();
            if inner.recording_id.as_deref() != Some(id) {
                return Supervision::Done;
            }
            match &inner.active {
                Some(active) => active.capture.failure().is_some(),
                None => return Supervision::Done,
            }
        };
        if !failed {
            return Supervision::Continue;
        }
        if let Err(error) = self.finish(host, Some(id)) {
            tracing::error!(%error, "failed to save a recording after a capture failure");
        }
        Supervision::Done
    }

    fn active_files(&self, id: &str) -> Option<RecordingFiles> {
        let inner = self.lock();
        inner
            .active
            .as_ref()
            .filter(|_| inner.recording_id.as_deref() == Some(id))
            .map(|active| active.files.clone())
    }

    /// Save whatever is being recorded because the process is about to exit.
    ///
    /// Safe to call repeatedly and from any thread, the main thread included.
    /// All calls share one time budget. Returns whether nothing is left to save.
    fn finalize_for_exit<H>(self: &Arc<Self>, host: &H, budget: Duration) -> bool
    where
        H: RecordingHost + Clone + Send + 'static,
    {
        let mut inner = self.lock();
        let deadline = *inner
            .exit_deadline
            .get_or_insert_with(|| Instant::now() + budget);
        let mut stopping = false;

        while exit_requires_finalization(inner.phase) {
            if inner.phase == Phase::Starting {
                inner.stop_requested = true;
            } else if inner.phase.is_capturing() && !stopping {
                // On its own thread, so that a device or database that hangs
                // cannot keep the process from exiting.
                stopping = true;
                drop(inner);
                let manager = Arc::clone(self);
                let host = host.clone();
                std::thread::spawn(move || {
                    if let Err(error) = manager.finish(&host, None) {
                        tracing::error!(%error, "failed to save the recording before exit");
                    }
                });
                inner = self.lock();
                continue;
            }

            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return false;
            }
            inner = self
                .settled
                .wait_timeout(inner, left)
                .unwrap_or_else(PoisonError::into_inner)
                .0;
        }
        true
    }
}

/// Stop a capture and store it. A capture that failed, or whose files cannot
/// be completed normally, is stored with the audio that did reach the disk.
/// The second value says why the capture ended early, if it did.
fn save_capture<H: RecordingHost>(
    host: &H,
    id: &str,
    active: ActiveRecording,
) -> (
    Result<StopRecordingResult, AppError>,
    Option<CaptureFailure>,
) {
    let ActiveRecording {
        capture,
        dir,
        files,
        source,
        device_id,
    } = active;
    let marker_file = marker_path(&dir, id);
    let mut failure = capture.failure();
    let audio = (
        capture.duration_ms(),
        capture.sample_rate(),
        capture.channels(),
    );

    let (files, audio) = match capture.stop() {
        Ok(files) => (files, audio),
        Err(error) => {
            failure.get_or_insert_with(|| CaptureFailure::Write(error.to_string()));
            match salvage(&files) {
                Ok(Some((files, info))) => {
                    (files, (info.duration_ms(), info.sample_rate, info.channels))
                }
                Ok(None) => {
                    remove_file(&marker_file);
                    return (Err(error), failure);
                }
                Err(salvage_error) => {
                    tracing::error!(error = %salvage_error, "recording could not be repaired");
                    return (Err(error), failure);
                }
            }
        }
    };

    let recording = new_recording(
        id,
        &source,
        device_id.as_deref(),
        &files,
        audio,
        chrono::Local::now(),
    );
    let saved = host.save(&recording).map(|transcript_id| {
        remove_file(&marker_file);
        StopRecordingResult {
            audio_path: recording.audio_path,
            transcript_id,
            recording_id: recording.id,
        }
    });
    (saved, failure)
}

// ─── Glue to the running app ─────────────────────────────────────────────────

fn recordings_dir(app: &AppHandle) -> Result<PathBuf, AppError> {
    app.path()
        .app_data_dir()
        .map(|dir| dir.join("recordings"))
        .map_err(|_| capture_error("Failed to get app data dir"))
}

/// Watch one recording until it ends: act on capture failures and regularly
/// sync its files to the disk.
fn supervise(app: AppHandle, id: String) {
    std::thread::spawn(move || {
        let Some(manager) = app.try_state::<Arc<RecordingManager>>() else {
            return;
        };
        for round in 1u32.. {
            std::thread::sleep(SUPERVISION_INTERVAL);
            if manager.supervise_once(&app, &id) == Supervision::Done {
                return;
            }
            if round % SYNC_EVERY_ROUNDS == 0 {
                if let Some(files) = manager.active_files(&id) {
                    files.sync();
                }
            }
        }
    });
}

/// Save an active recording before the process exits. Every orderly way out of
/// the app calls this; several of them can run during one shutdown.
pub fn finalize_before_exit(app: &AppHandle) {
    // Setup may have failed before the manager existed.
    let Some(manager) = app.try_state::<Arc<RecordingManager>>() else {
        return;
    };
    if !manager.finalize_for_exit(app, EXIT_BUDGET) {
        tracing::error!("exiting before the recording was saved; the next start recovers it");
    }
}

/// Add recordings to the library that a crash, kill or power loss cut short.
/// Call once at startup, before a recording can be started.
pub fn recover_interrupted_recordings(app: &AppHandle) {
    let Ok(dir) = recordings_dir(app) else { return };
    // Listed before returning, so a recording started from now on is not
    // mistaken for an interrupted one.
    let ids = interrupted_recordings(&dir);
    if ids.is_empty() || app.try_state::<Arc<Database>>().is_none() {
        return;
    }

    let app = app.clone();
    std::thread::spawn(move || {
        if recover_recordings(&app, &dir, &ids) > 0 {
            // The library reloads when it hears that recording is idle.
            if let Some(manager) = app.try_state::<Arc<RecordingManager>>() {
                manager.publish(&app);
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::audio::mic::FailureState;
    use crate::error::StorageErrorCode;
    use rusqlite::Connection;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::mpsc;

    const RATE: u32 = 1000;

    #[derive(Debug, Clone, PartialEq)]
    enum Event {
        Status(RecordingStatus),
        Error(RecordingErrorEvent),
    }

    #[derive(Clone)]
    struct TestHost {
        dir: PathBuf,
        conn: Arc<Mutex<Connection>>,
        events: Arc<Mutex<Vec<Event>>>,
        save_fails: Arc<AtomicBool>,
        /// Held by a test to keep `save` from finishing.
        save_gate: Arc<Mutex<()>>,
    }

    impl TestHost {
        fn new(dir: &Path) -> Self {
            let mut conn = Connection::open_in_memory().unwrap();
            conn.pragma_update(None, "foreign_keys", "ON").unwrap();
            database::migrations::run(&mut conn).unwrap();
            Self {
                dir: dir.to_path_buf(),
                conn: Arc::new(Mutex::new(conn)),
                events: Arc::default(),
                save_fails: Arc::default(),
                save_gate: Arc::default(),
            }
        }

        fn rows(&self) -> Vec<database::recordings::RecordingRow> {
            database::recordings::list_recent(&self.conn.lock().unwrap(), 100).unwrap()
        }

        fn transcripts(&self) -> i64 {
            self.conn
                .lock()
                .unwrap()
                .query_row("SELECT COUNT(*) FROM transcripts", [], |row| row.get(0))
                .unwrap()
        }

        fn events(&self) -> Vec<Event> {
            self.events.lock().unwrap().clone()
        }

        fn statuses(&self) -> Vec<RecordingStatus> {
            self.events()
                .into_iter()
                .filter_map(|event| match event {
                    Event::Status(status) => Some(status),
                    Event::Error(_) => None,
                })
                .collect()
        }

        fn errors(&self) -> Vec<RecordingErrorEvent> {
            self.events()
                .into_iter()
                .filter_map(|event| match event {
                    Event::Error(error) => Some(error),
                    Event::Status(_) => None,
                })
                .collect()
        }
    }

    impl RecordingHost for TestHost {
        fn emit_status(&self, event: RecordingStatusEvent) {
            if event.status == RecordingStatus::Idle && !self.save_fails.load(Ordering::SeqCst) {
                assert!(
                    interrupted_recordings(&self.dir).is_empty(),
                    "idle was published before the recording was committed"
                );
            }
            self.events
                .lock()
                .unwrap()
                .push(Event::Status(event.status));
        }

        fn emit_error(&self, event: RecordingErrorEvent) {
            self.events.lock().unwrap().push(Event::Error(event));
        }

        fn save(&self, recording: &NewRecording) -> Result<String, AppError> {
            let _gate = self.save_gate.lock().unwrap();
            if self.save_fails.load(Ordering::SeqCst) {
                return Err(AppError::StorageError {
                    code: StorageErrorCode::DatabaseError,
                    message: "database is locked".into(),
                });
            }
            database::recordings::insert_with_transcript(&mut self.conn.lock().unwrap(), recording)
        }

        fn is_saved(&self, id: &str) -> Result<bool, AppError> {
            Ok(database::recordings::get_by_id(&self.conn.lock().unwrap(), id)?.is_some())
        }
    }

    /// Observes and steers a fake capture from the test.
    #[derive(Clone, Default)]
    struct Control {
        open: Arc<AtomicBool>,
        paused: Arc<AtomicBool>,
        finalize_fails: Arc<AtomicBool>,
        failure: FailureState,
    }

    impl Control {
        fn is_open(&self) -> bool {
            self.open.load(Ordering::SeqCst)
        }
    }

    struct FakeCapture {
        control: Control,
        files: RecordingFiles,
    }

    impl Capture for FakeCapture {
        fn pause(&self) {
            self.control.paused.store(true, Ordering::SeqCst);
        }
        fn resume(&self) {
            self.control.paused.store(false, Ordering::SeqCst);
        }
        fn level_db(&self) -> f32 {
            -12.0
        }
        fn duration_ms(&self) -> u64 {
            500
        }
        fn sample_rate(&self) -> u32 {
            RATE
        }
        fn channels(&self) -> u16 {
            1
        }
        fn failure(&self) -> Option<CaptureFailure> {
            self.control.failure.get()
        }
        fn stop(self: Box<Self>) -> Result<RecordingFiles, AppError> {
            if self.control.finalize_fails.load(Ordering::SeqCst) {
                return Err(capture_error("disk full"));
            }
            Ok(self.files.clone())
        }
    }

    impl Drop for FakeCapture {
        fn drop(&mut self) {
            self.control.open.store(false, Ordering::SeqCst);
        }
    }

    fn write_wav(path: &Path, frames: u32, channels: u16) {
        let spec = hound::WavSpec {
            channels,
            sample_rate: RATE,
            bits_per_sample: 16,
            sample_format: hound::SampleFormat::Int,
        };
        let mut writer = hound::WavWriter::create(path, spec).unwrap();
        for _ in 0..frames * u32::from(channels) {
            writer.write_sample(3i16).unwrap();
        }
        writer.finalize().unwrap();
    }

    /// What a killed process leaves: the audio, but sizes of zero in the header.
    fn write_unfinished_wav(path: &Path, frames: u32, channels: u16) {
        write_wav(path, frames, channels);
        let mut bytes = std::fs::read(path).unwrap();
        bytes[4..8].fill(0);
        bytes[40..44].fill(0);
        std::fs::write(path, bytes).unwrap();
    }

    fn start(manager: &RecordingManager, host: &TestHost, control: &Control) -> String {
        start_source(manager, host, control, AudioSource::Microphone)
    }

    fn start_source(
        manager: &RecordingManager,
        host: &TestHost,
        control: &Control,
        source: AudioSource,
    ) -> String {
        manager
            .start_with(host, &host.dir, source, Some("USB Mic".into()), {
                let control = control.clone();
                move |_, _, files| {
                    files.iter().for_each(|path| write_wav(path, 500, 1));
                    control.open.store(true, Ordering::SeqCst);
                    Ok(Box::new(FakeCapture {
                        control,
                        files: files.clone(),
                    }) as Box<dyn Capture>)
                }
            })
            .unwrap()
    }

    /// Start on another thread and hold it while the device is being opened.
    /// Sending on the returned channel lets the start continue.
    fn start_slowly(
        manager: &Arc<RecordingManager>,
        host: &TestHost,
        control: &Control,
    ) -> (
        mpsc::Sender<()>,
        std::thread::JoinHandle<Result<String, AppError>>,
    ) {
        let (opening_tx, opening_rx) = mpsc::channel();
        let (go_tx, go_rx) = mpsc::channel();
        let (manager, host, control) = (Arc::clone(manager), host.clone(), control.clone());
        let thread = std::thread::spawn(move || {
            let dir = host.dir.clone();
            manager.start_with(&host, &dir, AudioSource::Microphone, None, |_, _, files| {
                opening_tx.send(()).unwrap();
                go_rx.recv().unwrap();
                write_wav(&files.audio, 1, 1);
                control.open.store(true, Ordering::SeqCst);
                Ok(Box::new(FakeCapture {
                    control: control.clone(),
                    files: files.clone(),
                }) as Box<dyn Capture>)
            })
        });
        opening_rx.recv().unwrap();
        (go_tx, thread)
    }

    fn wait_until(condition: impl Fn() -> bool) {
        let deadline = Instant::now() + Duration::from_secs(10);
        while !condition() {
            assert!(Instant::now() < deadline, "condition was never met");
            std::thread::yield_now();
        }
    }

    fn files_in(dir: &Path) -> Vec<String> {
        let mut names: Vec<String> = std::fs::read_dir(dir)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().into_string().unwrap())
            .collect();
        names.sort();
        names
    }

    fn recover(host: &TestHost) -> usize {
        recover_recordings(host, &host.dir, &interrupted_recordings(&host.dir))
    }

    fn marker(source: &str) -> Marker {
        Marker {
            source: source.into(),
            device_id: Some("USB Mic".into()),
            started_at: 1_700_000_000,
        }
    }

    #[test]
    fn combined_capture_uses_valid_transcript_source_type() {
        assert_eq!(AudioSource::Microphone.as_transcript_source_type(), "mic");
        assert_eq!(AudioSource::System.as_transcript_source_type(), "system");
        assert_eq!(AudioSource::Both.as_db_str(), "both");
        assert_eq!(AudioSource::Both.as_transcript_source_type(), "meeting");
    }

    #[test]
    fn exit_requires_finalization_unless_idle() {
        assert!(!exit_requires_finalization(Phase::Idle));
        assert!(exit_requires_finalization(Phase::Starting));
        assert!(exit_requires_finalization(Phase::Recording));
        assert!(exit_requires_finalization(Phase::Paused));
        assert!(exit_requires_finalization(Phase::Stopping));
    }

    #[test]
    fn starting_is_never_shown_to_the_ui() {
        assert_eq!(Phase::Starting.status(), RecordingStatus::Idle);

        let dir = tempfile::tempdir().unwrap();
        let host = TestHost::new(dir.path());
        let manager = Arc::new(RecordingManager::new());
        let (go, thread) = start_slowly(&manager, &host, &Control::default());

        assert_eq!(manager.status(), RecordingStatus::Idle);
        assert_eq!(manager.get_level().status, RecordingStatus::Idle);
        assert!(manager.is_busy());
        assert!(host.events().is_empty());

        go.send(()).unwrap();
        thread.join().unwrap().unwrap();
        assert_eq!(host.statuses(), [RecordingStatus::Recording]);
    }

    #[test]
    fn events_use_the_names_the_frontend_reads() {
        let error = serde_json::to_value(RecordingErrorEvent {
            recording_id: "r".into(),
            transcript_id: None,
            reason: "x".into(),
        })
        .unwrap();
        assert_eq!(
            error,
            serde_json::json!({ "recordingId": "r", "transcriptId": null, "reason": "x" })
        );
    }

    #[test]
    fn stop_saves_the_recording_before_reporting_idle() {
        let dir = tempfile::tempdir().unwrap();
        let host = TestHost::new(dir.path());
        let manager = RecordingManager::new();
        let control = Control::default();

        let id = start_source(&manager, &host, &control, AudioSource::Both);
        assert_eq!(
            interrupted_recordings(dir.path()),
            std::slice::from_ref(&id)
        );
        let result = manager.finish(&host, None).unwrap();

        // The host asserts that the marker is gone when idle is reported.
        assert_eq!(
            host.statuses(),
            [RecordingStatus::Recording, RecordingStatus::Idle]
        );
        assert!(host.errors().is_empty());
        assert!(!control.is_open());
        let rows = host.rows();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].id, id);
        assert_eq!(rows[0].source, "both");
        assert_eq!(rows[0].duration_ms, 500);
        assert!(rows[0].system_audio_path.is_some());
        assert_eq!(
            rows[0].transcript_id.as_deref(),
            Some(result.transcript_id.as_str())
        );
        assert!(is_stale_stop(&manager.finish(&host, None).unwrap_err()));
    }

    #[test]
    fn stop_during_start_leaves_no_active_stream() {
        let dir = tempfile::tempdir().unwrap();
        let host = TestHost::new(dir.path());
        let manager = Arc::new(RecordingManager::new());
        let control = Control::default();
        let (go, thread) = start_slowly(&manager, &host, &control);

        let stop = manager.finish(&host, None);
        go.send(()).unwrap();
        let started = thread.join().unwrap();

        assert!(!control.is_open(), "the microphone is still open");
        assert!(manager.lock().active.is_none());
        assert_eq!(manager.status(), RecordingStatus::Idle);
        assert!(!manager.is_busy());
        assert!(is_stale_stop(&stop.unwrap_err()));
        // The caller of start must not believe that a recording is running.
        assert!(started.is_err());
        assert!(files_in(dir.path()).is_empty());
        assert_eq!(host.statuses().last(), Some(&RecordingStatus::Idle));

        // The request does not leak into the next recording.
        start(&manager, &host, &control);
        assert_eq!(manager.status(), RecordingStatus::Recording);
    }

    #[test]
    fn pause_during_start_pauses_as_soon_as_it_completes() {
        let dir = tempfile::tempdir().unwrap();
        let host = TestHost::new(dir.path());
        let manager = Arc::new(RecordingManager::new());
        let control = Control::default();
        let (go, thread) = start_slowly(&manager, &host, &control);

        manager.pause_with(&host).unwrap();
        go.send(()).unwrap();
        thread.join().unwrap().unwrap();

        assert_eq!(manager.status(), RecordingStatus::Paused);
        assert!(control.paused.load(Ordering::SeqCst));
        assert_eq!(host.statuses(), [RecordingStatus::Paused]);

        manager.resume_with(&host).unwrap();
        assert!(!control.paused.load(Ordering::SeqCst));
        assert_eq!(manager.status(), RecordingStatus::Recording);
    }

    #[test]
    fn failed_start_leaves_nothing_behind() {
        let dir = tempfile::tempdir().unwrap();
        let host = TestHost::new(dir.path());
        let manager = RecordingManager::new();

        let result = manager.start_with(
            &host,
            dir.path(),
            AudioSource::Microphone,
            None,
            |_, _, files| {
                write_wav(&files.audio, 1, 1);
                Err(capture_error("no device"))
            },
        );

        assert!(result.is_err());
        assert!(!manager.is_busy());
        assert!(files_in(dir.path()).is_empty());
    }

    #[test]
    fn capture_failure_saves_the_recording_and_reports_why() {
        let dir = tempfile::tempdir().unwrap();
        let host = TestHost::new(dir.path());
        let manager = RecordingManager::new();
        let control = Control::default();
        let id = start(&manager, &host, &control);

        assert_eq!(manager.supervise_once(&host, &id), Supervision::Continue);
        control
            .failure
            .report(CaptureFailure::Stream("unplugged".into()));
        assert_eq!(manager.supervise_once(&host, &id), Supervision::Done);
        assert_eq!(manager.supervise_once(&host, &id), Supervision::Done);

        let rows = host.rows();
        assert_eq!(rows.len(), 1);
        assert_eq!(
            host.events(),
            [
                Event::Status(RecordingStatus::Recording),
                Event::Status(RecordingStatus::Idle),
                Event::Error(RecordingErrorEvent {
                    recording_id: id,
                    transcript_id: rows[0].transcript_id.clone(),
                    reason: "The audio device stopped working: unplugged".into(),
                }),
            ]
        );
        assert!(!control.is_open());
    }

    #[test]
    fn capture_failure_while_paused_is_handled_too() {
        let dir = tempfile::tempdir().unwrap();
        let host = TestHost::new(dir.path());
        let manager = RecordingManager::new();
        let control = Control::default();
        let id = start(&manager, &host, &control);
        manager.pause_with(&host).unwrap();

        control.failure.report(CaptureFailure::LimitReached);
        manager.supervise_once(&host, &id);

        assert_eq!(host.rows().len(), 1);
        assert_eq!(host.errors().len(), 1);
    }

    #[test]
    fn failed_finalization_still_saves_what_was_recorded() {
        let dir = tempfile::tempdir().unwrap();
        let host = TestHost::new(dir.path());
        let manager = RecordingManager::new();
        let control = Control::default();
        let id = start(&manager, &host, &control);
        write_unfinished_wav(&dir.path().join(format!("{id}.wav")), 300, 1);
        control.finalize_fails.store(true, Ordering::SeqCst);

        let result = manager.finish(&host, None).unwrap();

        assert_eq!(host.rows()[0].duration_ms, 300);
        assert_eq!(
            hound::WavReader::open(&result.audio_path)
                .unwrap()
                .duration(),
            300
        );
        let errors = host.errors();
        assert_eq!(errors.len(), 1);
        assert_eq!(errors[0].transcript_id, Some(result.transcript_id));
    }

    #[test]
    fn failure_without_any_audio_reports_no_transcript() {
        let dir = tempfile::tempdir().unwrap();
        let host = TestHost::new(dir.path());
        let manager = RecordingManager::new();
        let control = Control::default();
        let id = start(&manager, &host, &control);
        write_wav(&dir.path().join(format!("{id}.wav")), 0, 1);
        control.finalize_fails.store(true, Ordering::SeqCst);
        control
            .failure
            .report(CaptureFailure::Write("disk full".into()));

        manager.supervise_once(&host, &id);

        assert_eq!(host.errors()[0].transcript_id, None);
        assert_eq!(host.transcripts(), 0);
        assert!(!manager.is_busy());
        assert!(files_in(dir.path()).is_empty());
    }

    #[test]
    fn recording_that_could_not_be_stored_is_recovered_later() {
        let dir = tempfile::tempdir().unwrap();
        let host = TestHost::new(dir.path());
        let manager = RecordingManager::new();
        let id = start(&manager, &host, &Control::default());

        host.save_fails.store(true, Ordering::SeqCst);
        assert!(manager.finish(&host, None).is_err());
        assert!(!manager.is_busy());

        host.save_fails.store(false, Ordering::SeqCst);
        assert_eq!(recover(&host), 1);
        assert_eq!(host.rows()[0].id, id);
    }

    #[test]
    fn exit_saves_an_active_or_paused_recording_once() {
        for pause in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let host = TestHost::new(dir.path());
            let manager = Arc::new(RecordingManager::new());
            start(&manager, &host, &Control::default());
            if pause {
                manager.pause_with(&host).unwrap();
            }

            // Tray quit, ExitRequested and Exit all run in one shutdown.
            for _ in 0..3 {
                assert!(manager.finalize_for_exit(&host, Duration::from_secs(10)));
            }

            assert_eq!(host.rows().len(), 1);
            assert!(interrupted_recordings(dir.path()).is_empty());
        }
    }

    #[test]
    fn exit_lets_a_running_stop_finish() {
        let dir = tempfile::tempdir().unwrap();
        let host = TestHost::new(dir.path());
        let manager = Arc::new(RecordingManager::new());
        start(&manager, &host, &Control::default());

        let gate = host.save_gate.lock().unwrap();
        let stop = std::thread::spawn({
            let (manager, host) = (Arc::clone(&manager), host.clone());
            move || manager.finish(&host, None)
        });
        wait_until(|| manager.status() == RecordingStatus::Stopping);
        let exit = std::thread::spawn({
            let (manager, host) = (Arc::clone(&manager), host.clone());
            move || {
                let saved = manager.finalize_for_exit(&host, Duration::from_secs(10));
                (saved, host.rows().len())
            }
        });
        std::thread::sleep(Duration::from_millis(50));
        assert!(!exit.is_finished(), "exit did not wait for the stop");
        drop(gate);

        assert_eq!(exit.join().unwrap(), (true, 1));
        stop.join().unwrap().unwrap();
    }

    #[test]
    fn exit_does_not_wait_forever() {
        let dir = tempfile::tempdir().unwrap();
        let host = TestHost::new(dir.path());
        let manager = Arc::new(RecordingManager::new());
        let id = start(&manager, &host, &Control::default());

        let gate = host.save_gate.lock().unwrap();
        assert!(!manager.finalize_for_exit(&host, Duration::from_millis(50)));
        // The budget is shared: a second exit hook does not wait again.
        assert!(!manager.finalize_for_exit(&host, Duration::from_secs(60)));
        // The marker is still there for the next start.
        assert_eq!(interrupted_recordings(dir.path()), [id]);
        drop(gate);
    }

    #[test]
    fn exit_during_start_closes_the_device() {
        let dir = tempfile::tempdir().unwrap();
        let host = TestHost::new(dir.path());
        let manager = Arc::new(RecordingManager::new());
        let control = Control::default();
        let (go, thread) = start_slowly(&manager, &host, &control);

        let exit = std::thread::spawn({
            let (manager, host) = (Arc::clone(&manager), host.clone());
            move || manager.finalize_for_exit(&host, Duration::from_secs(10))
        });
        wait_until(|| manager.lock().stop_requested);
        go.send(()).unwrap();

        assert!(exit.join().unwrap());
        assert!(thread.join().unwrap().is_err());
        assert!(!control.is_open());
    }

    #[test]
    fn no_recording_starts_while_exiting() {
        let dir = tempfile::tempdir().unwrap();
        let host = TestHost::new(dir.path());
        let manager = Arc::new(RecordingManager::new());
        assert!(manager.finalize_for_exit(&host, Duration::ZERO));

        let result = manager.start_with(
            &host,
            dir.path(),
            AudioSource::Microphone,
            None,
            |_, _, _| panic!("the device must not be opened"),
        );
        assert!(result.is_err());
    }

    #[test]
    fn marked_orphan_is_recovered() {
        let dir = tempfile::tempdir().unwrap();
        let host = TestHost::new(dir.path());
        let mic_id = Uuid::new_v4().to_string();
        write_marker(dir.path(), &mic_id, &marker("mic")).unwrap();
        write_unfinished_wav(&dir.path().join(format!("{mic_id}.wav")), 2000, 2);
        let both_id = Uuid::new_v4().to_string();
        write_marker(dir.path(), &both_id, &marker("both")).unwrap();
        write_unfinished_wav(&dir.path().join(format!("{both_id}_mic.wav")), 700, 1);
        write_unfinished_wav(&dir.path().join(format!("{both_id}_system.wav")), 600, 2);

        assert_eq!(recover(&host), 2);
        assert_eq!(recover(&host), 0);

        let rows = host.rows();
        assert_eq!(rows.len(), 2);
        assert_eq!(host.transcripts(), 2);
        let mic_row = rows.iter().find(|row| row.id == mic_id).unwrap();
        assert_eq!(mic_row.duration_ms, 2000);
        assert_eq!(mic_row.channels, 2);
        assert_eq!(mic_row.device_id.as_deref(), Some("USB Mic"));
        assert!(mic_row.transcript_id.is_some());
        let both_row = rows.iter().find(|row| row.id == both_id).unwrap();
        assert_eq!(both_row.source, "both");
        assert!(both_row.audio_path.ends_with("_mic.wav"));
        assert!(both_row
            .system_audio_path
            .as_deref()
            .unwrap()
            .ends_with("_system.wav"));
        for row in &rows {
            assert!(hound::WavReader::open(&row.audio_path).unwrap().duration() > 0);
        }
    }

    /// The library row of the only recording, and the recording itself.
    fn library_row(
        host: &TestHost,
    ) -> (
        database::transcripts::TranscriptRow,
        database::recordings::RecordingRow,
    ) {
        let recording = host.rows().remove(0);
        let id = recording.transcript_id.as_deref().unwrap();
        let transcript = database::transcripts::get_by_id(&host.conn.lock().unwrap(), id)
            .unwrap()
            .unwrap();
        (transcript, recording)
    }

    fn recovered_title(seconds: i64) -> String {
        chrono::DateTime::from_timestamp(seconds, 0)
            .unwrap()
            .with_timezone(&chrono::Local)
            .format("Recording %Y-%m-%d %H:%M (recovered)")
            .to_string()
    }

    /// Give a file a creation time, which Windows and macOS allow.
    #[cfg(any(windows, target_os = "macos"))]
    fn set_created(path: &Path, seconds: u64) {
        #[cfg(target_os = "macos")]
        use std::os::macos::fs::FileTimesExt;
        #[cfg(windows)]
        use std::os::windows::fs::FileTimesExt;

        let time = std::time::UNIX_EPOCH + Duration::from_secs(seconds);
        std::fs::OpenOptions::new()
            .write(true)
            .open(path)
            .unwrap()
            .set_times(std::fs::FileTimes::new().set_created(time))
            .unwrap();
    }

    #[test]
    fn recovered_recording_is_dated_and_titled_by_the_time_in_its_marker() {
        let dir = tempfile::tempdir().unwrap();
        let host = TestHost::new(dir.path());
        let id = Uuid::new_v4().to_string();
        write_marker(dir.path(), &id, &marker("mic")).unwrap();
        write_unfinished_wav(&dir.path().join(format!("{id}.wav")), 10, 1);

        assert_eq!(recover(&host), 1);

        let (transcript, recording) = library_row(&host);
        assert_eq!(transcript.created_at, 1_700_000_000);
        assert_eq!(recording.created_at, 1_700_000_000);
        assert_eq!(transcript.title, recovered_title(1_700_000_000));
    }

    #[cfg(any(windows, target_os = "macos"))]
    #[test]
    fn recovered_recording_without_a_marker_time_is_dated_by_its_audio_file() {
        let dir = tempfile::tempdir().unwrap();
        let host = TestHost::new(dir.path());
        let id = Uuid::new_v4().to_string();
        std::fs::write(marker_path(dir.path(), &id), b"{").unwrap();
        let audio = dir.path().join(format!("{id}.wav"));
        write_unfinished_wav(&audio, 10, 1);
        set_created(&audio, 1_600_000_000);

        assert_eq!(recover(&host), 1);

        let (transcript, recording) = library_row(&host);
        assert_eq!(transcript.title, recovered_title(1_600_000_000));
        assert_eq!(transcript.created_at, 1_600_000_000);
        assert_eq!(recording.created_at, 1_600_000_000);
    }

    #[test]
    fn recording_with_no_time_on_record_is_dated_now() {
        let dir = tempfile::tempdir().unwrap();
        let before = chrono::Local::now();

        let started = recording_start(None, &dir.path().join("gone.wav"));

        assert!((before..=chrono::Local::now()).contains(&started));
    }

    #[test]
    fn stopped_recording_is_dated_now_and_not_marked_as_recovered() {
        let dir = tempfile::tempdir().unwrap();
        let host = TestHost::new(dir.path());
        let manager = RecordingManager::new();
        let before = chrono::Utc::now().timestamp();
        start(&manager, &host, &Control::default());
        manager.finish(&host, None).unwrap();

        let (transcript, recording) = library_row(&host);
        let after = chrono::Utc::now().timestamp();
        assert!(
            !transcript.title.contains("recovered"),
            "{}",
            transcript.title
        );
        assert!((before..=after).contains(&transcript.created_at));
        assert!((before..=after).contains(&recording.created_at));
    }

    #[test]
    fn damaged_marker_still_identifies_its_recording() {
        let dir = tempfile::tempdir().unwrap();
        let host = TestHost::new(dir.path());
        let id = Uuid::new_v4().to_string();
        std::fs::write(marker_path(dir.path(), &id), b"{").unwrap();
        write_unfinished_wav(&dir.path().join(format!("{id}_mic.wav")), 10, 1);

        assert_eq!(recover(&host), 1);
        assert_eq!(host.rows()[0].source, "both");
    }

    #[test]
    fn deleted_recording_is_not_resurrected() {
        let dir = tempfile::tempdir().unwrap();
        let host = TestHost::new(dir.path());
        let manager = RecordingManager::new();
        start(&manager, &host, &Control::default());
        let audio_path = manager.finish(&host, None).unwrap().audio_path;
        // Deleted from the library while its file could not be removed.
        host.conn
            .lock()
            .unwrap()
            .execute_batch("DELETE FROM recordings; DELETE FROM transcripts;")
            .unwrap();

        assert_eq!(recover(&host), 0);
        assert!(host.rows().is_empty());
        assert!(Path::new(&audio_path).exists());
    }

    #[test]
    fn saved_recording_with_a_leftover_marker_is_not_duplicated() {
        let dir = tempfile::tempdir().unwrap();
        let host = TestHost::new(dir.path());
        let manager = RecordingManager::new();
        let id = start(&manager, &host, &Control::default());
        manager.finish(&host, None).unwrap();
        write_marker(dir.path(), &id, &marker("mic")).unwrap();

        assert_eq!(recover(&host), 0);
        assert_eq!(host.rows().len(), 1);
        assert!(interrupted_recordings(dir.path()).is_empty());
    }

    #[test]
    fn zero_frame_file_is_removed() {
        let dir = tempfile::tempdir().unwrap();
        let host = TestHost::new(dir.path());
        for (source, name, frames) in [("mic", "", None), ("system", "_system", Some(0))] {
            let id = Uuid::new_v4().to_string();
            write_marker(dir.path(), &id, &marker(source)).unwrap();
            let path = dir.path().join(format!("{id}{name}.wav"));
            match frames {
                Some(frames) => write_wav(&path, frames, 1),
                // Killed before the first buffer reached the disk.
                None => std::fs::write(&path, b"").unwrap(),
            }
        }

        assert_eq!(recover(&host), 0);
        assert!(files_in(dir.path()).is_empty());
        assert_eq!(host.transcripts(), 0);
    }

    #[test]
    fn file_that_is_not_audio_is_kept_and_does_not_stop_the_others() {
        let dir = tempfile::tempdir().unwrap();
        let host = TestHost::new(dir.path());
        let broken = Uuid::new_v4().to_string();
        write_marker(dir.path(), &broken, &marker("mic")).unwrap();
        let broken_path = dir.path().join(format!("{broken}.wav"));
        std::fs::write(&broken_path, [0u8; 4096]).unwrap();
        let good = Uuid::new_v4().to_string();
        write_marker(dir.path(), &good, &marker("mic")).unwrap();
        write_unfinished_wav(&dir.path().join(format!("{good}.wav")), 10, 1);

        assert_eq!(recover(&host), 1);
        assert_eq!(host.rows()[0].id, good);
        assert!(broken_path.exists());
        assert_eq!(interrupted_recordings(dir.path()), [broken]);
    }

    /// The marker and the two files of a `Both` recording that was cut short.
    fn interrupted_pair(dir: &Path) -> (String, PathBuf, PathBuf) {
        let id = Uuid::new_v4().to_string();
        write_marker(dir, &id, &marker("both")).unwrap();
        let mic = dir.join(format!("{id}_mic.wav"));
        let system = dir.join(format!("{id}_system.wav"));
        (id, mic, system)
    }

    #[test]
    fn damaged_microphone_file_does_not_cost_the_system_audio() {
        let dir = tempfile::tempdir().unwrap();
        let host = TestHost::new(dir.path());
        let (_, mic, system) = interrupted_pair(dir.path());
        std::fs::write(&mic, [0u8; 4096]).unwrap();
        write_unfinished_wav(&system, 10, 1);

        assert_eq!(recover(&host), 1);

        let row = &host.rows()[0];
        assert_eq!(row.audio_path, system.to_string_lossy());
        assert_eq!(row.system_audio_path, None);
        assert_eq!(row.duration_ms, 10);
        assert!(interrupted_recordings(dir.path()).is_empty());
        assert_eq!(std::fs::read(&mic).unwrap(), [0u8; 4096]);
    }

    #[test]
    fn recording_with_two_damaged_files_is_left_alone() {
        let dir = tempfile::tempdir().unwrap();
        let host = TestHost::new(dir.path());
        let (id, mic, system) = interrupted_pair(dir.path());
        std::fs::write(&mic, [0u8; 4096]).unwrap();
        std::fs::write(&system, [0u8; 4096]).unwrap();

        assert_eq!(recover(&host), 0);

        assert_eq!(files_in(dir.path()).len(), 3);
        assert_eq!(interrupted_recordings(dir.path()), [id]);
        assert_eq!(host.transcripts(), 0);
    }

    /// A file that cannot be opened may open the next time, so the marker stays
    /// and the other half is not saved without it.
    #[test]
    fn microphone_file_that_cannot_be_opened_is_tried_again() {
        let dir = tempfile::tempdir().unwrap();
        let host = TestHost::new(dir.path());
        let (id, mic, system) = interrupted_pair(dir.path());
        write_unfinished_wav(&mic, 10, 1);
        write_unfinished_wav(&system, 10, 1);
        let writable = std::fs::metadata(&mic).unwrap().permissions();
        let mut read_only = writable.clone();
        read_only.set_readonly(true);
        std::fs::set_permissions(&mic, read_only).unwrap();

        assert_eq!(recover(&host), 0);
        assert_eq!(interrupted_recordings(dir.path()), [id]);
        assert_eq!(host.transcripts(), 0);

        std::fs::set_permissions(&mic, writable).unwrap();
        assert_eq!(recover(&host), 1);
        assert_eq!(host.rows()[0].audio_path, mic.to_string_lossy());
        assert!(host.rows()[0].system_audio_path.is_some());
    }

    #[test]
    fn failed_stop_with_a_damaged_microphone_file_saves_the_system_audio() {
        let dir = tempfile::tempdir().unwrap();
        let host = TestHost::new(dir.path());
        let manager = RecordingManager::new();
        let control = Control::default();
        let id = start_source(&manager, &host, &control, AudioSource::Both);
        std::fs::write(dir.path().join(format!("{id}_mic.wav")), [0u8; 4096]).unwrap();
        control.finalize_fails.store(true, Ordering::SeqCst);

        let saved = manager.finish(&host, None).unwrap();

        assert!(
            saved.audio_path.ends_with("_system.wav"),
            "{}",
            saved.audio_path
        );
    }

    #[test]
    fn truncated_header_is_repaired() {
        let dir = tempfile::tempdir().unwrap();
        // More than two channels use the longer extensible header.
        for channels in [1u16, 2, 6] {
            let path = dir.path().join(format!("{channels}.wav"));
            write_wav(&path, 100, channels);
            let mut bytes = std::fs::read(&path).unwrap();
            let sizes_end = bytes.windows(4).position(|w| w == b"data").unwrap() + 8;
            bytes[4..8].fill(0);
            bytes[sizes_end - 4..sizes_end].fill(0);
            // The last write was cut off in the middle of a frame.
            bytes.push(9);
            std::fs::write(&path, bytes).unwrap();

            let info = repair_wav(&path).unwrap().unwrap();

            assert_eq!(info.frames, 100);
            assert_eq!(info.duration_ms(), 100);
            assert_eq!(info.channels, channels);
            let reader = hound::WavReader::open(&path).unwrap();
            assert_eq!(reader.duration(), 100);
            assert_eq!(
                std::fs::metadata(&path).unwrap().len(),
                sizes_end as u64 + 100 * 2 * u64::from(channels)
            );
        }
    }
}
