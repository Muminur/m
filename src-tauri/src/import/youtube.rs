use serde::{Deserialize, Serialize};
use std::io::{ErrorKind, Read};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::{mpsc, Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};
use url::Url;

use crate::error::{AppError, ImportErrorCode, NetworkErrorCode};
use crate::import::ytdlp::YtDlpManager;
use crate::network::guard::NetworkGuard;
use crate::settings::NetworkPolicy;

// ── Result types ───────────────────────────────────────────────────────────────

/// Result of a successful YouTube audio download.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct YouTubeImportResult {
    /// Absolute path to the downloaded WAV file.
    pub audio_path: String,
    /// Video title as reported by yt-dlp.
    pub title: String,
    /// Duration in milliseconds (if available).
    pub duration_ms: Option<u64>,
    /// Original YouTube URL.
    pub source_url: String,
    /// Thumbnail URL (if available).
    pub thumbnail_url: Option<String>,
}

/// Progress event payload emitted as `youtube:download-progress`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct YouTubeDownloadProgress {
    /// 0.0 – 100.0
    pub percent: f64,
    /// Human-readable ETA string from yt-dlp (e.g. "00:12").
    pub eta: Option<String>,
    /// Current download speed string from yt-dlp (e.g. "1.23MiB/s").
    pub speed: Option<String>,
}

// ── Link checking ──────────────────────────────────────────────────────────────

const SINGLE_VIDEO_HINT: &str =
    "Paste the link of one video, such as https://www.youtube.com/watch?v=… or https://youtu.be/…";
const PLAYLIST_LINK: &str =
    "This link points to a playlist, not a single video. Open one video and paste its link.";
const CHANNEL_LINK: &str =
    "This link points to a channel, not a single video. Open one video and paste its link.";
const SEARCH_LINK: &str =
    "This link is a search results page, not a single video. Open one video and paste its link.";

fn invalid_url(message: impl Into<String>) -> AppError {
    import_error(ImportErrorCode::InvalidUrl, message)
}

fn import_error(code: ImportErrorCode, message: impl Into<String>) -> AppError {
    AppError::ImportError {
        code,
        message: message.into(),
    }
}

/// YouTube ids are 11 of these characters. The length is left open so that a
/// change on YouTube's side does not lock users out.
fn is_video_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

// ── Importer ──────────────────────────────────────────────────────────────────

/// Handles downloading audio from YouTube URLs via yt-dlp.
pub struct YouTubeImporter;

impl YouTubeImporter {
    /// Validate the URL, invoke yt-dlp to extract audio as WAV, and return
    /// metadata about the downloaded file.
    ///
    /// Progress events (`youtube:download-progress`) are emitted on `app`.
    pub fn import(
        url: &str,
        output_dir: &Path,
        app: Option<&AppHandle>,
        network: &NetworkGuard,
    ) -> Result<YouTubeImportResult, AppError> {
        // 1. Validate URL
        let video_url = Self::validate_url(url)?;

        // 2. Locate yt-dlp
        let binary = YtDlpManager::get_binary_path()?;
        let ffmpeg = YtDlpManager::get_ffmpeg_path()?;
        let ffmpeg_path = ffmpeg.to_string_lossy().into_owned();

        // 3. Build output template — yt-dlp will substitute %(title)s etc.
        std::fs::create_dir_all(output_dir).map_err(|e| AppError::ImportError {
            code: ImportErrorCode::DownloadFailed,
            message: format!("Cannot create output directory: {}", e),
        })?;

        let output_template = output_dir.join("%(title)s.%(ext)s");
        let output_template_str = output_template.to_string_lossy().into_owned();

        // 4. Emit initial progress
        if let Some(handle) = app {
            let _ = handle.emit(
                "youtube:download-progress",
                YouTubeDownloadProgress {
                    percent: 0.0,
                    eta: None,
                    speed: None,
                },
            );
        }

        // 5. Run yt-dlp
        //    -x              extract audio only
        //    --audio-format  convert to wav
        //    --audio-quality 0  best quality
        //    --no-playlist   never download entire playlists by accident
        //    --match-filters skip a stream that is still live
        //    --print-json    write metadata JSON to stdout
        //    --              nothing after it is read as an option
        // yt-dlp owns its networking. Re-check the shared policy immediately
        // before spawning it so settings changes during import preparation win.
        ensure_youtube_network_allowed(network)?;
        let mut command = Command::new(&binary);
        command.args(ytdlp_args(&ffmpeg_path, &output_template_str, &video_url));

        // 6. Parse JSON metadata from stdout
        let meta = run_ytdlp(&mut command, DOWNLOAD_TIMEOUT)?;

        let title = meta["title"].as_str().unwrap_or("Untitled").to_string();

        let duration_ms = meta["duration"].as_f64().map(|secs| (secs * 1000.0) as u64);

        let thumbnail_url = meta["thumbnail"].as_str().map(str::to_string);

        // 7. Locate the actual output file
        //    yt-dlp writes the final filename into the "filename" key after
        //    post-processing; fall back to searching the directory.
        let audio_path = Self::resolve_output_file(&meta, output_dir, &title)?;

        // 8. Emit completion progress
        if let Some(handle) = app {
            let _ = handle.emit(
                "youtube:download-progress",
                YouTubeDownloadProgress {
                    percent: 100.0,
                    eta: Some("00:00".into()),
                    speed: None,
                },
            );
        }

        Ok(YouTubeImportResult {
            audio_path: audio_path.to_string_lossy().into_owned(),
            title,
            duration_ms,
            source_url: url.to_string(),
            thumbnail_url,
        })
    }

