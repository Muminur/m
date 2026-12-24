use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::process::Command;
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
    AppError::ImportError {
        code: ImportErrorCode::InvalidUrl,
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
        let output = Command::new(&binary)
            .args(ytdlp_args(&ffmpeg_path, &output_template_str, &video_url))
            .output()
            .map_err(|e| AppError::ImportError {
                code: ImportErrorCode::DownloadFailed,
                message: format!("Failed to spawn yt-dlp: {}", e),
            })?;

        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr).into_owned();
            let code = Self::classify_error(&stderr);
            return Err(AppError::ImportError {
                code,
                message: format!(
                    "yt-dlp failed: {}",
                    stderr.lines().last().unwrap_or("unknown error")
                ),
            });
        }

        // 6. Parse JSON metadata from stdout
        let stdout = String::from_utf8_lossy(&output.stdout);
        let meta: serde_json::Value =
            serde_json::from_str(stdout.trim()).map_err(|_| AppError::ImportError {
                code: ImportErrorCode::DownloadFailed,
                message: "yt-dlp did not return valid JSON metadata".into(),
            })?;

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
