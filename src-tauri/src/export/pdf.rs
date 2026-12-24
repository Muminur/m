use crate::database::segments::SegmentRow;
use crate::error::{AppError, ExportErrorCode};
use printpdf::*;
use std::io::BufWriter;

/// A4 dimensions in mm
const A4_WIDTH_MM: f32 = 210.0;
const A4_HEIGHT_MM: f32 = 297.0;

/// Margins in mm
const MARGIN_LEFT: f32 = 25.0;
const MARGIN_RIGHT: f32 = 25.0;
const MARGIN_TOP: f32 = 25.0;
const MARGIN_BOTTOM: f32 = 25.0;

/// Font sizes in pt
const HEADER_FONT_SIZE: f32 = 14.0;
const BODY_FONT_SIZE: f32 = 11.0;
const META_FONT_SIZE: f32 = 9.0;

/// Line height multiplier
const LINE_HEIGHT_FACTOR: f32 = 1.4;

/// Export transcript segments as a PDF document.
///
/// The built-in fonts cover Western European text only. Anything else is
/// refused, because the writer would leave it out without saying so.
///
/// Returns the raw PDF bytes suitable for writing to a file or base64-encoding for IPC.
pub fn export_pdf(
    title: &str,
    segments: &[SegmentRow],
    duration_ms: i64,
    language: &str,
) -> Result<Vec<u8>, AppError> {
    let title = on_page(title);
    ensure_showable(&title, "the title")?;
    let doc = PdfDocument::empty(title.as_str());

    let font = doc
        .add_builtin_font(BuiltinFont::Helvetica)
        .map_err(|e| AppError::ExportError {
            code: ExportErrorCode::FormatError,
            message: format!("Failed to add font: {}", e),
        })?;
    let font_bold = doc
        .add_builtin_font(BuiltinFont::HelveticaBold)
        .map_err(|e| AppError::ExportError {
            code: ExportErrorCode::FormatError,
            message: format!("Failed to add bold font: {}", e),
        })?;

    let usable_width = A4_WIDTH_MM - MARGIN_LEFT - MARGIN_RIGHT;
    // Approximate chars per line for Helvetica at body size (rough: 0.5 * font_size pt = width per char in mm at ~2.83 mm/pt)
    let approx_char_width_mm = BODY_FONT_SIZE * 0.22;
    let max_chars_per_line = (usable_width / approx_char_width_mm) as usize;

    let mut pages: Vec<Vec<PdfLine>> = Vec::new();
    let mut current_page_lines: Vec<PdfLine> = Vec::new();
    let page_body_height = A4_HEIGHT_MM - MARGIN_TOP - MARGIN_BOTTOM;

    // Header lines
    current_page_lines.push(PdfLine {
        text: title.clone(),
        font_size: HEADER_FONT_SIZE,
        bold: true,
    });
    current_page_lines.push(PdfLine {
        text: String::new(),
        font_size: BODY_FONT_SIZE,
        bold: false,
    });

    // Metadata line
    let duration_str = format_duration(duration_ms);
    let meta = format!("Language: {}  |  Duration: {}", language, duration_str);
    current_page_lines.push(PdfLine {
        text: meta,
        font_size: META_FONT_SIZE,
        bold: false,
    });
    current_page_lines.push(PdfLine {
        text: String::new(),
        font_size: BODY_FONT_SIZE,
        bold: false,
    });

    let mut current_height = estimate_lines_height(&current_page_lines);

    for seg in segments {
        let speaker = on_page(seg.speaker_id.as_deref().unwrap_or("Speaker"));
        let text = on_page(seg.text.trim());
        let timestamp = format_timestamp(seg.start_ms);
        ensure_showable(&speaker, &format!("a speaker name at {timestamp}"))?;
        ensure_showable(&text, &format!("the text at {timestamp}"))?;
        let prefix = format!("[{}] {}: ", timestamp, speaker);
        let full_text = format!("{}{}", prefix, text);

        let wrapped = word_wrap(&full_text, max_chars_per_line);
        let line_height = BODY_FONT_SIZE * LINE_HEIGHT_FACTOR * 0.3528; // pt to mm

        for wrapped_line in &wrapped {
            let needed = line_height;
            if current_height + needed > page_body_height {
                pages.push(std::mem::take(&mut current_page_lines));
                current_height = 0.0;
            }
            current_page_lines.push(PdfLine {
                text: wrapped_line.clone(),
                font_size: BODY_FONT_SIZE,
                bold: false,
            });
            current_height += needed;
        }

        // Add blank line between segments
        let blank_height = BODY_FONT_SIZE * LINE_HEIGHT_FACTOR * 0.3528;
        if current_height + blank_height <= page_body_height {
            current_page_lines.push(PdfLine {
                text: String::new(),
                font_size: BODY_FONT_SIZE,
                bold: false,
            });
            current_height += blank_height;
        }
    }

    if !current_page_lines.is_empty() {
        pages.push(current_page_lines);
    }

    // If no content at all, add at least one page
    if pages.is_empty() {
        pages.push(vec![PdfLine {
            text: title.to_string(),
            font_size: HEADER_FONT_SIZE,
            bold: true,
        }]);
    }

    // Render pages
    for (page_idx, page_lines) in pages.iter().enumerate() {
        let (page, layer_idx) = doc.add_page(
            Mm(A4_WIDTH_MM),
            Mm(A4_HEIGHT_MM),
            format!("Page {}", page_idx + 1),
        );

        let layer = doc.get_page(page).get_layer(layer_idx);
        let mut y_pos = A4_HEIGHT_MM - MARGIN_TOP;

        for line in page_lines {
            if line.text.is_empty() {
                y_pos -= line.font_size * LINE_HEIGHT_FACTOR * 0.3528;
                continue;
            }

            let current_font = if line.bold { &font_bold } else { &font };

            layer.use_text(
                &line.text,
                line.font_size,
                Mm(MARGIN_LEFT),
                Mm(y_pos),
                current_font,
            );
            y_pos -= line.font_size * LINE_HEIGHT_FACTOR * 0.3528;
        }
    }

    let mut buf = BufWriter::new(Vec::new());
    doc.save(&mut buf).map_err(|e| AppError::ExportError {
        code: ExportErrorCode::FormatError,
        message: format!("Failed to save PDF: {}", e),
    })?;

    buf.into_inner().map_err(|e| AppError::ExportError {
        code: ExportErrorCode::IoError,
        message: format!("Failed to flush PDF buffer: {}", e),
    })
}