    // ── Helpers ───────────────────────────────────────────────────────────────

    /// Check that `raw` is a link to one YouTube video and return the address
    /// to hand to yt-dlp: the watch page of that video and nothing else.
    ///
    /// The address is rebuilt from the video id, so a playlist named by the
    /// link is never followed and no other text of the link reaches yt-dlp.
    pub fn validate_url(raw: &str) -> Result<String, AppError> {
        let link = raw.trim();
        // The URL parser silently removes tabs and newlines, so look first.
        if link.chars().any(|c| c.is_whitespace() || c.is_control()) {
            return Err(invalid_url(
                "The link contains spaces or line breaks. Paste only the link of one video.",
            ));
        }
        let parsed = Url::parse(link)
            .map_err(|_| invalid_url(format!("Invalid URL: '{raw}'. {SINGLE_VIDEO_HINT}")))?;
        if !matches!(parsed.scheme(), "http" | "https") {
            return Err(invalid_url(format!(
                "Only http and https YouTube links can be imported. {SINGLE_VIDEO_HINT}"
            )));
        }

        let path: Vec<&str> = parsed
            .path_segments()
            .map(|parts| parts.filter(|part| !part.is_empty()).collect())
            .unwrap_or_default();
        let query = |name: &str| {
            parsed
                .query_pairs()
                .find(|(key, _)| key == name)
                .map(|(_, value)| value.into_owned())
        };

        let mut site = "www.youtube.com";
        let video_id = match parsed.host_str().unwrap_or_default() {
            "youtu.be" | "www.youtu.be" => path.first().map(|id| id.to_string()),
            host @ ("youtube.com" | "www.youtube.com" | "m.youtube.com" | "music.youtube.com") => {
                if host == "music.youtube.com" {
                    site = "music.youtube.com";
                }
                match path.as_slice() {
                    ["watch"] => query("v"),
                    ["embed", "videoseries", ..] => return Err(invalid_url(PLAYLIST_LINK)),
                    ["embed", "live_stream", ..] => return Err(invalid_url(CHANNEL_LINK)),
                    ["shorts" | "embed" | "live" | "v", id, ..] => Some(id.to_string()),
                    ["playlist", ..] => return Err(invalid_url(PLAYLIST_LINK)),
                    ["channel" | "c" | "user", ..] => return Err(invalid_url(CHANNEL_LINK)),
                    [name, ..] if name.starts_with('@') => return Err(invalid_url(CHANNEL_LINK)),
                    ["results", ..] => return Err(invalid_url(SEARCH_LINK)),
                    _ => None,
                }
            }
            "youtube-nocookie.com" | "www.youtube-nocookie.com" => match path.as_slice() {
                ["embed", "videoseries", ..] => return Err(invalid_url(PLAYLIST_LINK)),
                ["embed", id, ..] => Some(id.to_string()),
                _ => None,
            },
            _ => {
                return Err(invalid_url(format!(
                    "Only YouTube links can be imported. {SINGLE_VIDEO_HINT}"
                )))
            }
        };

        match video_id {
            Some(id) if is_video_id(&id) => Ok(format!("https://{site}/watch?v={id}")),
            _ if query("list").is_some() => Err(invalid_url(PLAYLIST_LINK)),
            _ => Err(invalid_url(format!(
                "This link does not name a video. {SINGLE_VIDEO_HINT}"
            ))),
        }
    }

    /// Map yt-dlp stderr output to an appropriate error code.
    fn classify_error(_stderr: &str) -> ImportErrorCode {
        ImportErrorCode::DownloadFailed
    }

