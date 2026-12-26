use crate::database::segments::SegmentRow;
use crate::error::{AppError, IntegrationErrorCode};
use std::collections::BTreeSet;
use std::fs::OpenOptions;
use std::io::{self, Write};
use std::path::{Path, PathBuf};

/// Front matter property naming the transcript a note was written from.
const MARKER_KEY: &str = "whisperdesk_id";

/// Longest file name before the extension, in bytes. Leaves room for a number
/// and `.md` within the 255 that file systems allow.
const MAX_STEM_BYTES: usize = 180;

/// How many numbered notes with one title are tried.
const MAX_SAME_TITLE: u32 = 1000;

/// Configuration for Obsidian vault export.
pub struct ObsidianConfig {
    pub vault_path: String,
}

/// Format milliseconds as HH:MM:SS.
fn format_duration(ms: i64) -> String {
    let total_secs = ms / 1000;
    let h = total_secs / 3600;
    let m = (total_secs % 3600) / 60;
    let s = total_secs % 60;
    format!("{:02}:{:02}:{:02}", h, m, s)
}

/// Format a segment timestamp as [HH:MM:SS].
fn format_timestamp(ms: i64) -> String {
    format!("[{}]", format_duration(ms))
}

/// Turn a title into a file name (without extension) that Windows, macOS and
/// Linux accept and that cannot point outside its folder. Empty if the title has
/// nothing usable in it.
fn sanitize_filename(name: &str) -> String {
    let replaced: String = name
        .chars()
        .map(|c| match c {
            '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' => '_',
            c if c.is_control() => '_',
            c => c,
        })
        .collect();

    // A leading dot hides the note and Windows drops trailing dots and spaces.
    let edge = |c: char| c == '.' || c.is_whitespace();
    let mut stem = replaced.trim_matches(edge);
    if stem.len() > MAX_STEM_BYTES {
        let mut end = MAX_STEM_BYTES;
        while !stem.is_char_boundary(end) {
            end -= 1;
        }
        stem = stem[..end].trim_end_matches(edge);
    }

    if is_device_name(stem) {
        format!("_{stem}")
    } else {
        stem.to_string()
    }
}

/// Windows keeps these names for devices, whatever follows the first dot.
fn is_device_name(stem: &str) -> bool {
    let first = stem.split('.').next().unwrap_or_default();
    let device = first.trim_end().to_ascii_uppercase();
    match device.as_str() {
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$" => true,
        _ => ["COM", "LPT"].iter().any(|port| {
            matches!(
                device.strip_prefix(port),
                Some("0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³")
            )
        }),
    }
}

/// Whether the note's front matter says it was written from this transcript.
/// Notes written before the property existed never match.
fn is_note_of(note: &str, transcript_id: &str) -> bool {
    let mut lines = note.strip_prefix('\u{feff}').unwrap_or(note).lines();
    if lines.next().map(str::trim_end) != Some("---") {
        return false;
    }
    let mut marker = None;
    for line in lines {
        if line.trim_end() == "---" {
            return marker == Some(transcript_id);
        }
        let value = line
            .strip_prefix(MARKER_KEY)
            .and_then(|rest| rest.strip_prefix(':'));
        if let Some(value) = value {
            // Obsidian may rewrite the property without its quotes.
            marker.get_or_insert(value.trim().trim_matches(['"', '\'']));
        }
    }
    false
}

/// Write the note as `stem.md`, or with a number if that name holds anything
/// other than an earlier export of this transcript.
fn write_note(vault: &Path, stem: &str, transcript_id: &str, content: &str) -> io::Result<PathBuf> {
    for number in 1..=MAX_SAME_TITLE {
        let path = vault.join(match number {
            1 => format!("{stem}.md"),
            _ => format!("{stem} ({number}).md"),
        });
        if !path.try_exists()? {
            match create_note(&path, content) {
                Ok(()) => return Ok(path),
                // It appeared just now: leave it and try the next name.
                Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
                Err(e) => return Err(e),
            }
        }
        // Whatever cannot be read as our note is someone else's.
        if std::fs::read_to_string(&path).is_ok_and(|note| is_note_of(&note, transcript_id)) {
            replace_note(vault, &path, content)?;
            return Ok(path);
        }
    }
    Err(io::Error::other("too many notes with this title"))
}

/// Create a note. This cannot replace an existing file.
fn create_note(path: &Path, content: &str) -> io::Result<()> {
    let mut file = OpenOptions::new().write(true).create_new(true).open(path)?;
    let written = file
        .write_all(content.as_bytes())
        .and_then(|()| file.sync_all());
    if written.is_err() {
        drop(file);
        // A half written note is worse than none.
        let _ = std::fs::remove_file(path);
    }
    written
}

