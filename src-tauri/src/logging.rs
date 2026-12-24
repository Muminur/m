//! The log: a daily file in release builds, the terminal in debug builds.

use std::any::Any;
use std::fs::OpenOptions;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, PoisonError};
use tracing_appender::non_blocking::WorkerGuard;
use tracing_appender::rolling::{RollingFileAppender, Rotation};
use tracing_subscriber::{fmt, layer::SubscriberExt, util::SubscriberInitExt, EnvFilter};

const LOG_FILE_PREFIX: &str = "whisperdesk.log";

/// Owns the background log writer. The app keeps it in managed state and
/// closes it on the way out, which writes the buffered lines.
pub struct LogGuard(Mutex<Option<WorkerGuard>>);

impl LogGuard {
    fn new(guard: Option<WorkerGuard>) -> Self {
        Self(Mutex::new(guard))
    }

    /// Write out the buffered lines. Nothing logged later reaches the file.
    pub fn close(&self) {
        let guard = self.0.lock().unwrap_or_else(PoisonError::into_inner).take();
        drop(guard);
    }
}

pub fn init() -> LogGuard {
    let filter = EnvFilter::try_from_default_env().unwrap_or_else(|_| {
        if cfg!(debug_assertions) {
            EnvFilter::new("debug")
        } else {
            EnvFilter::new("info")
        }
    });
    let appender = log_dir().and_then(|dir| {
        file_appender(&dir)
            .inspect_err(|error| {
                eprintln!("WhisperDesk cannot log to {}: {error}", dir.display());
            })
            .ok()
    });

    match appender {
        Some(appender) => {
            let (non_blocking, guard) = tracing_appender::non_blocking(appender);
            tracing_subscriber::registry()
                .with(filter)
                .with(fmt::layer().with_ansi(false).with_writer(non_blocking))
                .init();
            LogGuard::new(Some(guard))
        }
        None if cfg!(debug_assertions) => {
            tracing_subscriber::registry()
                .with(filter)
                .with(
                    fmt::layer()
                        .with_target(true)
                        .with_thread_ids(false)
                        .pretty(),
                )
                .init();
            LogGuard::new(None)
        }
        None => {
            tracing_subscriber::registry()
                .with(filter)
                .with(fmt::layer())
                .init();
            LogGuard::new(None)
        }
    }
}

/// Where release builds log: `~/Library/Logs/WhisperDesk/`. `None` in debug
/// builds, which log to the terminal.
fn log_dir() -> Option<PathBuf> {
    if cfg!(debug_assertions) {
        return None;
    }
    dirs::home_dir().map(|h| h.join("Library").join("Logs").join("WhisperDesk"))
}

/// Today's log file, if this build writes one.
pub fn log_file() -> Option<PathBuf> {
    log_dir().map(|dir| log_file_in(&dir))
}

/// The name the daily appender gives today's file. Its dates are UTC.
fn log_file_in(dir: &Path) -> PathBuf {
    let today = chrono::Utc::now().format("%Y-%m-%d");
    dir.join(format!("{LOG_FILE_PREFIX}.{today}"))
}

fn file_appender(dir: &Path) -> io::Result<RollingFileAppender> {
    std::fs::create_dir_all(dir)?;
    // The builder returns an error where `rolling::daily` panics.
    RollingFileAppender::builder()
        .rotation(Rotation::DAILY)
        .filename_prefix(LOG_FILE_PREFIX)
        .build(dir)
        .map_err(io::Error::other)
}

/// Add `text` to today's log file and see it onto the disk.
fn append_to_log(dir: &Path, text: &str) -> io::Result<()> {
    std::fs::create_dir_all(dir)?;
    let mut file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(log_file_in(dir))?;
    file.write_all(text.as_bytes())?;
    file.sync_data()
}

fn panic_message(payload: &(dyn Any + Send)) -> &str {
    payload
        .downcast_ref::<&str>()
        .copied()
        .or_else(|| payload.downcast_ref::<String>().map(String::as_str))
        .unwrap_or("(no message)")
}

fn panic_record(thread: &str, location: Option<&str>, message: &str) -> String {
    format!(
        "{} PANIC thread '{thread}' panicked at {}: {message}\n",
        chrono::Utc::now().format("%Y-%m-%dT%H:%M:%S%.6fZ"),
        location.unwrap_or("unknown location"),
    )
}

/// Record every panic in the log file, then run the previous hook. Release
/// builds abort on a panic, before the background writer could write anything,
/// so the hook writes the file itself.
pub fn install_panic_hook() {
    set_panic_hook(log_dir());
}