    /// Determine the final WAV file path from yt-dlp metadata or by scanning
    /// the output directory for a .wav file that contains the title.
    fn resolve_output_file(
        meta: &serde_json::Value,
        output_dir: &Path,
        title: &str,
    ) -> Result<PathBuf, AppError> {
        // yt-dlp sets "filename" to the post-processed path
        if let Some(filename) = meta["filename"].as_str() {
            let p = PathBuf::from(filename);
            // After audio extraction the extension is replaced with .wav
            let wav = p.with_extension("wav");
            if wav.exists() {
                return Ok(wav);
            }
            if p.exists() {
                return Ok(p);
            }
        }

        // Fallback: find a .wav in the output directory whose name contains the title
        let safe_title: String = title
            .chars()
            .map(|c| {
                if c.is_alphanumeric() || c == '-' || c == '_' || c == ' ' {
                    c
                } else {
                    '_'
                }
            })
            .collect();

        if let Ok(entries) = std::fs::read_dir(output_dir) {
            for entry in entries.flatten() {
                let name = entry.file_name().to_string_lossy().into_owned();
                if name.ends_with(".wav") && name.contains(safe_title.trim()) {
                    return Ok(entry.path());
                }
            }
            // Last resort: any .wav in the dir
            if let Ok(entries2) = std::fs::read_dir(output_dir) {
                for entry in entries2.flatten() {
                    let name = entry.file_name().to_string_lossy().into_owned();
                    if name.ends_with(".wav") {
                        return Ok(entry.path());
                    }
                }
            }
        }

        Err(AppError::ImportError {
            code: ImportErrorCode::DownloadFailed,
            message: format!(
                "Could not locate downloaded WAV file in '{}'",
                output_dir.display()
            ),
        })
    }
}

/// The yt-dlp command line that downloads one video's audio as WAV.
fn ytdlp_args(ffmpeg_path: &str, output_template: &str, video_url: &str) -> Vec<String> {
    [
        "-x",
        "--ffmpeg-location",
        ffmpeg_path,
        "--audio-format",
        "wav",
        "--audio-quality",
        "0",
        "--no-playlist",
        "--match-filters",
        "!is_live",
        "--print-json",
        "-o",
        output_template,
        "--",
        video_url,
    ]
    .map(str::to_string)
    .to_vec()
}

// ── Running yt-dlp ─────────────────────────────────────────────────────────────

/// How long one download and conversion may take. yt-dlp's own socket timeouts
/// and retries end a dead connection much sooner than this.
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(2 * 60 * 60);
const EXIT_POLL_INTERVAL: Duration = Duration::from_millis(50);
/// How long the output pipes may stay open once the process has ended or has
/// been killed.
const PIPE_CLOSE_GRACE: Duration = Duration::from_secs(5);
/// Far more than the metadata of one video.
const STDOUT_KEPT_BYTES: usize = 32 * 1024 * 1024;
/// Only the end of stderr is used, so a chatty run cannot grow without bound.
const STDERR_KEPT_BYTES: usize = 64 * 1024;

#[derive(Debug)]
struct ProcessOutput {
    status: ExitStatus,
    stdout: Vec<u8>,
    stderr: Vec<u8>,
    /// Whether nothing held the output open once the process had ended.
    #[cfg_attr(not(test), allow(dead_code))]
    pipes_closed: bool,
}

#[derive(Debug)]
enum ProcessError {
    NotFound,
    Io(std::io::Error),
    /// The time ran out and the process tree was killed. `pipes_closed` is
    /// false if something still held its output open afterwards.
    TimedOut {
        pipes_closed: bool,
        stderr: Vec<u8>,
    },
}

/// Reads one pipe of a child on its own thread, so that a full pipe never
/// blocks the child while we wait for it.
struct PipeDrain {
    bytes: Arc<Mutex<Vec<u8>>>,
    closed: mpsc::Receiver<()>,
}

impl PipeDrain {
    /// Collect the last `kept` bytes of `pipe`.
    fn start(pipe: Option<impl Read + Send + 'static>, kept: usize) -> Self {
        let bytes = Arc::new(Mutex::new(Vec::new()));
        let sink = Arc::clone(&bytes);
        let (done, closed) = mpsc::channel();
        std::thread::spawn(move || {
            if let Some(mut pipe) = pipe {
                let mut chunk = [0u8; 8192];
                loop {
                    match pipe.read(&mut chunk) {
                        Ok(0) => break,
                        Ok(read) => {
                            let mut bytes = sink.lock().unwrap_or_else(PoisonError::into_inner);
                            bytes.extend_from_slice(&chunk[..read]);
                            let excess = bytes.len().saturating_sub(kept);
                            bytes.drain(..excess);
                        }
                        Err(error) if error.kind() == ErrorKind::Interrupted => {}
                        Err(_) => break,
                    }
                }
            }
            let _ = done.send(());
        });
        Self { bytes, closed }
    }

    /// Wait until `deadline` for the pipe to close, then take what has arrived.
    fn finish(self, deadline: Instant) -> (bool, Vec<u8>) {
        let wait = deadline.saturating_duration_since(Instant::now());
        let closed = self.closed.recv_timeout(wait).is_ok();
        let mut bytes = self.bytes.lock().unwrap_or_else(PoisonError::into_inner);
        (closed, std::mem::take(&mut *bytes))
    }
}