/// Replace one of our notes. A crash or a full disk leaves the old one in place.
fn replace_note(vault: &Path, path: &Path, content: &str) -> io::Result<()> {
    // Obsidian ignores dot files. `make_in` keeps the usual file permissions.
    let mut temporary = tempfile::Builder::new()
        .prefix(".whisperdesk-")
        .suffix(".tmp")
        .make_in(vault, |candidate| {
            OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(candidate)
        })?;
    temporary.as_file_mut().write_all(content.as_bytes())?;
    temporary.as_file().sync_all()?;
    // Closes the handle. Dropping the path removes the file if it still exists.
    let temporary = temporary.into_temp_path();
    std::fs::rename(&temporary, path)
}

/// Build YAML frontmatter for the Obsidian markdown file.
fn build_frontmatter(
    transcript_id: &str,
    duration_ms: i64,
    language: &str,
    speakers: &[String],
    created_at: i64,
) -> String {
    let date = chrono::DateTime::from_timestamp(created_at, 0)
        .map(|dt| dt.format("%Y-%m-%d").to_string())
        .unwrap_or_else(|| "unknown".to_string());

    let duration = format_duration(duration_ms);

    let speakers_yaml: Vec<String> = speakers.iter().map(|s| format!("\"{}\"", s)).collect();
    let speakers_str = format!("[{}]", speakers_yaml.join(", "));

    format!(
        "---\n{MARKER_KEY}: \"{transcript_id}\"\ndate: {}\nduration: {}\nlanguage: {}\n\
         speakers: {}\nsource: WhisperDesk\n---\n",
        date, duration, language, speakers_str
    )
}

/// Build markdown body from transcript segments with speaker headers.
fn build_body(segments: &[SegmentRow]) -> String {
    let mut body = String::new();
    let mut current_speaker: Option<&str> = None;

    for seg in segments {
        let speaker = seg.speaker_id.as_deref();

        // Add speaker header when speaker changes
        if speaker != current_speaker {
            if let Some(s) = speaker {
                body.push_str(&format!("\n## {}\n\n", s));
            }
            current_speaker = speaker;
        }

        let timestamp = format_timestamp(seg.start_ms);
        body.push_str(&format!("{} {}\n\n", timestamp, seg.text.trim()));
    }

    body
}