fn set_panic_hook(log_dir: Option<PathBuf>) {
    let previous = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        if let Some(dir) = &log_dir {
            let location = info.location().map(ToString::to_string);
            let record = panic_record(
                std::thread::current().name().unwrap_or("<unnamed>"),
                location.as_deref(),
                panic_message(info.payload()),
            );
            // A hook must not panic, and nothing else can be done on failure.
            let _ = append_to_log(dir, &record);
        }
        previous(info);
    }));
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;
    use std::time::Duration;

    // Logging init is tested implicitly via other module tests
    // (tracing macros would panic if subscriber not set)
    #[test]
    fn test_logging_module_exists() {
        // Taking the function pointer verifies the public initializer remains
        // available without mutating the process-global tracing subscriber.
        let _initializer: fn() -> LogGuard = super::init;
    }

    /// A sink slow enough that unflushed lines are still on their way.
    struct SlowSink(Arc<Mutex<Vec<u8>>>);

    impl Write for SlowSink {
        fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
            std::thread::sleep(Duration::from_millis(100));
            self.0.lock().unwrap().extend_from_slice(bytes);
            Ok(bytes.len())
        }

        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    #[test]
    fn closing_the_log_guard_writes_out_buffered_lines() {
        let written = Arc::new(Mutex::new(Vec::new()));
        let (mut writer, guard) = tracing_appender::non_blocking(SlowSink(Arc::clone(&written)));
        let guard = LogGuard::new(Some(guard));
        writer.write_all(b"last words\n").unwrap();

        guard.close();

        assert_eq!(*written.lock().unwrap(), b"last words\n");
        guard.close(); // a second close is harmless
    }

    #[test]
    fn unusable_log_directory_is_an_error_not_a_panic() {
        let dir = tempfile::tempdir().unwrap();
        let not_a_directory = dir.path().join("logs");
        std::fs::write(&not_a_directory, "in the way").unwrap();

        assert!(file_appender(&not_a_directory).is_err());
    }

    #[test]
    fn panic_records_go_to_the_file_the_appender_writes() {
        let dir = tempfile::tempdir().unwrap();
        let mut appender = file_appender(dir.path()).unwrap();
        appender.write_all(b"from the appender\n").unwrap();

        append_to_log(dir.path(), "from the panic hook\n").unwrap();

        assert_eq!(
            std::fs::read_to_string(log_file_in(dir.path())).unwrap(),
            "from the appender\nfrom the panic hook\n"
        );
    }

    #[test]
    fn panic_record_is_one_line_with_thread_place_and_message() {
        let record = panic_record("main", Some("src/lib.rs:1:2"), "boom");
        assert!(
            record.ends_with(" PANIC thread 'main' panicked at src/lib.rs:1:2: boom\n"),
            "{record:?}"
        );
        assert_eq!(record.lines().count(), 1);

        let record = panic_record("main", None, "boom");
        assert!(record.contains("unknown location"), "{record:?}");
    }

    #[test]
    fn panic_message_is_read_from_both_kinds_of_payload() {
        let borrowed: Box<dyn Any + Send> = Box::new("static text");
        let owned: Box<dyn Any + Send> = Box::new(String::from("formatted text"));
        let other: Box<dyn Any + Send> = Box::new(7_u8);

        assert_eq!(panic_message(borrowed.as_ref()), "static text");
        assert_eq!(panic_message(owned.as_ref()), "formatted text");
        assert_eq!(panic_message(other.as_ref()), "(no message)");
    }

    #[test]
    fn panic_hook_records_the_panic_then_runs_the_previous_hook() {
        let dir = tempfile::tempdir().unwrap();
        let original = Arc::new(std::panic::take_hook());
        let chained = Arc::new(AtomicBool::new(false));
        {
            let (original, chained) = (Arc::clone(&original), Arc::clone(&chained));
            std::panic::set_hook(Box::new(move |info| {
                chained.store(true, Ordering::SeqCst);
                original(info);
            }));
        }
        set_panic_hook(Some(dir.path().to_path_buf()));

        let outcome = std::thread::Builder::new()
            .name("panic-hook-test".into())
            .spawn(|| panic!("exploded with {}", 7))
            .unwrap()
            .join();

        std::panic::set_hook(Box::new(move |info| original(info)));
        assert!(outcome.is_err());
        assert!(
            chained.load(Ordering::SeqCst),
            "the previous hook still runs"
        );
        let logged = std::fs::read_to_string(log_file_in(dir.path())).unwrap_or_default();
        for part in ["'panic-hook-test'", "exploded with 7", file!()] {
            assert!(logged.contains(part), "{part} missing from: {logged:?}");
        }
    }
}