/// The yt-dlp processes that have not been finished with, so that quitting the
/// app can end them. They would otherwise run on by themselves.
#[derive(Default)]
struct Running {
    /// Set when the app quits. Nothing is started after that.
    quitting: bool,
    children: Vec<Arc<Mutex<Child>>>,
}

static RUNNING: Mutex<Running> = Mutex::new(Running {
    quitting: false,
    children: Vec::new(),
});

/// A poisoned lock still holds a usable value: every change to it is one step.
fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// End every running yt-dlp with everything it started, and start no other.
/// Called while the app quits.
pub fn kill_running_imports() {
    quit(&RUNNING);
}

fn quit(running: &Mutex<Running>) {
    let mut running = lock(running);
    running.quitting = true;
    for child in &running.children {
        let mut child = lock(child);
        match child.try_wait() {
            // It has ended. On Unix what it started can still be reached.
            Ok(Some(_)) => process_tree::kill_leftovers(&child),
            _ => process_tree::kill_tree(&mut child),
        }
    }
}

/// A process that is listed in `running` until this value is dropped.
struct Listed<'a> {
    running: &'a Mutex<Running>,
    child: Arc<Mutex<Child>>,
}

impl<'a> Listed<'a> {
    /// Start `command`, unless the app is quitting. Both happen under one lock,
    /// so quitting cannot miss a process that is just being started.
    fn spawn(running: &'a Mutex<Running>, command: &mut Command) -> Result<Self, ProcessError> {
        let mut list = lock(running);
        if list.quitting {
            return Err(ProcessError::Io(std::io::Error::other(
                "WhisperDesk is quitting",
            )));
        }
        let child = command.spawn().map_err(|error| match error.kind() {
            ErrorKind::NotFound => ProcessError::NotFound,
            _ => ProcessError::Io(error),
        })?;
        let child = Arc::new(Mutex::new(child));
        list.children.push(Arc::clone(&child));
        Ok(Self { running, child })
    }
}

impl Drop for Listed<'_> {
    fn drop(&mut self) {
        lock(self.running)
            .children
            .retain(|other| !Arc::ptr_eq(other, &self.child));
    }
}

/// Run a command to its end and collect its output. If `timeout` passes first,
/// the process and everything it started are killed. The process is listed in
/// `running` until this returns.
fn run_with_timeout(
    running: &Mutex<Running>,
    command: &mut Command,
    timeout: Duration,
) -> Result<ProcessOutput, ProcessError> {
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    process_tree::prepare(command);
    let listed = Listed::spawn(running, command)?;
    let (stdout, stderr) = {
        let mut child = lock(&listed.child);
        (child.stdout.take(), child.stderr.take())
    };
    let stdout = PipeDrain::start(stdout, STDOUT_KEPT_BYTES);
    let stderr = PipeDrain::start(stderr, STDERR_KEPT_BYTES);

    let deadline = Instant::now() + timeout;
    let status = loop {
        // Not held while sleeping: quitting needs the child too.
        let polled = lock(&listed.child).try_wait();
        match polled {
            Ok(Some(status)) => break status,
            Ok(None) if Instant::now() < deadline => std::thread::sleep(EXIT_POLL_INTERVAL),
            Ok(None) => {
                process_tree::kill_tree(&mut lock(&listed.child));
                let grace = Instant::now() + PIPE_CLOSE_GRACE;
                let (stdout_closed, _) = stdout.finish(grace);
                let (stderr_closed, stderr) = stderr.finish(grace);
                return Err(ProcessError::TimedOut {
                    pipes_closed: stdout_closed && stderr_closed,
                    stderr,
                });
            }
            Err(error) => {
                process_tree::kill_tree(&mut lock(&listed.child));
                return Err(ProcessError::Io(error));
            }
        }
    };

    // A helper that outlives the process can hold its pipes open.
    let grace = Instant::now() + PIPE_CLOSE_GRACE;
    let (stdout_closed, stdout) = stdout.finish(grace);
    let (stderr_closed, stderr) = stderr.finish(grace);
    let pipes_closed = stdout_closed && stderr_closed;
    if !pipes_closed {
        process_tree::kill_leftovers(&lock(&listed.child));
    }
    Ok(ProcessOutput {
        status,
        stdout,
        stderr,
        pipes_closed,
    })
}

/// Killing yt-dlp together with the processes it starts: the second process of
/// `yt-dlp.exe` on Windows, and ffmpeg everywhere. `Child::kill` reaches only
/// the first one.
mod process_tree {
    use super::{Child, Command};

