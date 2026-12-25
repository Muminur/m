use crate::error::{AppError, StorageErrorCode};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::fmt;
use std::fs::{File, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use tauri::{AppHandle, Manager};
use tauri_plugin_dialog::{DialogExt, MessageDialogKind};

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum NetworkPolicy {
    Offline,
    LocalOnly,
    #[default]
    AllowAll,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum Theme {
    Light,
    Dark,
    #[default]
    System,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum AccelerationBackend {
    #[default]
    Auto,
    Cpu,
    Metal,
    /// Coming soon: requires .mlmodelc packages not yet available on any CDN.
    CoreMl,
}

impl fmt::Display for AccelerationBackend {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            AccelerationBackend::Auto => "auto",
            AccelerationBackend::Cpu => "cpu",
            AccelerationBackend::Metal => "metal",
            AccelerationBackend::CoreMl => "core_ml",
        })
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WatchFolderConfig {
    pub path: String,
    pub model_id: Option<String>,
    pub language: Option<String>,
    pub enabled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AppSettings {
    #[serde(default)]
    pub theme: Theme,
    #[serde(default = "default_language")]
    pub language: String,
    pub default_model_id: Option<String>,
    #[serde(default)]
    pub network_policy: NetworkPolicy,
    #[serde(default = "default_true")]
    pub logs_enabled: bool,
    #[serde(default)]
    pub watch_folders: Vec<WatchFolderConfig>,
    #[serde(default = "default_true")]
    pub show_onboarding: bool,
    #[serde(default)]
    pub global_shortcut_transcribe: Option<String>,
    #[serde(default)]
    pub global_shortcut_dictate: Option<String>,
    #[serde(default)]
    pub acceleration_backend: AccelerationBackend,
    #[serde(default)]
    pub auto_translate: bool,
    #[serde(default)]
    pub auto_translate_target_lang: Option<String>,
}

fn default_language() -> String {
    "en".to_string()
}

fn default_true() -> bool {
    true
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            theme: Theme::System,
            language: "en".to_string(),
            default_model_id: None,
            network_policy: NetworkPolicy::AllowAll,
            logs_enabled: true,
            watch_folders: vec![],
            show_onboarding: true,
            global_shortcut_transcribe: None,
            global_shortcut_dictate: None,
            acceleration_backend: AccelerationBackend::Auto,
            auto_translate: false,
            auto_translate_target_lang: None,
        }
    }
}

/// What had to be repaired while loading, so that the user can be told.
#[derive(Debug, Clone, PartialEq)]
pub enum Recovery {
    /// The file did not hold settings. It was copied to `backup` and replaced,
    /// or left in place if that failed, and the defaults are in use, offline.
    /// Without a `backup` the first save keeps the file under a new name.
    Corrupt {
        path: PathBuf,
        backup: Option<PathBuf>,
    },
    /// The file could not be read. It was left alone and the defaults are in
    /// use, offline. The first save keeps it under a new name.
    Unreadable { path: PathBuf, reason: String },
    /// The values of `fields` were not accepted and have been reset. The
    /// original file was copied to `backup`. Without one it was left alone,
    /// and the first save keeps it under a new name.
    Reset {
        path: PathBuf,
        fields: Vec<String>,
        backup: Option<PathBuf>,
    },
}

/// The labels in the names of settings files that were kept, by what was wrong
/// with them.
const UNREADABLE_LABEL: &str = "unreadable";
const CORRUPT_LABEL: &str = "corrupt";
const INVALID_LABEL: &str = "invalid";

/// Whether the settings file on disk holds something this run did not accept
/// and there is no copy of it, so that the next save has to keep it.
struct UnreadFile {
    /// The label to keep the file under, if the start left such a file.
    label: Option<&'static str>,
    /// Whether a save has kept the file since.
    kept: AtomicBool,
}

impl UnreadFile {
    fn after(recovery: Option<&Recovery>) -> Self {
        let label = match recovery {
            Some(Recovery::Unreadable { .. }) => Some(UNREADABLE_LABEL),
            Some(Recovery::Corrupt { backup: None, .. }) => Some(CORRUPT_LABEL),
            Some(Recovery::Reset { backup: None, .. }) => Some(INVALID_LABEL),
            // There is no such file, or there is a copy of it.
            Some(Recovery::Corrupt { .. } | Recovery::Reset { .. }) | None => None,
        };
        Self {
            label,
            kept: AtomicBool::new(false),
        }
    }

    /// The label under which the next save has to keep the file, if it has to.
    fn label_to_keep(&self) -> Option<&'static str> {
        self.label.filter(|_| !self.kept.load(Ordering::SeqCst))
    }
}

/// Waits between attempts while another process (antivirus, backup, indexer)
/// may be holding the file: about a third of a second in total.
const BUSY_RETRY_DELAYS_MS: [u64; 5] = [10, 20, 40, 80, 160];

fn retry_while_busy<T>(mut operation: impl FnMut() -> io::Result<T>) -> io::Result<T> {
    for delay in BUSY_RETRY_DELAYS_MS {
        match operation() {
            Err(error) if error.kind() != io::ErrorKind::NotFound => {
                std::thread::sleep(Duration::from_millis(delay));
            }
            result => return result,
        }
    }
    operation()
}

/// Replace `path` with what `write` produces. A crash, a full disk or any
/// other failure part way leaves the previous file as it was.
fn write_atomically(
    path: &Path,
    write: impl FnOnce(&mut File) -> io::Result<()>,
) -> io::Result<()> {
    let directory = path.parent().unwrap_or(Path::new("."));
    std::fs::create_dir_all(directory)?;
    // `make_in` rather than `NamedTempFile::new_in`: the latter creates files
    // marked temporary on Windows and private to the owner elsewhere, and the
    // settings file would inherit that.
    let mut temporary = tempfile::Builder::new()
        .prefix("settings-")
        .suffix(".tmp")
        .make_in(directory, |candidate| {
            OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(candidate)
        })?;
    write(temporary.as_file_mut())?;
    temporary.as_file().sync_all()?;
    // Closes the handle. Dropping the path removes the file if it still exists.
    let temporary = temporary.into_temp_path();
    // `rename` rather than `persist`: on Windows the latter cannot replace a
    // file that anything has open, even a reader that allows deletion.
    retry_while_busy(|| std::fs::rename(&temporary, path))
}

/// The settings object in `bytes`, or `None` if they do not hold one.
fn parse_object(bytes: &[u8]) -> Option<Map<String, Value>> {
    let text = std::str::from_utf8(bytes).ok()?;
    // Windows editors may put a byte order mark in front.
    match serde_json::from_str(text.strip_prefix('\u{feff}').unwrap_or(text)) {
        Ok(Value::Object(object)) => Some(object),
        _ => None,
    }
}

/// Copy `stored` onto `fallback` one field at a time, keeping each value that
/// `T` accepts. Returns the result and the names of the rejected fields.
fn overlay_valid_fields<T>(fallback: &T, stored: &Map<String, Value>) -> (Value, Vec<String>)
where
    T: Serialize + DeserializeOwned,
{
    let mut merged = serde_json::to_value(fallback).unwrap_or_default();
    let mut rejected = Vec::new();
    for (name, value) in stored {
        let mut candidate = merged.clone();
        candidate[name] = value.clone();
        if T::deserialize(&candidate).is_ok() {
            merged = candidate;
        } else {
            rejected.push(name.clone());
        }
    }
    (merged, rejected)
}

/// Keep every folder entry that still names a path. Values that cannot be read
/// are dropped, and a folder is only watched if its entry clearly says so.
fn repair_watch_folders(stored: &Value) -> Value {
    stored
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|entry| {
            let entry = entry.as_object()?;
            let unwatched = WatchFolderConfig {
                path: entry.get("path")?.as_str()?.to_string(),
                model_id: None,
                language: None,
                enabled: false,
            };
            Some(overlay_valid_fields(&unwatched, entry).0)
        })
        .collect()
}