/// The text as it goes on the page. Tabs, line breaks and other kinds of space
/// become a plain space, and soft hyphens and invisible formatting characters
/// are removed: the encoder has no code for them, and dropping a space would
/// join two words. The music notes that Whisper writes become `*`.
fn on_page(text: &str) -> String {
    text.chars()
        .filter(|&c| c != '\u{AD}' && !is_invisible_formatting(c))
        .map(|c| match c {
            '\u{2669}' | '\u{266A}' | '\u{266B}' | '\u{266C}' => '*',
            c if c.is_whitespace() => ' ',
            c => c,
        })
        .collect()
}

/// Characters with no shape of their own, which only steer how their neighbours
/// are joined, broken or ordered.
fn is_invisible_formatting(c: char) -> bool {
    matches!(
        c,
        // Zero width space, non-joiner, joiner and the two direction marks.
        '\u{200B}'..='\u{200F}'
            // Word joiner and byte order mark.
            | '\u{2060}'
            | '\u{FEFF}'
            // Variation selectors.
            | '\u{FE00}'..='\u{FE0F}'
            | '\u{E0100}'..='\u{E01EF}'
    )
}

/// Refuse text that the built-in fonts cannot show. printpdf encodes their
/// text with lopdf's WinAnsiEncoding (Windows-1252), which silently skips every
/// character it has no code for.
fn ensure_showable(text: &str, place: &str) -> Result<(), AppError> {
    let skipped = text.chars().find(|c| {
        let code =
            lopdf::Document::encode_text(Some("WinAnsiEncoding"), c.encode_utf8(&mut [0; 4]));
        code.is_empty()
    });
    match skipped {
        None => Ok(()),
        Some(c) => Err(AppError::ExportError {
            code: ExportErrorCode::FormatError,
            message: format!(
                "PDF export can only show Western European (Latin) text. It cannot show \
                 “{c}” (U+{:04X}) in {place}, so no file was written. Export as TXT, DOCX, \
                 HTML, Markdown, SRT, VTT, CSV or JSON instead.",
                u32::from(c)
            ),
        }),
    }
}

struct PdfLine {
    text: String,
    font_size: f32,
    bold: bool,
}

fn estimate_lines_height(lines: &[PdfLine]) -> f32 {
    lines
        .iter()
        .map(|l| l.font_size * LINE_HEIGHT_FACTOR * 0.3528)
        .sum()
}

fn format_timestamp(ms: i64) -> String {
    let hours = ms / 3_600_000;
    let mins = (ms % 3_600_000) / 60_000;
    let secs = (ms % 60_000) / 1000;
    format!("{:02}:{:02}:{:02}", hours, mins, secs)
}

fn format_duration(ms: i64) -> String {
    let hours = ms / 3_600_000;
    let mins = (ms % 3_600_000) / 60_000;
    let secs = (ms % 60_000) / 1000;
    if hours > 0 {
        format!("{}h {}m {}s", hours, mins, secs)
    } else {
        format!("{}m {}s", mins, secs)
    }
}