/// Write a transcript to an Obsidian vault as a markdown file.
///
/// Only a note written earlier from the same transcript is replaced; any other
/// file with that name is kept and the new note gets a number.
///
/// Returns the absolute path of the written file.
pub fn write_to_obsidian(
    config: &ObsidianConfig,
    transcript_id: &str,
    title: &str,
    segments: &[SegmentRow],
    duration_ms: i64,
    language: &str,
    created_at: i64,
) -> Result<String, AppError> {
    let vault_path = Path::new(&config.vault_path);

    if !vault_path.is_dir() {
        return Err(AppError::IntegrationError {
            code: IntegrationErrorCode::ConfigurationMissing,
            message: format!("Obsidian vault path does not exist: {}", config.vault_path),
        });
    }

    let stem = sanitize_filename(title);
    if stem.is_empty() {
        return Err(AppError::IntegrationError {
            code: IntegrationErrorCode::ConfigurationMissing,
            message: "The title has nothing that can be used as a file name".into(),
        });
    }

    // Collect unique speakers from segments
    let speakers: Vec<String> = segments
        .iter()
        .filter_map(|s| s.speaker_id.clone())
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect();

    let frontmatter =
        build_frontmatter(transcript_id, duration_ms, language, &speakers, created_at);
    let body = build_body(segments);

    let content = format!("{}\n# {}\n\n{}", frontmatter, title, body);

    let file_path = write_note(vault_path, &stem, transcript_id, &content).map_err(|e| {
        AppError::IntegrationError {
            code: IntegrationErrorCode::ApiError,
            message: format!("Failed to write Obsidian file: {}", e),
        }
    })?;

    Ok(file_path.to_string_lossy().to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_sanitize_filename() {
        assert_eq!(sanitize_filename("hello/world"), "hello_world");
        assert_eq!(sanitize_filename("a:b*c?d"), "a_b_c_d");
        assert_eq!(sanitize_filename("normal"), "normal");
    }

    #[test]
    fn test_format_duration() {
        assert_eq!(format_duration(754_000), "00:12:34");
    }

    #[test]
    fn test_build_frontmatter() {
        let fm = build_frontmatter(
            "t1",
            754_000,
            "en",
            &["Speaker 1".to_string(), "Speaker 2".to_string()],
            1705276800, // 2024-01-15 approx
        );
        assert!(fm.starts_with("---\nwhisperdesk_id: \"t1\"\n"));
        assert!(is_note_of(&fm, "t1"));
        assert!(fm.contains("duration: 00:12:34"));
        assert!(fm.contains("language: en"));
        assert!(fm.contains("source: WhisperDesk"));
        assert!(fm.contains("Speaker 1"));
    }

    #[test]
    fn test_build_body_with_speakers() {
        let segments = vec![
            SegmentRow {
                id: "s1".into(),
                transcript_id: "t1".into(),
                index_num: 0,
                start_ms: 0,
                end_ms: 5000,
                text: "Hello there".into(),
                speaker_id: Some("Alice".into()),
                confidence: None,
                is_deleted: false,
            },
            SegmentRow {
                id: "s2".into(),
                transcript_id: "t1".into(),
                index_num: 1,
                start_ms: 5000,
                end_ms: 10000,
                text: "Hi Alice".into(),
                speaker_id: Some("Bob".into()),
                confidence: None,
                is_deleted: false,
            },
        ];
        let body = build_body(&segments);
        assert!(body.contains("## Alice"));
        assert!(body.contains("## Bob"));
        assert!(body.contains("[00:00:00] Hello there"));
        assert!(body.contains("[00:00:05] Hi Alice"));
    }

    #[test]
    fn test_write_to_obsidian_invalid_vault() {
        let config = ObsidianConfig {
            vault_path: "/nonexistent/vault/path".into(),
        };
        let result = write_to_obsidian(&config, "t1", "test", &[], 0, "en", 0);
        assert!(result.is_err());
    }

    #[test]
    fn test_write_to_obsidian_empty_title() {
        let config = ObsidianConfig {
            vault_path: ".".into(),
        };
        let result = write_to_obsidian(&config, "t1", "", &[], 0, "en", 0);
        assert!(result.is_err());
    }

    fn vault() -> (tempfile::TempDir, ObsidianConfig) {
        let dir = tempfile::tempdir().unwrap();
        let config = ObsidianConfig {
            vault_path: dir.path().to_string_lossy().into_owned(),
        };
        (dir, config)
    }

    fn line(text: &str) -> Vec<SegmentRow> {
        vec![SegmentRow {
            id: "s1".into(),
            transcript_id: "t1".into(),
            index_num: 0,
            start_ms: 0,
            end_ms: 1000,
            text: text.into(),
            speaker_id: None,
            confidence: None,
            is_deleted: false,
        }]
    }

    fn export(config: &ObsidianConfig, id: &str, title: &str, text: &str) -> PathBuf {
        let path = write_to_obsidian(config, id, title, &line(text), 1000, "en", 0)
            .unwrap_or_else(|error| panic!("{title:?} was not exported: {error}"));
        PathBuf::from(path)
    }

    fn read(path: &Path) -> String {
        std::fs::read_to_string(path).unwrap()
    }

    /// The names of everything in the vault.
    fn files(dir: &tempfile::TempDir) -> Vec<String> {
        let mut names: Vec<String> = std::fs::read_dir(dir.path())
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        names
    }

    #[test]
    fn different_note_is_kept_and_a_suffix_is_used() {
        let (dir, config) = vault();
        let hand_written = dir.path().join("Meeting.md");
        std::fs::write(&hand_written, "my notes").unwrap();

        let first = export(&config, "t1", "Meeting", "from the first");
        let second = export(&config, "t2", "Meeting", "from the second");

        assert_eq!(read(&hand_written), "my notes");
        assert_eq!(first, dir.path().join("Meeting (2).md"));
        assert_eq!(second, dir.path().join("Meeting (3).md"));
        assert!(read(&first).contains("from the first"));
        assert!(read(&second).contains("from the second"));
    }

    #[test]
    fn titles_that_become_the_same_file_name_do_not_share_a_note() {
        let (dir, config) = vault();

        let colon = export(&config, "t1", "a:b", "colon");
        let question = export(&config, "t2", "a?b", "question");

        assert_eq!(colon, dir.path().join("a_b.md"));
        assert_eq!(question, dir.path().join("a_b (2).md"));
        assert!(read(&colon).contains("colon"));
    }

    #[test]
    fn re_export_replaces_the_transcripts_own_note() {
        let (dir, config) = vault();
        export(&config, "t1", "Meeting", "one");
        let other = export(&config, "t2", "Meeting", "two");

        let again = export(&config, "t1", "Meeting", "one, corrected");
        let other_again = export(&config, "t2", "Meeting", "two, corrected");

        assert_eq!(again, dir.path().join("Meeting.md"));
        assert_eq!(other_again, other);
        assert!(read(&again).contains("one, corrected"));
        assert!(read(&other_again).contains("two, corrected"));
        // Nothing else was left behind, temporary files included.
        assert_eq!(files(&dir), ["Meeting (2).md", "Meeting.md"]);
    }

    #[test]
    fn note_is_still_recognised_after_the_editor_rewrote_its_properties() {
        let (dir, config) = vault();
        let note = dir.path().join("Meeting.md");
        // A byte order mark, Windows line ends, no quotes and an added property.
        std::fs::write(
            &note,
            "\u{feff}---\r\ntags:\r\n  - work\r\nwhisperdesk_id: t1\r\n---\r\nedited\r\n",
        )
        .unwrap();

        assert_eq!(export(&config, "t1", "Meeting", "new text"), note);
        assert!(read(&note).contains("new text"));
    }

    #[test]
    fn unmarked_file_is_kept() {
        // What earlier versions wrote, a note that only talks about the marker
        // and a note whose properties never end.
        for existing in [
            "---\ndate: 1970-01-01\nsource: WhisperDesk\n---\n\n# Meeting\n\nold export\n",
            "---\nsource: me\n---\nwhisperdesk_id: t1\n",
            "whisperdesk_id: t1\n",
            "---\nwhisperdesk_id: \"t1\"\nnever closed\n",
            "---\nwhisperdesk_id: \"t10\"\n---\n",
            "",
        ] {
            let (dir, config) = vault();
            let note = dir.path().join("Meeting.md");
            std::fs::write(&note, existing).unwrap();

            let written = export(&config, "t1", "Meeting", "new text");

            assert_eq!(read(&note), existing);
            assert_eq!(written, dir.path().join("Meeting (2).md"));
        }
    }

    #[test]
    fn folder_with_the_notes_name_is_left_alone() {
        let (dir, config) = vault();
        std::fs::create_dir(dir.path().join("Meeting.md")).unwrap();

        let written = export(&config, "t1", "Meeting", "text");

        assert_eq!(written, dir.path().join("Meeting (2).md"));
    }

    #[test]
    fn hostile_titles_stay_inside_the_vault() {
        let long_latin = "a".repeat(500);
        let long_accented = "é".repeat(300);
        let long_bangla = "বাংলা".repeat(100);
        let long_emoji = "🎉".repeat(100);
        for title in [
            "../../etc/passwd",
            r"..\..\Windows\System32",
            "/absolute/path",
            r"C:\evil",
            "<>:\"|?*",
            "line\nbreak\ttab\u{0}nul\u{1f}",
            "Q3 review.",
            "Wait... what?",
            ".hidden",
            "trailing   ",
            "dots. . .",
            "CON",
            "con.notes",
            "nul",
            "Aux ",
            "PRN .txt",
            "COM1",
            "com\u{b9}",
            "LPT9",
            "CONIN$",
            long_latin.as_str(),
            long_accented.as_str(),
            long_bangla.as_str(),
            long_emoji.as_str(),
        ] {
            let (dir, config) = vault();

            let path = export(&config, "t1", title, "text");

            assert_eq!(path.parent(), Some(dir.path()), "{title:?}");
            assert!(path.is_file(), "{title:?}");
            assert_eq!(files(&dir).len(), 1, "{title:?}");
            let name = path.file_name().unwrap().to_str().unwrap();
            assert!(name.len() <= 255, "{title:?}");
            assert!(
                !name.contains(|c: char| c.is_control() || r#"<>:"/\|?*"#.contains(c)),
                "{title:?} became {name:?}"
            );
            let stem = name.strip_suffix(".md").unwrap();
            assert!(
                !stem.starts_with(['.', ' ']) && !stem.ends_with(['.', ' ']),
                "{title:?} became {name:?}"
            );
            let device = stem.split('.').next().unwrap().trim_end().to_uppercase();
            assert!(
                ![
                    "CON",
                    "PRN",
                    "AUX",
                    "NUL",
                    "COM1",
                    "COM\u{b9}",
                    "LPT9",
                    "CONIN$"
                ]
                .contains(&device.as_str()),
                "{title:?} became {name:?}"
            );

            // The note is found again, so a second export does not add a copy.
            assert_eq!(export(&config, "t1", title, "again"), path, "{title:?}");
            assert_eq!(files(&dir).len(), 1, "{title:?}");
        }
    }

    #[test]
    fn title_with_nothing_to_name_a_file_with_is_refused() {
        for title in ["", "   ", ".", "..", " . . "] {
            let (dir, config) = vault();

            let result = write_to_obsidian(&config, "t1", title, &line("text"), 0, "en", 0);

            assert!(result.is_err(), "{title:?}");
            assert!(files(&dir).is_empty(), "{title:?}");
        }
    }
}
