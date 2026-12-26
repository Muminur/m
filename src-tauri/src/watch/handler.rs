use std::future::Future;
use std::path::Path;
use std::time::SystemTime;
use tokio::time::{sleep, Duration};

/// Audio file extensions supported for watch folder auto-detection.
const AUDIO_EXTENSIONS: &[&str] = &["mp3", "wav", "m4a", "flac", "ogg", "oga"];

const STABILITY_POLL_INTERVAL: Duration = Duration::from_millis(750);
const REQUIRED_UNCHANGED_SAMPLES: usize = 4;
/// A file that has not changed for this long without becoming stable is given
/// up, so that an abandoned write does not keep a task for ever. In practice
/// that is a file that stays empty.
const MAX_IDLE: Duration = Duration::from_secs(5 * 60);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct FileFingerprint {
    len: u64,
    modified: Option<SystemTime>,
}

#[derive(Default)]
struct FileStabilityTracker {
    previous: Option<FileFingerprint>,
    unchanged_samples: usize,
}

impl FileStabilityTracker {
    fn observe(&mut self, fingerprint: FileFingerprint) -> bool {
        if fingerprint.len == 0 {
            self.previous = Some(fingerprint);
            self.unchanged_samples = 0;
            return false;
        }

        if self.previous == Some(fingerprint) {
            self.unchanged_samples += 1;
        } else {
            self.previous = Some(fingerprint);
            self.unchanged_samples = 0;
        }

        self.unchanged_samples >= REQUIRED_UNCHANGED_SAMPLES
    }
}

/// Check if a file path has a recognized audio extension.
pub fn is_audio_file(path: &Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| AUDIO_EXTENSIONS.contains(&ext.to_lowercase().as_str()))
        .unwrap_or(false)
}

/// Wait until a newly-created file has stopped changing before it is handed
/// to the decoder. Finder and network copies create the destination before
/// all bytes are written; decoding directly from the Create event can read a
/// truncated file. The total time is not limited, so a long copy is waited
/// out; `false` means the file stopped changing unfinished (see `MAX_IDLE`).
pub async fn wait_until_file_stable(path: &Path) -> std::io::Result<bool> {
    wait_until_stable(|| fingerprint(path), sleep).await
}

/// One sample of a file, or `None` when the path is not a file.
fn fingerprint(path: &Path) -> std::io::Result<Option<FileFingerprint>> {
    let metadata = std::fs::metadata(path)?;
    Ok(metadata.is_file().then(|| FileFingerprint {
        len: metadata.len(),
        modified: metadata.modified().ok(),
    }))
}

