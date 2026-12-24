//! FLORES-200 language codes for NLLB + sentence splitting helpers.

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranslationLanguage {
    pub code: String,  // FLORES-200 code, e.g. "ben_Beng"
    pub label: String, // human-readable, e.g. "Bangla"
}

pub fn supported_languages() -> Vec<TranslationLanguage> {
    [
        ("eng_Latn", "English"),
        ("ben_Beng", "Bangla"),
        ("zho_Hans", "Chinese (Simplified)"),
        ("hin_Deva", "Hindi"),
        ("spa_Latn", "Spanish"),
        ("arb_Arab", "Arabic"),
        ("por_Latn", "Portuguese"),
        ("rus_Cyrl", "Russian"),
        ("fra_Latn", "French"),
        ("urd_Arab", "Urdu"),
        ("jpn_Jpan", "Japanese"),
        ("deu_Latn", "German"),
        ("nld_Latn", "Dutch"),
        ("ita_Latn", "Italian"),
        ("kor_Hang", "Korean"),
    ]
    .iter()
    .map(|(c, l)| TranslationLanguage {
        code: c.to_string(),
        label: l.to_string(),
    })
    .collect()
}

pub fn is_supported(flores_code: &str) -> bool {
    supported_languages().iter().any(|l| l.code == flores_code)
}

/// Map a Whisper ISO 639-1 language code (e.g. "en", "bn", "ar") to a
/// FLORES-200 code understood by NLLB. If the input is already a FLORES-200
/// code (contains an underscore, e.g. "ben_Beng"), it is returned as-is when
/// supported. Returns `None` for unknown codes.
pub fn to_flores(code: &str) -> Option<&'static str> {
    match code {
        "en" | "eng_Latn" => Some("eng_Latn"),
        "bn" | "ben_Beng" => Some("ben_Beng"),
        "ar" | "arb_Arab" => Some("arb_Arab"),
        "hi" | "hin_Deva" => Some("hin_Deva"),
        "ur" | "urd_Arab" => Some("urd_Arab"),
        "es" | "spa_Latn" => Some("spa_Latn"),
        "fr" | "fra_Latn" => Some("fra_Latn"),
        "de" | "deu_Latn" => Some("deu_Latn"),
        "nl" | "nld_Latn" => Some("nld_Latn"),
        "pt" | "por_Latn" => Some("por_Latn"),
        "it" | "ita_Latn" => Some("ita_Latn"),
        "ru" | "rus_Cyrl" => Some("rus_Cyrl"),
        "ja" | "jpn_Jpan" => Some("jpn_Jpan"),
        "zh" | "zho_Hans" => Some("zho_Hans"),
        "ko" | "kor_Hang" => Some("kor_Hang"),
        _ => None,
    }
}

/// What goes between two translated sentences of a text in `target` (a
/// FLORES-200 code). Chinese and Japanese write no space there; Korean and the
/// other supported languages do.
pub fn sentence_separator(target: &str) -> &'static str {
    match target {
        "zho_Hans" | "jpn_Jpan" => "",
        _ => " ",
    }
}

/// Sentence ends in scripts that do not need a space between sentences
/// (Bangla/Hindi danda, CJK, Arabic, Urdu).
const SPACELESS_TERMINATORS: [char; 6] = ['।', '。', '？', '！', '؟', '۔'];

/// Closing quotes and brackets stay with the sentence they close.
const CLOSERS: [char; 13] = [
    '"', '\'', ')', ']', '}', '”', '’', '»', '」', '』', '）', '】', '》',
];

/// Titles that lead into a name. Case matters: "Ms." is not the "ms." of "5 ms.".
const TITLES: [&str; 18] = [
    "Dr", "Mr", "Mrs", "Ms", "Mx", "Prof", "Rev", "Sr", "Jr", "St", "Mt", "Gov", "Sen", "Gen",
    "Col", "Capt", "Lt", "Sgt",
];

/// Abbreviations that lead into the rest of their sentence, in any case.
const CONNECTORS: [&str; 5] = ["e.g", "i.e", "vs", "cf", "approx"];