/// Build settings from `stored` so that one bad value costs only that value.
/// Returns the settings and the names of the fields that were reset.
fn repair(stored: &Map<String, Value>) -> (AppSettings, Vec<String>) {
    let (mut merged, rejected) = overlay_valid_fields(&AppSettings::default(), stored);
    for name in &rejected {
        match name.as_str() {
            // A network choice that cannot be understood must not open the
            // network, so this one does not fall back to its default.
            "network_policy" => merged[name] = json!(NetworkPolicy::Offline),
            "watch_folders" => merged[name] = repair_watch_folders(&stored[name]),
            _ => {}
        }
    }
    let settings =
        serde_json::from_value(merged).unwrap_or_else(|_| AppSettings::offline_defaults());
    (settings, rejected)
}

/// A free name next to `path` under which to keep a file that could not be
/// used: `settings.json.<label>-<unix seconds>`.
fn backup_path(path: &Path, label: &str) -> PathBuf {
    let mut name = path.as_os_str().to_os_string();
    name.push(format!(".{label}-{}", chrono::Utc::now().timestamp()));
    let mut candidate = PathBuf::from(&name);
    let mut attempt = 1;
    while candidate.exists() {
        let mut numbered = name.clone();
        numbered.push(format!("-{attempt}"));
        candidate = PathBuf::from(numbered);
        attempt += 1;
    }
    candidate
}

/// Copy `from` to the new file `to`, which appears only once it is complete
/// and on disk.
fn copy_whole(from: &Path, to: &Path) -> io::Result<()> {
    let mut original = retry_while_busy(|| File::open(from))?;
    write_atomically(to, |copy| io::copy(&mut original, copy).map(drop))
}

/// Give the file at `path` the second name `other`. Both names stand for the
/// same contents, so this keeps the old ones only because
/// [`write_atomically`] puts a new file at `path` and never writes into the one
/// that is there.
fn add_name(path: &Path, other: &Path) -> io::Result<()> {
    retry_while_busy(|| {
        #[cfg(windows)]
        check_replaceable(path)?;
        std::fs::hard_link(path, other)
    })
}

/// Fails while another program holds the file in a way that rules out replacing
/// it. Windows would still give such a file a second name, but the save would
/// fail, and the second name could not be removed again either.
#[cfg(windows)]
fn check_replaceable(path: &Path) -> io::Result<()> {
    use std::os::windows::fs::OpenOptionsExt;
    const DELETE: u32 = 0x0001_0000;
    OpenOptions::new().access_mode(DELETE).open(path).map(drop)
}

/// Remove a copy that is not needed after all. Returns whether it is gone.
fn remove_copy(copy: &Path) -> bool {
    match retry_while_busy(|| std::fs::remove_file(copy)) {
        Ok(()) => true,
        Err(error) => {
            tracing::warn!(%error, copy = %copy.display(), "could not remove a settings copy");
            false
        }
    }
}

fn setting_label(field: &str) -> &str {
    match field {
        "theme" => "Theme",
        "language" => "Language",
        "default_model_id" => "Default model",
        "network_policy" => "Network access",
        "logs_enabled" => "Logging",
        "watch_folders" => "Watch folders",
        "show_onboarding" => "Welcome screen",
        "global_shortcut_transcribe" => "Transcription shortcut",
        "global_shortcut_dictate" => "Dictation shortcut",
        "acceleration_backend" => "Hardware acceleration",
        "auto_translate" => "Automatic translation",
        "auto_translate_target_lang" => "Translation language",
        other => other,
    }
}

/// Longest run of a folder that the notice puts on one line. The Windows dialog
/// does not wrap a path: it cuts a long one off with "…".
const NOTICE_LINE_CHARS: usize = 60;

/// `file` as its name and then its folder, each on a line of its own, so that
/// both can be read in full. A long folder continues on further lines, broken
/// after a path separator.
fn name_then_folder(file: &Path) -> String {
    let name = file.file_name().unwrap_or_default().to_string_lossy();
    let folder = file.parent().unwrap_or(Path::new("")).display().to_string();
    let mut message = format!("{name}\nin the folder\n");
    let mut width = 0;
    for part in folder.split_inclusive(std::path::is_separator) {
        let length = part.chars().count();
        if width > 0 && width + length > NOTICE_LINE_CHARS {
            message.push('\n');
            width = 0;
        }
        message.push_str(part);
        width += length;
    }
    message
}

/// The part of the notice about a file that is still at `path` without a copy:
/// the first save will keep it under a name with `label`.
fn will_be_kept(path: &Path, label: &str) -> String {
    format!(
        "The file was not changed:\n{}\n\nWhen you next change a setting, the file will be kept \
         in the same folder under a new name that begins with\n{}.{label}",
        name_then_folder(path),
        path.file_name().unwrap_or_default().to_string_lossy()
    )
}

/// The text of the one-time notice about settings that had to be recovered.
/// Plain English: it can appear before any interface language is known.
fn recovery_message(recovery: &Recovery) -> String {
    const OFFLINE: &str = "Network access is set to Offline, so that nothing is sent by mistake.";
    const UNTIL_CHANGED: &str = "It stays Offline until you change it in Settings.";
    match recovery {
        Recovery::Corrupt { path, backup } => {
            let old_file = match backup {
                Some(backup) => format!("The old file was kept as\n{}", name_then_folder(backup)),
                None => will_be_kept(path, CORRUPT_LABEL),
            };
            format!(
                "WhisperDesk could not read its settings file, so it is using the default \
                 settings.\n\n{OFFLINE} {UNTIL_CHANGED}\n\n{old_file}"
            )
        }
        Recovery::Unreadable { path, reason } => format!(
            "WhisperDesk could not read its settings file, so it is using the default settings \
             for now.\n\n{OFFLINE} It stays Offline until you change it in Settings or the file \
             can be read at a later start.\n\n{}\n\nReason: {reason}",
            will_be_kept(path, UNREADABLE_LABEL)
        ),
        Recovery::Reset {
            path,
            fields,
            backup,
        } => {
            let labels: Vec<&str> = fields.iter().map(|field| setting_label(field)).collect();
            let mut message = format!(
                "Some settings could not be read and were reset: {}.",
                labels.join(", ")
            );
            if fields.iter().any(|field| field == "network_policy") {
                message.push_str(&format!("\n\n{OFFLINE} {UNTIL_CHANGED}"));
            }
            match backup {
                Some(backup) => message.push_str(&format!(
                    "\n\nA copy of the old file was kept as\n{}",
                    name_then_folder(backup)
                )),
                None => {
                    message.push_str(&format!("\n\n{}", will_be_kept(path, INVALID_LABEL)));
                }
            }
            message
        }
    }
}

/// Tell the user without holding up startup: the dialog gets its own thread.
fn show_recovery_notice(app: &AppHandle, recovery: &Recovery) {
    app.dialog()
        .message(recovery_message(recovery))
        .title("WhisperDesk settings")
        .kind(MessageDialogKind::Warning)
        .show(|_| {});
}

impl AppSettings {
    fn settings_path(app: &AppHandle) -> Result<PathBuf, AppError> {
        app.path()
            .app_config_dir()
            .map(|dir| dir.join("settings.json"))
            .map_err(|_| AppError::StorageError {
                code: StorageErrorCode::IoError,
                message: "Failed to determine app config directory".into(),
            })
    }

    /// Load the app's settings, telling the user if anything had to be
    /// recovered. Only a missing config directory is an error.
    pub fn load(app: &AppHandle) -> Result<Self, AppError> {
        let (settings, recovery) = Self::load_from(&Self::settings_path(app)?);
        app.manage(UnreadFile::after(recovery.as_ref()));
        if let Some(recovery) = recovery {
            show_recovery_notice(app, &recovery);
        }
        Ok(settings)
    }

    /// Save the app's settings. [`load`](Self::load) must have run before.
    pub fn save(&self, app: &AppHandle) -> Result<(), AppError> {
        self.save_with(
            &Self::settings_path(app)?,
            &app.state::<UnreadFile>(),
            Self::save_to,
        )
    }