/// The wait itself. `probe` samples the file and `pause` waits between two
/// samples, so that tests can grow a file without waiting.
async fn wait_until_stable<Pause: Future<Output = ()>>(
    mut probe: impl FnMut() -> std::io::Result<Option<FileFingerprint>>,
    mut pause: impl FnMut(Duration) -> Pause,
) -> std::io::Result<bool> {
    let mut tracker = FileStabilityTracker::default();
    // How long the file has been as it is now.
    let mut idle = Duration::ZERO;

    loop {
        let Some(fingerprint) = probe()? else {
            return Ok(false);
        };
        if tracker.previous != Some(fingerprint) {
            idle = Duration::ZERO;
        }

        if tracker.observe(fingerprint) {
            return Ok(true);
        }
        if idle >= MAX_IDLE {
            return Ok(false);
        }

        pause(STABILITY_POLL_INTERVAL).await;
        idle += STABILITY_POLL_INTERVAL;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::time::UNIX_EPOCH;

    #[test]
    fn test_audio_file_detection() {
        assert!(is_audio_file(&PathBuf::from("test.mp3")));
        assert!(is_audio_file(&PathBuf::from("test.WAV")));
        assert!(is_audio_file(&PathBuf::from("test.flac")));
        assert!(is_audio_file(&PathBuf::from("test.m4a")));
        assert!(is_audio_file(&PathBuf::from("/path/to/recording.oga")));
        assert!(!is_audio_file(&PathBuf::from("test.opus")));
        assert!(!is_audio_file(&PathBuf::from("test.mp4")));
        assert!(!is_audio_file(&PathBuf::from("test.txt")));
        assert!(!is_audio_file(&PathBuf::from("test.pdf")));
        assert!(!is_audio_file(&PathBuf::from("test")));
    }

    #[test]
    fn stability_requires_consecutive_unchanged_nonempty_samples() {
        let fingerprint = FileFingerprint {
            len: 42,
            modified: Some(UNIX_EPOCH),
        };
        let mut tracker = FileStabilityTracker::default();

        assert!(!tracker.observe(fingerprint));
        assert!(!tracker.observe(fingerprint));
        assert!(!tracker.observe(fingerprint));
        assert!(!tracker.observe(fingerprint));
        assert!(tracker.observe(fingerprint));
        assert!(
            STABILITY_POLL_INTERVAL.saturating_mul(REQUIRED_UNCHANGED_SAMPLES as u32)
                >= Duration::from_secs(3)
        );
    }

    #[test]
    fn stability_resets_when_size_or_timestamp_changes() {
        let mut tracker = FileStabilityTracker::default();
        let first = FileFingerprint {
            len: 42,
            modified: Some(UNIX_EPOCH),
        };
        let changed = FileFingerprint {
            len: 84,
            modified: Some(UNIX_EPOCH + std::time::Duration::from_secs(1)),
        };

        assert!(!tracker.observe(first));
        assert!(!tracker.observe(first));
        assert!(!tracker.observe(changed));
        assert!(!tracker.observe(changed));
        assert!(!tracker.observe(changed));
        assert!(!tracker.observe(changed));
        assert!(tracker.observe(changed));
    }

    fn sample_of(len: u64, second: u64) -> FileFingerprint {
        FileFingerprint {
            len,
            modified: Some(UNIX_EPOCH + std::time::Duration::from_secs(second)),
        }
    }

    /// Run the wait over scripted samples without real time passing. Returns
    /// the outcome and how long the wait would have taken.
    async fn wait_over(mut script: impl FnMut(u64) -> FileFingerprint) -> (bool, Duration) {
        let mut taken = 0;
        let mut waited = Duration::ZERO;
        let stable = wait_until_stable(
            || {
                taken += 1;
                Ok(Some(script(taken)))
            },
            |pause| {
                waited += pause;
                std::future::ready(())
            },
        )
        .await
        .expect("the probe never fails");
        (stable, waited)
    }

    #[tokio::test]
    async fn growing_file_is_not_dropped() {
        // Twelve and a half minutes of copying, and then the copy ends.
        let (stable, waited) = wait_over(|sample| {
            let blocks = sample.min(1_000);
            sample_of(blocks * 4096, blocks)
        })
        .await;

        assert!(stable, "gave up after {waited:?}");
        assert!(waited > Duration::from_secs(12 * 60));
    }

    #[tokio::test]
    async fn file_written_in_place_is_not_dropped() {
        // Some copiers reserve the final size first; only the timestamp moves.
        let (stable, waited) = wait_over(|sample| sample_of(1 << 20, sample.min(1_000))).await;

        assert!(stable, "gave up after {waited:?}");
    }

    #[tokio::test]
    async fn quiet_spells_shorter_than_the_limit_do_not_add_up() {
        // Two spells of four minutes without a change, and then the data.
        let (stable, waited) = wait_over(|sample| match sample {
            0..=320 => sample_of(0, 0),
            321..=640 => sample_of(0, 1),
            _ => sample_of(10, 2),
        })
        .await;

        assert!(stable, "gave up after {waited:?}");
    }

    #[tokio::test]
    async fn file_that_stays_empty_is_given_up() {
        let (stable, waited) = wait_over(|_| sample_of(0, 0)).await;

        assert!(!stable);
        assert!(waited >= Duration::from_secs(4 * 60), "{waited:?}");
        assert!(waited <= Duration::from_secs(6 * 60), "{waited:?}");
    }

    #[test]
    fn only_files_are_sampled() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("take.wav");
        std::fs::write(&file, b"1234").unwrap();

        assert_eq!(fingerprint(&file).unwrap().map(|f| f.len), Some(4));
        assert_eq!(fingerprint(dir.path()).unwrap(), None);
        assert!(fingerprint(&dir.path().join("gone.wav")).is_err());
    }

    #[test]
    fn empty_files_never_become_stable() {
        let empty = FileFingerprint {
            len: 0,
            modified: Some(UNIX_EPOCH),
        };
        let mut tracker = FileStabilityTracker::default();

        for _ in 0..10 {
            assert!(!tracker.observe(empty));
        }
    }
}