    /// Set up a command so that its tree can be killed later.
    pub(super) fn prepare(command: &mut Command) {
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            // No console window for a helper program of a desktop app.
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            command.creation_flags(CREATE_NO_WINDOW);
        }
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            // A process group of its own, which its children inherit.
            command.process_group(0);
        }
    }

    /// Kill the child and everything it started, then reap it.
    pub(super) fn kill_tree(child: &mut Child) {
        #[cfg(windows)]
        {
            // `taskkill /T` finds descendants by their parent's process id, so
            // it has to run while the child still exists.
            let mut taskkill = Command::new("taskkill");
            taskkill
                .args(["/T", "/F", "/PID", &child.id().to_string()])
                .stdin(super::Stdio::null())
                .stdout(super::Stdio::null())
                .stderr(super::Stdio::null());
            prepare(&mut taskkill);
            if let Err(error) = taskkill.status() {
                tracing::warn!("Could not run taskkill: {error}");
            }
        }
        #[cfg(unix)]
        kill_group(child.id());
        // In case the above did not work.
        let _ = child.kill();
        let _ = child.wait();
    }

    /// Kill what is still running after the child itself has ended.
    pub(super) fn kill_leftovers(child: &Child) {
        #[cfg(unix)]
        kill_group(child.id());
        // Windows cannot find the descendants of a process that has exited.
        #[cfg(not(unix))]
        let _ = child;
    }

    /// Kill the process group that `prepare` gave the child.
    #[cfg(unix)]
    fn kill_group(leader: u32) {
        extern "C" {
            fn kill(pid: i32, signal: i32) -> i32;
        }
        const SIGKILL: i32 = 9;
        let Ok(group) = i32::try_from(leader) else {
            return;
        };
        if group > 1 {
            // SAFETY: `kill` takes two integers and touches no memory of ours.
            // A negative pid names a process group.
            unsafe {
                kill(-group, SIGKILL);
            }
        }
    }
}

/// Run a prepared yt-dlp command and return the metadata of the download.
fn run_ytdlp(command: &mut Command, timeout: Duration) -> Result<serde_json::Value, AppError> {
    let output = run_with_timeout(&RUNNING, command, timeout).map_err(|error| match error {
        ProcessError::NotFound => import_error(
            ImportErrorCode::YtDlpNotFound,
            "yt-dlp is not installed. Install it and make it available on PATH \
             (macOS Homebrew: 'brew install yt-dlp').",
        ),
        ProcessError::Io(error) => import_error(
            ImportErrorCode::DownloadFailed,
            format!("Could not run yt-dlp: {error}"),
        ),
        ProcessError::TimedOut {
            pipes_closed,
            stderr,
        } => {
            tracing::warn!(
                pipes_closed,
                last_line = String::from_utf8_lossy(&stderr).lines().last(),
                "yt-dlp ran out of time and was killed"
            );
            import_error(
                ImportErrorCode::DownloadFailed,
                "The YouTube import took too long and was stopped.",
            )
        }
    })?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(import_error(
            YouTubeImporter::classify_error(&stderr),
            format!(
                "yt-dlp failed: {}",
                stderr.lines().last().unwrap_or("unknown error")
            ),
        ));
    }

    let stdout = String::from_utf8_lossy(&output.stdout);
    let metadata = stdout.lines().rev().find_map(|line| {
        serde_json::from_str::<serde_json::Value>(line.trim())
            .ok()
            .filter(serde_json::Value::is_object)
    });
    metadata.ok_or_else(|| {
        let cut_off = stdout
            .lines()
            .any(|line| line.trim_start().starts_with('{'));
        import_error(
            ImportErrorCode::DownloadFailed,
            if cut_off {
                "yt-dlp did not return valid JSON metadata"
            } else {
                "yt-dlp finished without downloading anything. Live streams cannot be \
                 imported; try again after the stream has ended."
            },
        )
    })
}

/// yt-dlp may access arbitrary external hosts while resolving and downloading
/// media, so it is permitted only under the global AllowAll policy.
fn ensure_youtube_network_allowed(network: &NetworkGuard) -> Result<(), AppError> {
    match network.policy() {
        NetworkPolicy::AllowAll => Ok(()),
        NetworkPolicy::Offline => Err(AppError::NetworkError {
            code: NetworkErrorCode::PolicyBlocked,
            message: "Network is disabled (offline mode)".into(),
        }),
        NetworkPolicy::LocalOnly => Err(AppError::NetworkError {
            code: NetworkErrorCode::PolicyBlocked,
            message: "Network policy 'local_only' blocks external YouTube imports".into(),
        }),
    }
}