    /// What the app runs on when its settings file cannot be used: the
    /// defaults, but offline. What the file said about the network is not
    /// known, and it may have been Offline.
    fn offline_defaults() -> Self {
        Self {
            network_policy: NetworkPolicy::Offline,
            ..Self::default()
        }
    }

    /// Read the settings at `path`. This never fails: whatever cannot be used
    /// is replaced, and the returned [`Recovery`] says what happened. Only a
    /// start without a settings file allows network access by default.
    pub fn load_from(path: &Path) -> (Self, Option<Recovery>) {
        let bytes = match retry_while_busy(|| std::fs::read(path)) {
            Ok(bytes) => bytes,
            // There is no file: a first start. With a plain file where the
            // folder should be, Unix reports `NotADirectory` for that.
            Err(error)
                if matches!(
                    error.kind(),
                    io::ErrorKind::NotFound | io::ErrorKind::NotADirectory
                ) =>
            {
                let settings = Self::default();
                settings.save_or_warn(path);
                return (settings, None);
            }
            Err(error) => {
                tracing::error!(%error, path = %path.display(), "could not read the settings file");
                let recovery = Recovery::Unreadable {
                    path: path.to_path_buf(),
                    reason: error.to_string(),
                };
                return (Self::offline_defaults(), Some(recovery));
            }
        };

        match parse_object(&bytes) {
            Some(stored) => Self::from_stored(path, &stored, Self::save_to),
            None => Self::replace_corrupt(path, Self::save_to),
        }
    }

    /// Settings from a file that holds a JSON object. `save` is
    /// [`save_to`](Self::save_to), except in tests.
    fn from_stored(
        path: &Path,
        stored: &Map<String, Value>,
        save: fn(&Self, &Path) -> Result<(), AppError>,
    ) -> (Self, Option<Recovery>) {
        let (settings, fields) = repair(stored);
        if fields.is_empty() {
            return (settings, None);
        }

        // A value from a newer version must not be lost for good.
        let backup = settings.replace_with_copy(path, INVALID_LABEL, save);
        tracing::warn!(?fields, ?backup, "reset settings that could not be read");
        let recovery = Recovery::Reset {
            path: path.to_path_buf(),
            fields,
            backup,
        };
        (settings, Some(recovery))
    }

    /// Copy a file that does not hold settings to a new name and start over.
    /// `save` is [`save_to`](Self::save_to), except in tests.
    fn replace_corrupt(
        path: &Path,
        save: fn(&Self, &Path) -> Result<(), AppError>,
    ) -> (Self, Option<Recovery>) {
        let settings = Self::offline_defaults();
        let backup = settings.replace_with_copy(path, CORRUPT_LABEL, save);
        tracing::error!(path = %path.display(), ?backup, "corrupt settings file; using defaults");
        let recovery = Recovery::Corrupt {
            path: path.to_path_buf(),
            backup,
        };
        (settings, Some(recovery))
    }

    /// Copy the file at `path` to a new name with `label` and then save over
    /// it. Returns the copy, or `None` if there is none: without a copy nothing
    /// is saved, and a failed save removes the copy again.
    ///
    /// The file itself stays until the settings replace it in one step.
    /// Without a file the next start would be taken for a first one and allow
    /// network access; with the old one it recovers again.
    fn replace_with_copy(
        &self,
        path: &Path,
        label: &str,
        save: fn(&Self, &Path) -> Result<(), AppError>,
    ) -> Option<PathBuf> {
        let copy = backup_path(path, label);
        if let Err(error) = copy_whole(path, &copy) {
            tracing::warn!(%error, "could not copy the old settings file");
            return None;
        }
        if let Err(error) = save(self, path) {
            tracing::warn!(%error, "could not save the settings");
            // Otherwise every start would add another copy.
            return (!remove_copy(&copy)).then_some(copy);
        }
        Some(copy)
    }

    /// Save to `path`, first keeping a file there that `unread` says was not
    /// accepted and has no copy. `save` is [`save_to`](Self::save_to), except
    /// in tests.
    fn save_with(
        &self,
        path: &Path,
        unread: &UnreadFile,
        save: fn(&Self, &Path) -> Result<(), AppError>,
    ) -> Result<(), AppError> {
        let Some(label) = unread.label_to_keep() else {
            return save(self, path);
        };
        self.save_keeping_old_file(path, label, save)?;
        unread.kept.store(true, Ordering::SeqCst);
        Ok(())
    }

    /// Save to `path` and keep the file that was there under a new name with
    /// `label`. If that is not possible, nothing is saved. A failed save leaves
    /// the old file in place and no second one beside it.
    fn save_keeping_old_file(
        &self,
        path: &Path,
        label: &str,
        save: fn(&Self, &Path) -> Result<(), AppError>,
    ) -> Result<(), AppError> {
        let kept = backup_path(path, label);
        let has_second_name = match copy_whole(path, &kept) {
            Ok(()) => true,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return save(self, path),
            Err(error) => {
                tracing::warn!(%error, "could not copy the old settings file; linking it");
                add_name(path, &kept)
                    .inspect_err(|error| {
                        tracing::warn!(%error, "could not link the old settings file; moving it");
                    })
                    .is_ok()
            }
        };
        if has_second_name {
            save(self, path).inspect_err(|_| {
                remove_copy(&kept);
            })?;
        } else {
            // The last resort: until the save there is no settings file.
            match retry_while_busy(|| std::fs::rename(path, &kept)) {
                Ok(()) => {}
                Err(error) if error.kind() == io::ErrorKind::NotFound => {
                    return save(self, path);
                }
                Err(error) => {
                    return Err(AppError::StorageError {
                        code: StorageErrorCode::IoError,
                        message: format!(
                            "The settings were not saved, because the old settings file could \
                             not be kept under another name: {} ({error})",
                            path.display()
                        ),
                    });
                }
            }
            if let Err(save_error) = save(self, path) {
                return Err(match retry_while_busy(|| std::fs::rename(&kept, path)) {
                    Ok(()) => save_error,
                    Err(error) => {
                        tracing::error!(%error, "could not put the settings file back");
                        AppError::StorageError {
                            code: StorageErrorCode::IoError,
                            message: format!(
                                "{save_error}. The old settings file is now {}",
                                kept.display()
                            ),
                        }
                    }
                });
            }
        }
        tracing::warn!(kept = %kept.display(), "kept the old settings file");
        Ok(())
    }

    /// Write the settings to `path`, replacing the file in one step.
    pub fn save_to(&self, path: &Path) -> Result<(), AppError> {
        let content = serde_json::to_string_pretty(self).map_err(|e| AppError::StorageError {
            code: StorageErrorCode::IoError,
            message: format!("Failed to serialize settings: {}", e),
        })?;

        write_atomically(path, |file| file.write_all(content.as_bytes())).map_err(|e| {
            AppError::StorageError {
                code: StorageErrorCode::IoError,
                message: format!("Failed to write settings: {}", e),
            }
        })
    }