fn word_wrap(text: &str, max_chars: usize) -> Vec<String> {
    if max_chars == 0 {
        return vec![text.to_string()];
    }
    let mut lines = Vec::new();
    let mut current_line = String::new();

    for word in text.split_whitespace() {
        if current_line.is_empty() {
            current_line = word.to_string();
        } else if current_line.len() + 1 + word.len() <= max_chars {
            current_line.push(' ');
            current_line.push_str(word);
        } else {
            lines.push(std::mem::take(&mut current_line));
            current_line = word.to_string();
        }
    }
    if !current_line.is_empty() {
        lines.push(current_line);
    }
    if lines.is_empty() {
        lines.push(String::new());
    }
    lines
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_segments() -> Vec<SegmentRow> {
        vec![
            SegmentRow {
                id: "s1".into(),
                transcript_id: "t1".into(),
                index_num: 0,
                start_ms: 0,
                end_ms: 5000,
                text: "Hello world, this is a test transcript.".into(),
                speaker_id: Some("Alice".into()),
                confidence: Some(0.95),
                is_deleted: false,
            },
            SegmentRow {
                id: "s2".into(),
                transcript_id: "t1".into(),
                index_num: 1,
                start_ms: 5000,
                end_ms: 12000,
                text: "And this is the second segment of the transcript.".into(),
                speaker_id: Some("Bob".into()),
                confidence: Some(0.88),
                is_deleted: false,
            },
        ]
    }

    #[test]
    fn test_export_pdf_produces_bytes() {
        let result = export_pdf("Test Transcript", &sample_segments(), 60000, "en");
        assert!(result.is_ok());
        let bytes = result.unwrap();
        assert!(!bytes.is_empty());
        // PDF magic bytes: %PDF
        assert_eq!(&bytes[0..5], b"%PDF-");
    }

    #[test]
    fn test_export_pdf_empty_segments() {
        let result = export_pdf("Empty", &[], 0, "en");
        assert!(result.is_ok());
        let bytes = result.unwrap();
        assert!(&bytes.starts_with(b"%PDF-"));
    }

    #[test]
    fn test_format_timestamp() {
        assert_eq!(format_timestamp(0), "00:00:00");
        assert_eq!(format_timestamp(61500), "00:01:01");
        assert_eq!(format_timestamp(3723000), "01:02:03");
    }

    #[test]
    fn test_format_duration() {
        assert_eq!(format_duration(60000), "1m 0s");
        assert_eq!(format_duration(3661000), "1h 1m 1s");
    }

    #[test]
    fn test_word_wrap() {
        let lines = word_wrap("hello world foo bar baz", 12);
        assert!(lines.len() >= 2);
        for line in &lines {
            assert!(line.len() <= 15); // allow some tolerance for single long words
        }
    }

    #[test]
    fn test_word_wrap_single_long_word() {
        let lines = word_wrap("superlongword", 5);
        assert_eq!(lines.len(), 1);
        assert_eq!(lines[0], "superlongword");
    }

    fn one_segment(speaker: Option<&str>, text: &str) -> Vec<SegmentRow> {
        let mut segment = sample_segments().remove(0);
        segment.speaker_id = speaker.map(str::to_string);
        segment.text = text.to_string();
        vec![segment]
    }

    /// The byte strings the pages show. A reader decodes them with the font's
    /// encoding, so these are what ends up on screen and paper.
    fn shown_strings(pdf: &[u8]) -> Vec<Vec<u8>> {
        let document = printpdf::lopdf::Document::load_mem(pdf).expect("a readable PDF");

        let fonts: Vec<_> = document
            .objects
            .values()
            .filter_map(|object| object.as_dict().ok())
            .filter(|dictionary| dictionary.type_is(b"Font"))
            .collect();
        assert!(!fonts.is_empty());
        for font in fonts {
            let encoding = font.get(b"Encoding").and_then(|name| name.as_name_str());
            assert_eq!(encoding.ok(), Some("WinAnsiEncoding"));
        }

        let mut shown = Vec::new();
        for page in document.get_pages().into_values() {
            let content = document.get_and_decode_page_content(page).unwrap();
            for operation in content.operations {
                if operation.operator == "Tj" {
                    let text = operation.operands[0].as_str().expect("a string operand");
                    shown.push(text.to_vec());
                }
            }
        }
        shown
    }

    /// Whether one of the shown strings contains `bytes`.
    fn shows(pdf: &[u8], bytes: &[u8]) -> bool {
        shown_strings(pdf)
            .iter()
            .any(|shown| shown.windows(bytes.len()).any(|part| part == bytes))
    }

    #[test]
    fn pdf_rejects_unencodable_text() {
        for (script, sample) in [
            ("Bangla", "আমি বাংলায় গান গাই"),
            ("Arabic", "مرحبا بالعالم"),
            ("CJK", "你好，世界"),
            ("Cyrillic", "Привет"),
            ("emoji", "great 🎉"),
            ("a C1 control", "don\u{92}t"),
        ] {
            let plain = one_segment(None, "hello");
            for (place, result) in [
                (
                    "text",
                    export_pdf("Title", &one_segment(None, sample), 1000, "en"),
                ),
                ("title", export_pdf(sample, &plain, 1000, "en")),
                (
                    "speaker name",
                    export_pdf("Title", &one_segment(Some(sample), "hello"), 1000, "en"),
                ),
            ] {
                match result {
                    Err(AppError::ExportError { message, .. }) => {
                        for format in ["TXT", "DOCX", "SRT", "HTML", "Markdown"] {
                            assert!(message.contains(format), "{message}");
                        }
                    }
                    other => panic!(
                        "{script} in the {place} was not refused: {:?}",
                        other.map(|pdf| pdf.len())
                    ),
                }
            }
        }
    }

    #[test]
    fn pdf_accepts_latin_text() {
        let text = "äöüß é € ’ “ ” —";
        let pdf = export_pdf(
            "Grüße – „Test“",
            &one_segment(Some("Zoë"), text),
            1000,
            "de",
        )
        .expect("Latin text must be exported");

        // Windows-1252, not UTF-8: one byte for each character.
        assert!(shows(
            &pdf,
            b"\xE4\xF6\xFC\xDF \xE9 \x80 \x92 \x93 \x94 \x97"
        ));
        assert!(shows(&pdf, b"Gr\xFC\xDFe \x96 \x84Test\x93"));
        assert!(shows(&pdf, b"Zo\xEB: "));
    }

    #[test]
    fn pdf_shows_every_windows_1252_character() {
        // Positions 0x80 to 0x9F; a NUL marks the five that are not used.
        let punctuation = "€\0‚ƒ„…†‡ˆ‰Š‹Œ\0Ž\0\0‘’“”•–—˜™š›œ\0žŸ";
        let ascii = (0x21u8..=0x7E).map(|byte| (char::from(byte), byte));
        let punctuation = punctuation
            .chars()
            .zip(0x80u8..=0x9F)
            .filter(|&(c, _)| c != '\0');
        // Latin-1 without the soft hyphen, which is never shown.
        let latin = (0xA1u8..=0xFF)
            .filter(|&byte| byte != 0xAD)
            .map(|byte| (char::from(byte), byte));
        let all: Vec<(char, u8)> = ascii.chain(punctuation).chain(latin).collect();

        let title: String = all.iter().map(|&(c, _)| c).collect();
        let pdf = export_pdf(&title, &[], 0, "en").expect("all of it is encodable");

        // Codes that Windows-1252 leaves unused show a bullet in a PDF, and the
        // encoder picks the first of them for the bullet.
        let expected: Vec<u8> = all
            .iter()
            .map(|&(c, byte)| if c == '•' { 0x7F } else { byte })
            .collect();
        assert_eq!(shown_strings(&pdf)[0], expected);
    }

    #[test]
    fn pdf_drops_invisible_characters() {
        // Zero width space, non-joiner and joiner, word joiner, byte order
        // mark, direction marks and variation selectors.
        let noisy = "\u{FEFF}Ze\u{200B}ro\u{200C}wi\u{200D}dth\u{2060} \
                     ma\u{200E}rk\u{200F}s\u{FE00}\u{FE0F}\u{E0100}\u{E01EF}";

        let pdf = export_pdf(noisy, &one_segment(Some(noisy), noisy), 1000, "en")
            .expect("invisible characters must not block the export");

        assert_eq!(shown_strings(&pdf)[0], b"Zerowidth marks");
        assert!(shows(&pdf, b"Zerowidth marks: Zerowidth marks"));
        // What remains visible is still checked.
        assert!(export_pdf("\u{2764}\u{FE0F}", &[], 0, "en").is_err());
    }

    #[test]
    fn pdf_replaces_music_notes() {
        let segments = one_segment(Some("\u{266C}"), "\u{2669} la la \u{266A}\u{266B}");

        let pdf = export_pdf("\u{266A} Song \u{266B}", &segments, 1000, "en")
            .expect("music notes must not block the export");

        assert_eq!(shown_strings(&pdf)[0], b"* Song *");
        assert!(shows(&pdf, b"*: * la la **"));
        // A sharp sign is not one of the notes Whisper writes for music.
        assert!(export_pdf("C\u{266F}", &[], 0, "en").is_err());
    }

    #[test]
    fn pdf_keeps_spaces_that_the_font_has_no_code_for() {
        // A non-breaking space, a tab and a line break, and a soft hyphen.
        let pdf = export_pdf("10\u{a0}km\tin\nZu\u{ad}rich", &[], 0, "en").unwrap();

        assert_eq!(shown_strings(&pdf)[0], b"10 km in Zurich");
    }
}