/// Whether a '.' placed after `before` belongs to an abbreviation or initial
/// rather than ending a sentence.
fn ends_with_abbreviation(before: &str) -> bool {
    let word = before
        .rsplit(char::is_whitespace)
        .next()
        .unwrap_or_default()
        .trim_start_matches(|c: char| !c.is_alphanumeric());
    // "J. Smith", "the U.S. market": the last part is one capital letter.
    let mut last_part = word.rsplit('.').next().unwrap_or_default().chars();
    let is_initial = matches!(
        (last_part.next(), last_part.next()),
        (Some(letter), None) if letter.is_uppercase()
    );
    is_initial || TITLES.contains(&word) || CONNECTORS.iter().any(|c| word.eq_ignore_ascii_case(c))
}

/// Split a segment into sentences for translation. The pieces are trimmed
/// slices of the input, so no text is lost or repeated.
///
/// '.', '?' and '!' end a sentence only before a space or the end of the text,
/// which keeps decimals, version numbers and URLs whole. A single '.' after an
/// abbreviation or initial does not end one. The spaceless terminators need no
/// space. A run of terminators ("?!", "...") is one sentence end.
pub fn split_sentences(text: &str) -> Vec<String> {
    let is_terminator =
        |c: char| matches!(c, '.' | '?' | '!') || SPACELESS_TERMINATORS.contains(&c);
    let has_words = |s: &str| s.chars().any(char::is_alphanumeric);

    // Byte ranges of the sentences; `start` is where the next one begins.
    let mut ranges: Vec<(usize, usize)> = Vec::new();
    let mut start = 0;
    let mut chars = text.char_indices().peekable();
    while let Some((at, ch)) = chars.next() {
        if !is_terminator(ch) {
            continue;
        }
        let mut spaceless = SPACELESS_TERMINATORS.contains(&ch);
        let mut run = 1;
        while let Some((_, next)) = chars.next_if(|&(_, c)| is_terminator(c)) {
            spaceless |= SPACELESS_TERMINATORS.contains(&next);
            run += 1;
        }
        while chars.next_if(|&(_, c)| CLOSERS.contains(&c)).is_some() {}

        let (end, before_space) = match chars.peek() {
            Some(&(i, c)) => (i, c.is_whitespace()),
            None => (text.len(), true),
        };
        if !(spaceless || before_space)
            || (ch == '.' && run == 1 && ends_with_abbreviation(&text[..at]))
        {
            continue;
        }
        if has_words(&text[start..end]) {
            ranges.push((start, end));
            start = end;
        } else if let Some(previous) = ranges.last_mut() {
            // Punctuation on its own stays with the sentence before it.
            previous.1 = end;
            start = end;
        }
    }

    let tail = &text[start..];
    if !tail.trim().is_empty() {
        match ranges.last_mut() {
            Some(previous) if !has_words(tail) => previous.1 = text.len(),
            _ => ranges.push((start, text.len())),
        }
    }

    ranges
        .into_iter()
        .map(|(from, to)| text[from..to].trim().to_string())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn supports_bangla_arabic_english() {
        assert!(is_supported("ben_Beng"));
        assert!(is_supported("arb_Arab"));
        assert!(is_supported("eng_Latn"));
        assert!(is_supported("rus_Cyrl"));
        assert!(!is_supported("xx_Zzzz"));
    }

    #[test]
    fn splits_english_sentences() {
        let s = split_sentences("Hello there. How are you? I am fine!");
        assert_eq!(s.len(), 3);
        assert_eq!(s[0], "Hello there.");
    }

    #[test]
    fn splits_bangla_danda() {
        // Two Bangla sentences separated by danda (।)
        let s = split_sentences("আমি ভালো আছি। তুমি কেমন আছো।");
        assert_eq!(s.len(), 2);
    }

    #[test]
    fn single_sentence_no_terminator() {
        let s = split_sentences("just one line");
        assert_eq!(s.len(), 1);
        assert_eq!(s[0], "just one line");
    }

    #[test]
    fn decimals_versions_and_urls_are_not_split() {
        for text in [
            "Pi is 3.14 and costs 2.50 dollars.",
            "Version 2.5.1 is out.",
            "See example.com/search?q=1 today.",
        ] {
            assert_eq!(split_sentences(text), [text]);
        }
    }

    #[test]
    fn known_abbreviations_are_not_split() {
        assert_eq!(
            split_sentences("Dr. Smith met Mrs. Jones. Bring a tool, e.g. a hammer (i.e. this)."),
            [
                "Dr. Smith met Mrs. Jones.",
                "Bring a tool, e.g. a hammer (i.e. this)."
            ]
        );
        // "ms." is milliseconds here, not the title "Ms.".
        assert_eq!(
            split_sentences("It took 5 ms. Then it stopped."),
            ["It took 5 ms.", "Then it stopped."]
        );
    }

    #[test]
    fn single_capital_letters_are_not_split() {
        for text in [
            "J. Smith wrote it with J. K. Rowling.",
            "Revenue grew 3.5 million in the U.S. market.",
        ] {
            assert_eq!(split_sentences(text), [text]);
        }
    }

    #[test]
    fn a_run_of_terminators_counts_once() {
        assert_eq!(
            split_sentences("Really?! Wait... what?"),
            ["Really?!", "Wait...", "what?"]
        );
        // Dots on their own are not a sentence to translate.
        assert_eq!(
            split_sentences("... and then . . . it ended."),
            ["... and then . . .", "it ended."]
        );
        assert_eq!(split_sentences("..."), ["..."]);
        assert!(split_sentences("  ").is_empty());
    }

    #[test]
    fn cjk_terminators_split_without_a_space() {
        assert_eq!(
            split_sentences("今日は。元気ですか？はい！！そうです"),
            ["今日は。", "元気ですか？", "はい！！", "そうです"]
        );
    }

    #[test]
    fn arabic_and_urdu_terminators_split_without_a_space() {
        assert_eq!(
            split_sentences("كيف حالك؟أنا بخير."),
            ["كيف حالك؟", "أنا بخير."]
        );
        assert_eq!(
            split_sentences("میں ٹھیک ہوں۔آپ کیسے ہیں؟"),
            ["میں ٹھیک ہوں۔", "آپ کیسے ہیں؟"]
        );
    }

    #[test]
    fn closing_quotes_stay_with_their_sentence() {
        assert_eq!(
            split_sentences("He said \"Go.\" Then he left."),
            ["He said \"Go.\"", "Then he left."]
        );
        assert_eq!(
            split_sentences("他说：“好。”然后走了。"),
            ["他说：“好。”", "然后走了。"]
        );
    }

    /// The engine translates each piece on its own and joins the results with
    /// `sentence_separator`, so pieces may drop surrounding spaces but never any
    /// other text.
    #[test]
    fn no_text_is_lost_or_repeated() {
        let without_spaces = |s: &str| s.split_whitespace().collect::<String>();
        for text in [
            "Hello there. How are you?! I am fine...",
            "  . . . Dr. Who? \"Yes.\" 3.14 is pi ",
            "今日は。「元気？」 OK. . .",
            "?!",
        ] {
            assert_eq!(
                without_spaces(&split_sentences(text).concat()),
                without_spaces(text),
                "{text:?}"
            );
        }
    }

    #[test]
    fn only_chinese_and_japanese_sentences_join_without_a_space() {
        for target in ["zho_Hans", "jpn_Jpan"] {
            assert_eq!(sentence_separator(target), "", "{target}");
        }
        for target in ["eng_Latn", "kor_Hang", "hin_Deva", "arb_Arab"] {
            assert_eq!(sentence_separator(target), " ", "{target}");
        }
    }

    #[test]
    fn to_flores_maps_iso_and_passthrough() {
        assert_eq!(to_flores("en"), Some("eng_Latn"));
        assert_eq!(to_flores("bn"), Some("ben_Beng"));
        assert_eq!(to_flores("ar"), Some("arb_Arab"));
        // Already-FLORES passthrough.
        assert_eq!(to_flores("ben_Beng"), Some("ben_Beng"));
        assert_eq!(to_flores("nl"), Some("nld_Latn"));
        assert_eq!(to_flores("pt"), Some("por_Latn"));
        assert_eq!(to_flores("it"), Some("ita_Latn"));
        assert_eq!(to_flores("ja"), Some("jpn_Jpan"));
        assert_eq!(to_flores("ru"), Some("rus_Cyrl"));
        assert_eq!(to_flores("zh"), Some("zho_Hans"));
        assert_eq!(to_flores("ko"), Some("kor_Hang"));
        // Unknown.
        assert_eq!(to_flores("zz"), None);
    }
}