    fn save_or_warn(&self, path: &Path) {
        if let Err(error) = self.save_to(path) {
            tracing::warn!(%error, "could not save the settings");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_default_settings() {
        let s = AppSettings::default();
        assert_eq!(s.theme, Theme::System);
        assert_eq!(s.language, "en");
        assert_eq!(s.network_policy, NetworkPolicy::AllowAll);
        assert!(s.logs_enabled);
        assert!(s.show_onboarding);
    }

    #[test]
    fn test_settings_round_trip() {
        let s = AppSettings {
            theme: Theme::Dark,
            network_policy: NetworkPolicy::Offline,
            language: "nl".to_string(),
            ..AppSettings::default()
        };

        let json = serde_json::to_string(&s).unwrap();
        let s2: AppSettings = serde_json::from_str(&json).unwrap();

        assert_eq!(s2.theme, Theme::Dark);
        assert_eq!(s2.network_policy, NetworkPolicy::Offline);
        assert_eq!(s2.language, "nl");
    }

    #[test]
    fn test_network_policy_serialization() {
        let policy = NetworkPolicy::Offline;
        let json = serde_json::to_string(&policy).unwrap();
        assert_eq!(json, "\"offline\"");

        let policy2: NetworkPolicy = serde_json::from_str(&json).unwrap();
        assert_eq!(policy2, NetworkPolicy::Offline);
    }

    #[test]
    fn test_acceleration_backend_serialization() {
        let variants = [
            (AccelerationBackend::Auto, "\"auto\""),
            (AccelerationBackend::Cpu, "\"cpu\""),
            (AccelerationBackend::Metal, "\"metal\""),
            (AccelerationBackend::CoreMl, "\"core_ml\""),
        ];
        for (variant, expected) in &variants {
            let json = serde_json::to_string(variant).unwrap();
            assert_eq!(&json, expected, "wrong serialization for {:?}", variant);
            let back: AccelerationBackend = serde_json::from_str(&json).unwrap();
            assert_eq!(&back, variant);
        }
    }

    #[test]
    fn settings_backward_compat_without_translate_fields() {
        let json = r#"{"theme":"system","language":"en"}"#;
        let s: AppSettings = serde_json::from_str(json).unwrap();
        assert!(!s.auto_translate);
        assert!(s.auto_translate_target_lang.is_none());
    }

    #[test]
    fn test_settings_backward_compat_no_acceleration_field() {
        // Old settings JSON without acceleration_backend field must deserialize as Auto
        let old_json = r#"{"theme":"dark","language":"en","network_policy":"allow_all","logs_enabled":true,"watch_folders":[],"show_onboarding":false}"#;
        let s: AppSettings = serde_json::from_str(old_json).unwrap();
        assert_eq!(s.acceleration_backend, AccelerationBackend::Auto);
        assert_eq!(s.theme, Theme::Dark);
    }

    #[test]
    fn test_all_optional_fields_serialize() {
        let s = AppSettings {
            global_shortcut_transcribe: Some("Cmd+Shift+T".to_string()),
            global_shortcut_dictate: Some("Cmd+Shift+D".to_string()),
            show_onboarding: false,
            ..AppSettings::default()
        };

        let json = serde_json::to_value(&s).unwrap();
        assert_eq!(json["global_shortcut_transcribe"], "Cmd+Shift+T");
        assert_eq!(json["global_shortcut_dictate"], "Cmd+Shift+D");
        assert_eq!(json["show_onboarding"], false);
    }

    // ─── Durability (load_from / save_to) ────────────────────────────────

    use std::io::Read;

    fn settings_file(content: &[u8]) -> (tempfile::TempDir, PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        std::fs::write(&path, content).unwrap();
        (dir, path)
    }

    fn file_names(dir: &Path) -> Vec<String> {
        let mut names: Vec<String> = std::fs::read_dir(dir)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        names
    }

    fn as_json(settings: &AppSettings) -> Value {
        serde_json::to_value(settings).unwrap()
    }

    /// Settings in which every field differs from its default.
    fn customised() -> AppSettings {
        AppSettings {
            theme: Theme::Dark,
            language: "nl".to_string(),
            default_model_id: Some("large-v3".to_string()),
            network_policy: NetworkPolicy::Offline,
            logs_enabled: false,
            watch_folders: vec![WatchFolderConfig {
                path: "/tmp/inbox ü".to_string(),
                model_id: Some("base".to_string()),
                language: Some("de".to_string()),
                enabled: true,
            }],
            show_onboarding: false,
            global_shortcut_transcribe: Some("Cmd+Shift+T".to_string()),
            global_shortcut_dictate: Some("Cmd+Shift+D".to_string()),
            acceleration_backend: AccelerationBackend::Cpu,
            auto_translate: true,
            auto_translate_target_lang: Some("fr".to_string()),
        }
    }

    /// What the app runs on when its settings file could not be used.
    fn recovered() -> Value {
        as_json(&AppSettings {
            network_policy: NetworkPolicy::Offline,
            ..AppSettings::default()
        })
    }

    /// The backup of a corrupt file holds its bytes, and the next start is clean.
    fn assert_set_aside(content: &[u8]) {
        let (dir, path) = settings_file(content);

        let (settings, recovery) = AppSettings::load_from(&path);

        assert_eq!(as_json(&settings), recovered(), "{content:?}");
        let Some(Recovery::Corrupt {
            backup: Some(backup),
            ..
        }) = recovery
        else {
            panic!("expected a set-aside file for {content:?}, got {recovery:?}");
        };
        let name = backup.file_name().unwrap().to_string_lossy().into_owned();
        let seconds = name.strip_prefix("settings.json.corrupt-").expect(&name);
        assert!(seconds.parse::<u64>().is_ok(), "{name}");
        assert_eq!(backup.parent(), Some(dir.path()));
        assert_eq!(std::fs::read(&backup).unwrap(), content);
        let (again, recovery) = AppSettings::load_from(&path);
        assert_eq!(recovery, None, "told only once");
        assert_eq!(as_json(&again), recovered(), "still offline");
    }

    /// Failing to write the offline settings must not leave the next start
    /// without a file, which would make it a first start.
    #[test]
    fn corrupt_file_stays_when_the_offline_settings_cannot_be_saved() {
        let (dir, path) = settings_file(b"{\"theme\":");

        let (settings, recovery) = AppSettings::replace_corrupt(&path, |_, _| {
            Err(AppError::StorageError {
                code: StorageErrorCode::IoError,
                message: "disk full".into(),
            })
        });
        let left = std::fs::read(&path).ok();
        let files = file_names(dir.path());
        let next_start = AppSettings::load_from(&path).0;

        assert_eq!(as_json(&settings), recovered());
        assert_eq!(next_start.network_policy, NetworkPolicy::Offline);
        assert_eq!(left.as_deref(), Some(&b"{\"theme\":"[..]));
        assert_eq!(files, ["settings.json"]);
        assert!(
            matches!(&recovery, Some(Recovery::Corrupt { backup: None, .. })),
            "{recovery:?}"
        );
    }

    /// A crash at any moment must leave a settings file: without one the next
    /// start would be taken for a first start and go online.
    #[test]
    fn corrupt_file_stays_in_place_until_the_offline_settings_replace_it() {
        let (dir, path) = settings_file(b"{\"theme\":");

        let (_, recovery) = AppSettings::replace_corrupt(&path, |settings, path| {
            assert_eq!(
                std::fs::read(path).ok().as_deref(),
                Some(&b"{\"theme\":"[..]),
                "no settings file while the offline settings are saved"
            );
            settings.save_to(path)
        });

        let Some(Recovery::Corrupt {
            backup: Some(backup),
            ..
        }) = recovery
        else {
            panic!("expected a backup, got {recovery:?}");
        };
        assert_eq!(std::fs::read(&backup).unwrap(), b"{\"theme\":");
        let written: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(written, recovered());
        assert_eq!(file_names(dir.path()).len(), 2);
    }

    /// A folder stands in for a file that can be moved but not copied.
    #[test]
    fn corrupt_file_that_cannot_be_copied_is_left_alone() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        std::fs::create_dir(&path).unwrap();
        std::fs::write(path.join("inside"), b"old").unwrap();

        let (settings, recovery) =
            AppSettings::replace_corrupt(&path, |_, _| panic!("must not save"));

        assert_eq!(as_json(&settings), recovered());
        assert!(
            matches!(&recovery, Some(Recovery::Corrupt { backup: None, .. })),
            "{recovery:?}"
        );
        assert_eq!(std::fs::read(path.join("inside")).unwrap(), b"old");
        assert_eq!(file_names(dir.path()), ["settings.json"]);
    }

    #[test]
    fn corrupt_file_that_cannot_be_replaced_gathers_no_copies() {
        let (dir, path) = settings_file(b"{\"theme\":");

        for _ in 0..3 {
            let (_, recovery) = AppSettings::replace_corrupt(&path, disk_full);

            assert!(
                matches!(&recovery, Some(Recovery::Corrupt { backup: None, .. })),
                "{recovery:?}"
            );
            assert_eq!(std::fs::read(&path).unwrap(), b"{\"theme\":");
            assert_eq!(file_names(dir.path()), ["settings.json"]);
        }
    }

    #[test]
    fn load_recovers_from_empty_file() {
        assert_set_aside(b"");
    }

    #[test]
    fn load_recovers_from_truncated_json() {
        assert_set_aside(br#"{"theme":"dark""#);
    }

    #[test]
    fn load_sets_aside_content_that_is_not_a_settings_object() {
        for content in [
            &b"[]"[..],
            b"null",
            b"\"offline\"",
            b"\xff\xfe{\0}\0",
            b"\0\0\0\0\0\0",
        ] {
            assert_set_aside(content);
        }
    }

    #[test]
    fn unknown_enum_value_resets_only_that_field() {
        let mut stored = as_json(&customised());
        stored["theme"] = json!("solarized");
        let original = stored.to_string();
        let (_dir, path) = settings_file(original.as_bytes());

        let (settings, recovery) = AppSettings::load_from(&path);

        let mut expected = as_json(&customised());
        expected["theme"] = json!("system");
        assert_eq!(as_json(&settings), expected);
        let Some(Recovery::Reset {
            fields,
            backup: Some(backup),
            ..
        }) = recovery
        else {
            panic!("expected one reset field, got {recovery:?}");
        };
        assert_eq!(fields, ["theme"]);
        assert_eq!(std::fs::read_to_string(backup).unwrap(), original);
        let (again, recovery) = AppSettings::load_from(&path);
        assert_eq!(recovery, None, "told only once");
        assert_eq!(as_json(&again), expected);
    }

    #[test]
    fn bad_network_policy_falls_back_to_offline() {
        for bad in [json!("proxy_only"), json!(null), json!("Offline"), json!(7)] {
            let mut stored = as_json(&customised());
            stored["network_policy"] = bad.clone();
            let (_dir, path) = settings_file(stored.to_string().as_bytes());

            let (settings, recovery) = AppSettings::load_from(&path);

            assert_eq!(settings.network_policy, NetworkPolicy::Offline, "{bad}");
            assert_eq!(settings.theme, Theme::Dark, "{bad}");
            assert!(
                matches!(&recovery, Some(Recovery::Reset { fields, .. }) if fields == &["network_policy"]),
                "{bad}: {recovery:?}"
            );
        }
    }

    #[test]
    fn bad_watch_folder_entry_keeps_the_other_folders() {
        let stored = json!({
            "network_policy": "local_only",
            "watch_folders": [
                {"path": "a", "model_id": "base", "language": null, "enabled": true},
                {"path": "b", "model_id": "base", "language": ["x"], "enabled": "yes"},
                {"enabled": true},
                42
            ]
        });
        let (_dir, path) = settings_file(stored.to_string().as_bytes());

        let (settings, recovery) = AppSettings::load_from(&path);

        assert_eq!(
            as_json(&settings)["watch_folders"],
            json!([
                {"path": "a", "model_id": "base", "language": null, "enabled": true},
                {"path": "b", "model_id": "base", "language": null, "enabled": false}
            ])
        );
        assert_eq!(settings.network_policy, NetworkPolicy::LocalOnly);
        assert!(
            matches!(&recovery, Some(Recovery::Reset { fields, .. }) if fields == &["watch_folders"]),
            "{recovery:?}"
        );
    }

    #[test]
    fn watch_folders_that_are_not_a_list_reset_to_none() {
        let (_dir, path) = settings_file(br#"{"watch_folders":"none","language":"de"}"#);

        let (settings, recovery) = AppSettings::load_from(&path);

        assert!(settings.watch_folders.is_empty());
        assert_eq!(settings.language, "de");
        assert!(
            matches!(&recovery, Some(Recovery::Reset { fields, .. }) if fields == &["watch_folders"]),
            "{recovery:?}"
        );
    }

    #[test]
    fn load_missing_file_creates_defaults_without_a_notice() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("not yet created").join("settings.json");

        let (settings, recovery) = AppSettings::load_from(&path);

        assert_eq!(recovery, None);
        assert_eq!(as_json(&settings), as_json(&AppSettings::default()));
        assert_eq!(settings.network_policy, NetworkPolicy::AllowAll);
        let written: AppSettings =
            serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(as_json(&written), as_json(&settings));
    }

    #[test]
    fn load_continues_when_defaults_cannot_be_written() {
        let (_dir, not_a_directory) = settings_file(b"");

        let (settings, _) = AppSettings::load_from(&not_a_directory.join("settings.json"));

        assert_eq!(as_json(&settings), as_json(&AppSettings::default()));
    }

    #[test]
    fn load_survives_an_unreadable_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        std::fs::create_dir(&path).unwrap();

        let (settings, recovery) = AppSettings::load_from(&path);

        assert_eq!(as_json(&settings), recovered());
        assert!(
            matches!(&recovery, Some(Recovery::Unreadable { .. })),
            "{recovery:?}"
        );
        assert!(path.is_dir(), "left as it was");
    }

    #[test]
    fn load_accepts_newer_file_with_unknown_fields() {
        let mut stored = as_json(&customised());
        stored["proxy"] = json!({"url": "http://localhost"});
        stored["watch_folders"][0]["recursive"] = json!(true);
        let original = stored.to_string();
        let (dir, path) = settings_file(original.as_bytes());

        let (settings, recovery) = AppSettings::load_from(&path);

        assert_eq!(recovery, None);
        assert_eq!(as_json(&settings), as_json(&customised()));
        assert_eq!(std::fs::read_to_string(&path).unwrap(), original);
        assert_eq!(file_names(dir.path()), ["settings.json"]);
    }

    #[test]
    fn load_accepts_older_file_missing_newer_fields() {
        let original = r#"{"theme":"dark","language":"de","network_policy":"offline"}"#;
        let (dir, path) = settings_file(original.as_bytes());

        let (settings, recovery) = AppSettings::load_from(&path);

        assert_eq!(recovery, None);
        assert_eq!(settings.theme, Theme::Dark);
        assert_eq!(settings.language, "de");
        assert_eq!(settings.network_policy, NetworkPolicy::Offline);
        assert!(settings.logs_enabled && settings.show_onboarding);
        assert_eq!(std::fs::read_to_string(&path).unwrap(), original);
        assert_eq!(file_names(dir.path()), ["settings.json"]);
    }

    #[test]
    fn load_accepts_a_utf8_byte_order_mark() {
        let (_dir, path) = settings_file("\u{feff}{\"language\":\"nl\"}".as_bytes());

        let (settings, recovery) = AppSettings::load_from(&path);

        assert_eq!(recovery, None);
        assert_eq!(settings.language, "nl");
    }

    #[test]
    fn settings_format_on_disk_is_unchanged() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        // What earlier releases write, and read with `serde_json::from_str`.
        let released = serde_json::to_string_pretty(&customised()).unwrap();

        customised().save_to(&path).unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), released);

        let (settings, recovery) = AppSettings::load_from(&path);
        assert_eq!(recovery, None);
        assert_eq!(as_json(&settings), as_json(&customised()));
    }

    #[test]
    fn save_replaces_file_atomically() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        AppSettings::default().save_to(&path).unwrap();
        let before = std::fs::read_to_string(&path).unwrap();
        // A handle on the old file sees what happens to that file itself.
        let mut old_file = File::open(&path).unwrap();

        customised().save_to(&path).unwrap();

        let mut seen = String::new();
        old_file.read_to_string(&mut seen).unwrap();
        assert_eq!(seen, before, "the old file is replaced, not rewritten");
        assert_eq!(
            std::fs::read_to_string(&path).unwrap(),
            serde_json::to_string_pretty(&customised()).unwrap()
        );
        assert_eq!(file_names(dir.path()), ["settings.json"]);
    }

    #[test]
    fn failed_write_keeps_previous_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        customised().save_to(&path).unwrap();
        let before = std::fs::read(&path).unwrap();

        let error = write_atomically(&path, |file| {
            file.write_all(b"{\"theme\":")?;
            Err(io::Error::other("disk full"))
        })
        .unwrap_err();

        assert_eq!(error.to_string(), "disk full");
        assert_eq!(std::fs::read(&path).unwrap(), before);
        assert_eq!(file_names(dir.path()), ["settings.json"]);
    }

    /// Windows refuses to replace a file while a handle that does not share
    /// deletion is open on it, as antivirus and backup tools may hold.
    #[cfg(windows)]
    fn hold(path: &Path) -> File {
        const SHARE_READ_AND_WRITE: u32 = 0x1 | 0x2;
        hold_sharing(path, SHARE_READ_AND_WRITE)
    }

    /// Nobody else can read, replace or move the file.
    #[cfg(windows)]
    fn hold_exclusively(path: &Path) -> File {
        hold_sharing(path, 0)
    }

    #[cfg(windows)]
    fn hold_sharing(path: &Path, share_mode: u32) -> File {
        use std::os::windows::fs::OpenOptionsExt;
        std::fs::OpenOptions::new()
            .read(true)
            .share_mode(share_mode)
            .open(path)
            .unwrap()
    }

    #[cfg(windows)]
    #[test]
    fn save_waits_for_a_briefly_held_file() {
        let (dir, path) = settings_file(b"{}");
        let held = hold(&path);
        let release = std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(50));
            drop(held);
        });

        customised().save_to(&path).unwrap();

        release.join().unwrap();
        assert_eq!(AppSettings::load_from(&path).0.language, "nl");
        assert_eq!(file_names(dir.path()), ["settings.json"]);
    }

    #[cfg(windows)]
    #[test]
    fn save_to_a_held_file_fails_and_keeps_the_old_content() {
        let (dir, path) = settings_file(b"{}");
        let held = hold(&path);

        assert!(customised().save_to(&path).is_err());

        drop(held);
        assert_eq!(std::fs::read(&path).unwrap(), b"{}");
        assert_eq!(file_names(dir.path()), ["settings.json"]);
    }

    #[cfg(windows)]
    #[test]
    fn corrupt_file_that_cannot_be_moved_is_not_overwritten() {
        let (dir, path) = settings_file(b"{\"theme\":");
        let held = hold(&path);

        let (settings, recovery) = AppSettings::load_from(&path);

        drop(held);
        assert_eq!(as_json(&settings), recovered());
        assert!(
            matches!(&recovery, Some(Recovery::Corrupt { backup: None, .. })),
            "{recovery:?}"
        );
        assert_eq!(std::fs::read(&path).unwrap(), b"{\"theme\":");
        assert_eq!(file_names(dir.path()), ["settings.json"]);
    }

    fn disk_full(_: &AppSettings, _: &Path) -> Result<(), AppError> {
        Err(AppError::StorageError {
            code: StorageErrorCode::IoError,
            message: "disk full".into(),
        })
    }

    /// The state after a start at which the settings file could not be read.
    fn unread() -> UnreadFile {
        UnreadFile::after(Some(&Recovery::Unreadable {
            path: PathBuf::new(),
            reason: String::new(),
        }))
    }

    /// The files in `dir` that were kept under a name with `label`.
    fn kept_as(label: &str, dir: &Path) -> Vec<PathBuf> {
        file_names(dir)
            .iter()
            .filter(|name| name.starts_with(&format!("settings.json.{label}-")))
            .map(|name| dir.join(name))
            .collect()
    }

    /// The files in `dir` that were kept because they could not be read.
    fn kept_unread(dir: &Path) -> Vec<PathBuf> {
        kept_as("unreadable", dir)
    }

    /// What a start reports that left a file it did not accept at `path`
    /// without a copy, and the label for keeping that file.
    fn starts_without_a_copy(path: &Path) -> [(&'static str, Recovery); 3] {
        let path = path.to_path_buf();
        [
            (
                "invalid",
                Recovery::Reset {
                    path: path.clone(),
                    fields: vec!["theme".into()],
                    backup: None,
                },
            ),
            (
                "corrupt",
                Recovery::Corrupt {
                    path: path.clone(),
                    backup: None,
                },
            ),
            (
                "unreadable",
                Recovery::Unreadable {
                    path,
                    reason: "access denied".into(),
                },
            ),
        ]
    }

    #[test]
    fn first_save_after_a_start_without_a_copy_keeps_the_old_file() {
        for i in 0..3 {
            let (dir, path) = settings_file(b"the old settings");
            let (label, recovery) = starts_without_a_copy(&path)[i].clone();
            let unread = UnreadFile::after(Some(&recovery));

            assert!(customised().save_with(&path, &unread, disk_full).is_err());
            assert_eq!(std::fs::read(&path).unwrap(), b"the old settings");
            assert_eq!(file_names(dir.path()), ["settings.json"], "{label}");

            for settings in [customised(), AppSettings::default()] {
                settings
                    .save_with(&path, &unread, AppSettings::save_to)
                    .unwrap();

                let kept = kept_as(label, dir.path());
                assert_eq!(kept.len(), 1, "{label}: {:?}", file_names(dir.path()));
                assert_eq!(std::fs::read(&kept[0]).unwrap(), b"the old settings");
                assert_eq!(file_names(dir.path()).len(), 2, "kept only once");
                let saved = AppSettings::load_from(&path).0;
                assert_eq!(as_json(&saved), as_json(&settings));
            }
        }
    }

    #[test]
    fn save_after_a_start_that_made_a_copy_keeps_no_second_one() {
        for content in [&br#"{"theme":"solarized"}"#[..], b"{\"theme\":"] {
            let (dir, path) = settings_file(content);
            let (_, recovery) = AppSettings::load_from(&path);
            assert_eq!(file_names(dir.path()).len(), 2);

            customised()
                .save_with(
                    &path,
                    &UnreadFile::after(recovery.as_ref()),
                    AppSettings::save_to,
                )
                .unwrap();

            assert_eq!(file_names(dir.path()).len(), 2);
        }
    }

    /// A folder stands in for a file that can be moved but not copied.
    #[test]
    fn file_with_rejected_values_that_cannot_be_copied_is_kept_by_the_first_save() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        std::fs::create_dir(&path).unwrap();
        std::fs::write(path.join("inside"), b"old").unwrap();
        let stored = parse_object(br#"{"theme":"solarized","language":"de"}"#).unwrap();

        let (settings, recovery) =
            AppSettings::from_stored(&path, &stored, |_, _| panic!("must not save"));

        assert_eq!(settings.language, "de");
        assert!(
            matches!(&recovery, Some(Recovery::Reset { backup: None, .. })),
            "{recovery:?}"
        );
        assert_eq!(file_names(dir.path()), ["settings.json"]);

        customised()
            .save_with(
                &path,
                &UnreadFile::after(recovery.as_ref()),
                AppSettings::save_to,
            )
            .unwrap();
        let kept = kept_as("invalid", dir.path());
        assert_eq!(kept.len(), 1, "{:?}", file_names(dir.path()));
        assert_eq!(std::fs::read(kept[0].join("inside")).unwrap(), b"old");
        assert_eq!(AppSettings::load_from(&path).0.language, "nl");
    }

    #[test]
    fn file_with_rejected_values_that_cannot_be_replaced_gathers_no_copies() {
        let original = br#"{"theme":"solarized","language":"de"}"#;
        let (dir, path) = settings_file(original);
        let stored = parse_object(original).unwrap();

        let mut last_start = None;
        for _ in 0..2 {
            let (settings, recovery) = AppSettings::from_stored(&path, &stored, disk_full);

            assert_eq!(settings.language, "de");
            assert_eq!(file_names(dir.path()), ["settings.json"]);
            assert_eq!(std::fs::read(&path).unwrap(), original);
            assert!(
                matches!(&recovery, Some(Recovery::Reset { backup: None, .. })),
                "{recovery:?}"
            );
            last_start = recovery;
        }

        // The copy is gone, so the first save has to keep the file after all.
        customised()
            .save_with(
                &path,
                &UnreadFile::after(last_start.as_ref()),
                AppSettings::save_to,
            )
            .unwrap();
        let kept = kept_as("invalid", dir.path());
        assert_eq!(kept.len(), 1, "{:?}", file_names(dir.path()));
        assert_eq!(std::fs::read(&kept[0]).unwrap(), original);
        assert_eq!(AppSettings::load_from(&path).0.language, "nl");
    }

    /// Until the result is dropped, the file at `path` can be neither copied
    /// nor given another name.
    #[cfg(windows)]
    fn prevent_keeping(path: &Path) -> File {
        hold_exclusively(path)
    }

    #[cfg(unix)]
    fn prevent_keeping(path: &Path) -> impl Drop {
        use std::os::unix::fs::PermissionsExt;
        struct ReadOnlyFolder(PathBuf);
        impl Drop for ReadOnlyFolder {
            fn drop(&mut self) {
                std::fs::set_permissions(&self.0, PermissionsExt::from_mode(0o755)).unwrap();
            }
        }
        let folder = path.parent().unwrap().to_path_buf();
        std::fs::set_permissions(&folder, PermissionsExt::from_mode(0o555)).unwrap();
        ReadOnlyFolder(folder)
    }

    #[test]
    fn nothing_is_saved_while_the_old_file_cannot_be_kept() {
        for i in 0..3 {
            let (dir, path) = settings_file(b"the old settings");
            let (label, recovery) = starts_without_a_copy(&path)[i].clone();
            let unread = UnreadFile::after(Some(&recovery));

            let prevented = prevent_keeping(&path);
            let error = customised()
                .save_with(&path, &unread, |_, _| panic!("must not save"))
                .unwrap_err()
                .to_string();
            drop(prevented);

            assert!(error.contains("not saved"), "{label}: {error}");
            assert!(error.contains(&path.display().to_string()), "{error}");
            assert_eq!(std::fs::read(&path).unwrap(), b"the old settings");
            assert_eq!(file_names(dir.path()), ["settings.json"]);

            customised()
                .save_with(&path, &unread, AppSettings::save_to)
                .unwrap();
            assert_eq!(kept_as(label, dir.path()).len(), 1, "kept once it can be");
        }
    }

    #[test]
    fn notice_without_a_copy_says_how_the_old_file_will_be_kept() {
        let path = PathBuf::from("config").join("settings.json");
        for (label, recovery) in starts_without_a_copy(&path) {
            let message = recovery_message(&recovery);

            for part in ["The file was not changed", "When you next change a setting"] {
                assert!(message.contains(part), "{part} missing from: {message}");
            }
            assert!(names_file(&message, &path), "{message}");
            assert!(
                has_line(&message, &format!("settings.json.{label}")),
                "{message}"
            );
            assert!(!message.contains("will replace it"), "{message}");
        }
    }

    #[test]
    fn first_save_after_an_unreadable_start_keeps_the_old_file() {
        // The file can be read again by now, as after a brief hold at start.
        let (dir, path) = settings_file(b"the old settings");
        let unread = unread();

        customised()
            .save_with(&path, &unread, AppSettings::save_to)
            .unwrap();

        let kept = kept_unread(dir.path());
        assert_eq!(kept.len(), 1, "{:?}", file_names(dir.path()));
        assert_eq!(std::fs::read(&kept[0]).unwrap(), b"the old settings");
        assert_eq!(AppSettings::load_from(&path).0.language, "nl");

        AppSettings::default()
            .save_with(&path, &unread, AppSettings::save_to)
            .unwrap();

        assert_eq!(kept_unread(dir.path()), kept, "kept only once");
        assert_eq!(file_names(dir.path()).len(), 2);
        assert_eq!(AppSettings::load_from(&path).0.language, "en");
    }

    #[test]
    fn old_file_stays_in_place_until_the_first_save_replaces_it() {
        let (dir, path) = settings_file(b"the old settings");

        customised()
            .save_with(&path, &unread(), |settings, path| {
                assert_eq!(std::fs::read(path).unwrap(), b"the old settings");
                assert_eq!(kept_unread(path.parent().unwrap()).len(), 1);
                settings.save_to(path)
            })
            .unwrap();

        assert_eq!(kept_unread(dir.path()).len(), 1);
    }

    #[test]
    fn failed_first_save_leaves_one_file_and_the_next_one_still_keeps_it() {
        let (dir, path) = settings_file(b"the old settings");
        let unread = unread();

        assert!(customised().save_with(&path, &unread, disk_full).is_err());

        assert_eq!(std::fs::read(&path).unwrap(), b"the old settings");
        assert_eq!(file_names(dir.path()), ["settings.json"]);

        customised()
            .save_with(&path, &unread, AppSettings::save_to)
            .unwrap();
        let kept = kept_unread(dir.path());
        assert_eq!(kept.len(), 1);
        assert_eq!(std::fs::read(&kept[0]).unwrap(), b"the old settings");
    }

    /// A folder stands in for a file that can be moved but not read.
    #[test]
    fn old_file_that_cannot_be_copied_is_moved_aside() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        std::fs::create_dir(&path).unwrap();
        std::fs::write(path.join("inside"), b"old").unwrap();
        let (_, recovery) = AppSettings::load_from(&path);
        let unread = UnreadFile::after(recovery.as_ref());

        assert!(customised().save_with(&path, &unread, disk_full).is_err());
        assert_eq!(file_names(dir.path()), ["settings.json"], "put back");
        assert_eq!(std::fs::read(path.join("inside")).unwrap(), b"old");

        customised()
            .save_with(&path, &unread, AppSettings::save_to)
            .unwrap();
        let kept = kept_unread(dir.path());
        assert_eq!(kept.len(), 1);
        assert_eq!(std::fs::read(kept[0].join("inside")).unwrap(), b"old");
        assert_eq!(AppSettings::load_from(&path).0.language, "nl");
        assert_eq!(file_names(dir.path()).len(), 2);
    }

    /// Until the result is dropped, the file at `path` cannot be read, and so
    /// not copied, but it can be replaced and given a second name.
    #[cfg(windows)]
    fn prevent_reading(path: &Path) -> File {
        const SHARE_DELETE: u32 = 0x4;
        hold_sharing(path, SHARE_DELETE)
    }

    #[cfg(unix)]
    fn prevent_reading(path: &Path) -> impl Drop {
        use std::os::unix::fs::PermissionsExt;
        // Holds the file itself, whatever it is called by the end.
        struct Unreadable(File);
        impl Drop for Unreadable {
            fn drop(&mut self) {
                self.0
                    .set_permissions(PermissionsExt::from_mode(0o644))
                    .unwrap();
            }
        }
        let file = File::open(path).unwrap();
        file.set_permissions(PermissionsExt::from_mode(0o000))
            .unwrap();
        Unreadable(file)
    }

    /// A crash at any moment must leave a settings file, also when the old one
    /// cannot be copied.
    #[test]
    fn old_file_that_cannot_be_copied_stays_in_place_until_it_is_replaced() {
        let (dir, path) = settings_file(b"the old settings");
        let prevented = prevent_reading(&path);

        customised()
            .save_with(&path, &unread(), |settings, path| {
                assert!(path.exists(), "no settings file during the save");
                assert_eq!(kept_unread(path.parent().unwrap()).len(), 1);
                settings.save_to(path)
            })
            .unwrap();
        drop(prevented);

        let kept = kept_unread(dir.path());
        assert_eq!(kept.len(), 1, "{:?}", file_names(dir.path()));
        assert_eq!(std::fs::read(&kept[0]).unwrap(), b"the old settings");
        assert_eq!(AppSettings::load_from(&path).0.language, "nl");
        assert_eq!(file_names(dir.path()).len(), 2);
    }

    #[test]
    fn failed_save_over_a_file_that_cannot_be_copied_leaves_only_that_file() {
        let (dir, path) = settings_file(b"the old settings");
        let unread = unread();
        let prevented = prevent_reading(&path);

        for _ in 0..2 {
            let error = customised()
                .save_with(&path, &unread, |settings, path| {
                    assert!(path.exists(), "no settings file during the save");
                    disk_full(settings, path)
                })
                .unwrap_err();
            assert!(error.to_string().contains("disk full"), "{error}");
            assert_eq!(file_names(dir.path()), ["settings.json"]);
        }
        drop(prevented);

        assert_eq!(std::fs::read(&path).unwrap(), b"the old settings");
    }

    #[test]
    fn save_after_a_normal_start_keeps_no_old_file() {
        let (dir, path) = settings_file(br#"{"language":"de"}"#);
        let (_, recovery) = AppSettings::load_from(&path);

        customised()
            .save_with(
                &path,
                &UnreadFile::after(recovery.as_ref()),
                AppSettings::save_to,
            )
            .unwrap();

        assert_eq!(file_names(dir.path()), ["settings.json"]);
        assert_eq!(AppSettings::load_from(&path).0.language, "nl");
    }

    #[test]
    fn first_save_just_saves_when_the_unread_file_is_gone() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        let unread = unread();

        for _ in 0..2 {
            customised()
                .save_with(&path, &unread, AppSettings::save_to)
                .unwrap();
            assert_eq!(file_names(dir.path()), ["settings.json"]);
        }
    }

    /// Another program has the file open and shares nothing.
    #[cfg(windows)]
    #[test]
    fn file_that_can_neither_be_copied_nor_moved_fails_the_save() {
        let (dir, path) = settings_file(br#"{"language":"de"}"#);
        let held = hold_exclusively(&path);
        let (_, recovery) = AppSettings::load_from(&path);
        assert!(
            matches!(&recovery, Some(Recovery::Unreadable { .. })),
            "{recovery:?}"
        );
        let unread = UnreadFile::after(recovery.as_ref());

        let error = customised()
            .save_with(&path, &unread, |_, _| panic!("must not save"))
            .unwrap_err()
            .to_string();

        assert!(error.contains(&path.display().to_string()), "{error}");
        drop(held);
        assert_eq!(std::fs::read(&path).unwrap(), br#"{"language":"de"}"#);
        assert_eq!(file_names(dir.path()), ["settings.json"]);

        customised()
            .save_with(&path, &unread, AppSettings::save_to)
            .unwrap();
        assert_eq!(kept_unread(dir.path()).len(), 1, "kept once it is free");
    }

    #[test]
    fn unreadable_notice_says_how_the_old_file_will_be_kept() {
        let message = recovery_message(&Recovery::Unreadable {
            path: PathBuf::from("config").join("settings.json"),
            reason: "access denied".into(),
        });

        for part in ["kept", "settings.json.unreadable"] {
            assert!(message.contains(part), "{part} missing from: {message}");
        }
        assert!(!message.contains("will replace it"), "{message}");
    }

    /// Whether `line` is a line of `message` on its own.
    fn has_line(message: &str, line: &str) -> bool {
        message.lines().any(|found| found == line)
    }

    /// Whether `file` is given in full, its name and its folder each on a line
    /// of their own.
    fn names_file(message: &str, file: &Path) -> bool {
        let name = file.file_name().unwrap().to_str().unwrap();
        let folder = file.parent().unwrap().display().to_string();
        has_line(message, name) && has_line(message, &folder)
    }

    #[test]
    fn recovery_message_says_what_happened_and_where_the_old_file_is() {
        let backup = PathBuf::from("config").join("settings.json.invalid-1");

        let message = recovery_message(&Recovery::Reset {
            path: PathBuf::from("config").join("settings.json"),
            fields: vec!["network_policy".into(), "theme".into()],
            backup: Some(backup.clone()),
        });
        for part in ["Network access", "Theme", "Offline"] {
            assert!(message.contains(part), "{part} missing from: {message}");
        }
        assert!(names_file(&message, &backup), "{message}");

        let message = recovery_message(&Recovery::Reset {
            path: PathBuf::from("config").join("settings.json"),
            fields: vec!["theme".into()],
            backup: Some(backup.clone()),
        });
        assert!(!message.contains("Offline"), "{message}");

        let message = recovery_message(&Recovery::Corrupt {
            path: PathBuf::from("config").join("settings.json"),
            backup: Some(backup.clone()),
        });
        for part in ["default settings", "Offline"] {
            assert!(message.contains(part), "{part} missing from: {message}");
        }
        assert!(names_file(&message, &backup), "{message}");

        let path = PathBuf::from("config").join("settings.json");
        let message = recovery_message(&Recovery::Unreadable {
            path: path.clone(),
            reason: "access denied".into(),
        });
        for part in ["default settings", "access denied"] {
            assert!(message.contains(part), "{part} missing from: {message}");
        }
        assert!(names_file(&message, &path), "{message}");
    }

    #[test]
    fn unusable_file_leaves_the_app_offline_and_the_notice_says_so() {
        let (_corrupt, truncated) = settings_file(br#"{"network_policy":"offline""#);
        let dir = tempfile::tempdir().unwrap();
        let unreadable = dir.path().join("settings.json");
        std::fs::create_dir(&unreadable).unwrap();

        for path in [truncated, unreadable] {
            let (settings, recovery) = AppSettings::load_from(&path);

            assert_eq!(settings.network_policy, NetworkPolicy::Offline);
            let message = recovery_message(&recovery.expect("a notice"));
            for part in [
                "could not read its settings",
                "default settings",
                "Network access is set to Offline",
                "in Settings",
            ] {
                assert!(message.contains(part), "{part} missing from: {message}");
            }
            assert!(!message.contains("allowed"), "{message}");
        }
    }

    #[test]
    fn notice_gives_every_file_as_a_name_and_a_folder() {
        let folder: PathBuf = [
            "home",
            "Some One",
            "AppData",
            "Roaming",
            "com.whisperdesk.app",
        ]
        .iter()
        .collect();
        let path = folder.join("settings.json");
        let copy = folder.join("settings.json.corrupt-1798148000");

        for (recovery, file) in [
            (
                Recovery::Corrupt {
                    path: path.clone(),
                    backup: Some(copy.clone()),
                },
                &copy,
            ),
            (
                Recovery::Corrupt {
                    path: path.clone(),
                    backup: None,
                },
                &path,
            ),
            (
                Recovery::Unreadable {
                    path: path.clone(),
                    reason: "access denied".into(),
                },
                &path,
            ),
            (
                Recovery::Reset {
                    path: path.clone(),
                    fields: vec!["theme".into()],
                    backup: Some(copy.clone()),
                },
                &copy,
            ),
            (
                Recovery::Reset {
                    path: path.clone(),
                    fields: vec!["theme".into()],
                    backup: None,
                },
                &path,
            ),
        ] {
            let message = recovery_message(&recovery);
            assert!(names_file(&message, file), "{message}");
        }
    }

    #[test]
    fn notice_breaks_a_long_folder_between_its_parts() {
        /// The Windows dialog showed a path of 75 characters in full and cut
        /// one of 85 short.
        const DIALOG_SHOWS_CHARS: usize = 75;
        let folder: PathBuf = std::iter::repeat_n("a-rather-long-folder-name", 6).collect();

        let message = recovery_message(&Recovery::Corrupt {
            path: folder.join("settings.json"),
            backup: Some(folder.join("settings.json.corrupt-1798148000")),
        });

        let lines: Vec<&str> = message.lines().collect();
        assert!(
            lines.iter().all(|line| {
                !line.contains(std::path::MAIN_SEPARATOR)
                    || line.chars().count() <= DIALOG_SHOWS_CHARS
            }),
            "{message}"
        );
        // Read on from line to line, they still spell the whole folder.
        assert!(
            lines.concat().contains(&folder.display().to_string()),
            "{message}"
        );
    }
}