// ── Tests ──────────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn youtube_import_requires_allow_all_network_policy() {
        let guard = NetworkGuard::new(NetworkPolicy::AllowAll).unwrap();
        assert!(ensure_youtube_network_allowed(&guard).is_ok());

        for policy in [NetworkPolicy::Offline, NetworkPolicy::LocalOnly] {
            guard.set_policy(policy);
            assert!(matches!(
                ensure_youtube_network_allowed(&guard),
                Err(AppError::NetworkError {
                    code: NetworkErrorCode::PolicyBlocked,
                    ..
                })
            ));
        }
    }

    #[test]
    fn youtube_import_recheck_observes_runtime_policy_changes() {
        let guard = NetworkGuard::new(NetworkPolicy::AllowAll).unwrap();
        assert!(ensure_youtube_network_allowed(&guard).is_ok());
        guard.set_policy(NetworkPolicy::Offline);
        assert!(ensure_youtube_network_allowed(&guard).is_err());
    }

    #[test]
    fn test_validate_url_accepts_youtube_com() {
        assert!(
            YouTubeImporter::validate_url("https://www.youtube.com/watch?v=dQw4w9WgXcQ").is_ok()
        );
    }

    #[test]
    fn test_validate_url_accepts_youtu_be() {
        assert!(YouTubeImporter::validate_url("https://youtu.be/dQw4w9WgXcQ").is_ok());
    }

    #[test]
    fn test_validate_url_accepts_music_youtube() {
        assert!(YouTubeImporter::validate_url("https://music.youtube.com/watch?v=abc123").is_ok());
    }

    #[test]
    fn test_validate_url_rejects_vimeo() {
        let err = YouTubeImporter::validate_url("https://vimeo.com/123456789").unwrap_err();
        match err {
            AppError::ImportError {
                code: ImportErrorCode::InvalidUrl,
                ..
            } => {}
            other => panic!("Expected InvalidUrl, got {:?}", other),
        }
    }

    #[test]
    fn test_validate_url_rejects_arbitrary_domain() {
        assert!(YouTubeImporter::validate_url("https://evil.com/watch?v=x").is_err());
    }

    #[test]
    fn test_validate_url_rejects_empty() {
        assert!(YouTubeImporter::validate_url("").is_err());
    }

    #[test]
    fn test_youtube_import_result_serializes_camel_case() {
        let result = YouTubeImportResult {
            audio_path: "/tmp/video.wav".into(),
            title: "Test Video".into(),
            duration_ms: Some(180_000),
            source_url: "https://youtu.be/abc".into(),
            thumbnail_url: Some("https://i.ytimg.com/vi/abc/hq.jpg".into()),
        };
        let json = serde_json::to_value(&result).unwrap();
        assert!(
            json.get("audioPath").is_some(),
            "expected camelCase audioPath"
        );
        assert!(
            json.get("sourceUrl").is_some(),
            "expected camelCase sourceUrl"
        );
        assert!(
            json.get("durationMs").is_some(),
            "expected camelCase durationMs"
        );
        assert!(
            json.get("thumbnailUrl").is_some(),
            "expected camelCase thumbnailUrl"
        );
        assert_eq!(json["durationMs"], 180_000u64);
    }

    #[test]
    fn test_youtube_import_result_optional_fields_null() {
        let result = YouTubeImportResult {
            audio_path: "/tmp/video.wav".into(),
            title: "Test".into(),
            duration_ms: None,
            source_url: "https://youtu.be/abc".into(),
            thumbnail_url: None,
        };
        let json = serde_json::to_value(&result).unwrap();
        assert!(json["durationMs"].is_null());
        assert!(json["thumbnailUrl"].is_null());
    }

    /// The message a rejected link produces.
    fn rejection(link: &str) -> String {
        match YouTubeImporter::validate_url(link) {
            Err(AppError::ImportError {
                code: ImportErrorCode::InvalidUrl,
                message,
            }) => message,
            other => panic!("{link:?} should be rejected as an invalid URL, got {other:?}"),
        }
    }

    #[test]
    fn single_video_forms_are_accepted() {
        let watch = "https://www.youtube.com/watch?v=dQw4w9WgXcQ";
        let music = "https://music.youtube.com/watch?v=dQw4w9WgXcQ";
        for (link, address) in [
            (watch, watch),
            (music, music),
            ("https://youtube.com/watch?v=dQw4w9WgXcQ", watch),
            ("http://www.youtube.com/watch?v=dQw4w9WgXcQ", watch),
            ("https://m.youtube.com/watch?v=dQw4w9WgXcQ&t=42s", watch),
            (
                "https://WWW.YouTube.com/watch?feature=share&v=dQw4w9WgXcQ",
                watch,
            ),
            (
                "https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=PLx0sYbCqOb8TBPRdm&index=3",
                watch,
            ),
            (
                "https://music.youtube.com/watch?v=dQw4w9WgXcQ&list=RDAMVM",
                music,
            ),
            ("https://youtu.be/dQw4w9WgXcQ", watch),
            ("https://youtu.be/dQw4w9WgXcQ?si=abc-123&t=10", watch),
            ("https://youtu.be/dQw4w9WgXcQ?list=PL123", watch),
            (
                "https://www.youtube.com/shorts/dQw4w9WgXcQ?feature=share",
                watch,
            ),
            ("https://youtube.com/embed/dQw4w9WgXcQ?start=5", watch),
            ("https://www.youtube.com/live/dQw4w9WgXcQ?si=x", watch),
            ("https://www.youtube.com/v/dQw4w9WgXcQ", watch),
            ("https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ", watch),
            ("  https://youtu.be/dQw4w9WgXcQ\n", watch),
        ] {
            match YouTubeImporter::validate_url(link) {
                Ok(rebuilt) => assert_eq!(rebuilt, address, "{link}"),
                Err(error) => panic!("{link} was rejected: {error}"),
            }
        }
    }

    #[test]
    fn playlist_only_url_is_rejected() {
        for link in [
            "https://www.youtube.com/playlist?list=PL123",
            "https://music.youtube.com/playlist?list=PL123",
            "https://youtube.com/watch?list=PL123",
            "https://www.youtube.com/embed/videoseries?list=PL123",
        ] {
            let message = rejection(link);
            assert!(message.contains("playlist"), "{link}: {message}");
        }
    }

    #[test]
    fn channel_url_is_rejected() {
        for link in [
            "https://www.youtube.com/@channel",
            "https://www.youtube.com/@channel/videos",
            "https://www.youtube.com/@channel/live",
            "https://www.youtube.com/channel/UC1234567890",
            "https://www.youtube.com/c/SomeName",
            "https://www.youtube.com/user/somename",
            "https://www.youtube.com/embed/live_stream?channel=UC123",
        ] {
            let message = rejection(link);
            assert!(message.contains("channel"), "{link}: {message}");
        }
    }

    #[test]
    fn links_that_name_no_video_are_rejected() {
        let message = rejection("https://www.youtube.com/results?search_query=rust");
        assert!(message.contains("search"), "{message}");

        for link in [
            "https://www.youtube.com/",
            "https://www.youtube.com/feed/subscriptions",
            "https://www.youtube.com/watch",
            "https://www.youtube.com/watch?v=",
            "https://www.youtube.com/shorts/",
            "https://youtu.be/",
            "https://vimeo.com/123456789",
            "https://youtube.com.evil.com/watch?v=dQw4w9WgXcQ",
            "https://youtube.com@evil.com/watch?v=dQw4w9WgXcQ",
            "https://evil.com/youtu.be/dQw4w9WgXcQ",
            "ftp://youtube.com/watch?v=dQw4w9WgXcQ",
            "file:///etc/passwd",
            "youtube.com/watch?v=dQw4w9WgXcQ",
        ] {
            assert!(!rejection(link).is_empty(), "{link}");
        }
    }

    #[test]
    fn option_injection_is_rejected() {
        for link in [
            "-o/tmp/x",
            "--exec=touch pwned",
            "--config-location=https://youtu.be/dQw4w9WgXcQ",
            "https://youtu.be/dQw4w9WgXcQ --exec=rm",
            "https://youtu.be/dQw4w9WgXcQ\n--exec=rm",
            "https://youtu.be/dQw4w9\tWgXcQ",
            "https://youtu.be/dQw4w9\u{0}WgXcQ",
            "https://youtu.be/dQw4w9\r\nWgXcQ",
            "https://www.youtube.com/watch?v=dQw4w9WgXcQ%20--exec",
        ] {
            rejection(link);
        }
    }

    // ── Running yt-dlp ────────────────────────────────────────────────────

    const STAND_IN: &str = "WHISPERDESK_TEST_STAND_IN";
    /// Set to a file that the grandchild creates once it is running.
    const STARTED: &str = "WHISPERDESK_TEST_STARTED";

    /// A stand-in for yt-dlp that exists on every platform: this test binary,
    /// running `stand_in_process` in the given mode.
    fn stand_in(mode: &str) -> Command {
        let mut command = Command::new(std::env::current_exe().expect("test binary"));
        command
            .args([
                "--exact",
                "import::youtube::tests::stand_in_process",
                "--nocapture",
            ])
            .env(STAND_IN, mode);
        command
    }

    /// The body of the stand-in. In a normal test run it does nothing.
    #[test]
    fn stand_in_process() {
        use std::io::Write;

        match std::env::var(STAND_IN).as_deref() {
            Ok("hang") => std::thread::sleep(Duration::from_secs(30)),
            Ok("tree") => {
                // The grandchild inherits the output pipes, as ffmpeg does.
                let mut grandchild = stand_in("grandchild").spawn().expect("grandchild");
                std::thread::sleep(Duration::from_secs(30));
                let _ = grandchild.wait();
            }
            Ok("grandchild") => {
                let _ = writeln!(std::io::stderr(), "grandchild is running");
                if let Some(started) = std::env::var_os(STARTED) {
                    let _ = std::fs::write(started, b"");
                }
                std::thread::sleep(Duration::from_secs(30));
            }
            Ok("noisy") => {
                // Far more than a pipe holds.
                let mut stderr = std::io::stderr().lock();
                for _ in 0..2048 {
                    let _ = writeln!(stderr, "{}", "w".repeat(1023));
                }
                let _ = writeln!(stderr, "the last warning");
                let _ = writeln!(std::io::stdout(), "\n{{\"title\":\"Noisy\"}}");
            }
            _ => {}
        }
    }

    fn failure_message(result: Result<serde_json::Value, AppError>) -> String {
        match result {
            Err(AppError::ImportError { message, .. }) => message,
            other => panic!("expected an import error, got {other:?}"),
        }
    }

    #[test]
    fn missing_executable_says_yt_dlp_is_not_installed() {
        let dir = tempfile::tempdir().unwrap();
        let mut command = Command::new(dir.path().join("yt-dlp"));
        match run_ytdlp(&mut command, Duration::from_secs(5)) {
            Err(AppError::ImportError {
                code: ImportErrorCode::YtDlpNotFound,
                message,
            }) => assert!(message.contains("not installed"), "{message}"),
            other => panic!("expected YtDlpNotFound, got {other:?}"),
        }
    }

    #[test]
    fn success_without_json_reports_a_live_stream() {
        let message = failure_message(run_ytdlp(&mut stand_in("no-json"), Duration::from_secs(30)));
        assert!(message.contains("Live streams"), "{message}");
    }

    #[test]
    fn timeout_kills_and_returns_in_bounded_time() {
        let started = std::time::Instant::now();
        let message = failure_message(run_ytdlp(&mut stand_in("hang"), Duration::from_millis(500)));
        let elapsed = started.elapsed();
        assert!(elapsed < Duration::from_secs(10), "took {elapsed:?}");
        assert!(message.contains("was stopped"), "{message}");
    }

    #[test]
    fn timeout_kills_the_whole_process_tree() {
        // Long enough for both processes to have started on a slow machine.
        match run_with_timeout(&RUNNING, &mut stand_in("tree"), Duration::from_secs(4)) {
            Err(ProcessError::TimedOut {
                pipes_closed,
                stderr,
            }) => {
                let stderr = String::from_utf8_lossy(&stderr);
                assert!(
                    stderr.contains("grandchild is running"),
                    "the grandchild never started: {stderr}"
                );
                assert!(pipes_closed, "a process of the tree survived the timeout");
            }
            other => panic!("expected a timeout, got {other:?}"),
        }
    }

    #[test]
    fn quitting_kills_the_running_import_and_starts_no_other() {
        let dir = tempfile::tempdir().unwrap();
        let started = dir.path().join("started");
        // A list of its own: the other tests' processes must not be killed.
        let running = Arc::new(Mutex::new(Running::default()));
        let run = std::thread::spawn({
            let running = Arc::clone(&running);
            let mut command = stand_in("tree");
            command.env(STARTED, &started);
            move || run_with_timeout(&running, &mut command, Duration::from_secs(60))
        });
        let deadline = Instant::now() + Duration::from_secs(30);
        while !started.exists() {
            assert!(Instant::now() < deadline, "the stand-in never started");
            std::thread::sleep(Duration::from_millis(20));
        }

        let quit_at = Instant::now();
        quit(&running);
        let output = run.join().unwrap().expect("the run did not end in time");

        let elapsed = quit_at.elapsed();
        assert!(elapsed < Duration::from_secs(20), "took {elapsed:?}");
        assert!(!output.status.success(), "the process was not killed");
        assert!(output.pipes_closed, "a process of the tree survived");
        assert!(lock(&running).children.is_empty(), "still listed");

        let late = run_with_timeout(&running, &mut stand_in("hang"), Duration::from_secs(60));
        assert!(matches!(late, Err(ProcessError::Io(_))), "{late:?}");
    }

    #[test]
    fn only_the_end_of_a_long_output_is_kept() {
        let long = std::io::Cursor::new([vec![b'a'; 20_000], b"the end".to_vec()].concat());
        let (closed, kept) =
            PipeDrain::start(Some(long), 10).finish(Instant::now() + Duration::from_secs(5));
        assert!(closed);
        assert_eq!(kept, b"aaathe end");
    }

    #[test]
    fn large_stderr_output_does_not_block() {
        let meta = run_ytdlp(&mut stand_in("noisy"), Duration::from_secs(20))
            .expect("the run hung or failed");
        assert_eq!(meta["title"], "Noisy");
    }

    #[test]
    fn ytdlp_args_forbid_playlists() {
        let video = "https://www.youtube.com/watch?v=dQw4w9WgXcQ";
        let args = ytdlp_args("/usr/bin/ffmpeg", "out/%(title)s.%(ext)s", video);

        assert!(args.iter().any(|a| a == "--no-playlist"));
        assert!(!args.iter().any(|a| a == "--yes-playlist"));
        let filter = args
            .iter()
            .position(|a| a == "--match-filters")
            .expect("live streams are not filtered out");
        assert_eq!(args[filter + 1], "!is_live");
        // Nothing after "--" can be read as an option.
        assert_eq!(&args[args.len() - 2..], ["--", video]);
        assert_eq!(args.iter().filter(|a| *a == "--").count(), 1);
    }
}
