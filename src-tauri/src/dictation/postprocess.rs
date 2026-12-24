/// Post-processor for dictated text: replaces spoken punctuation commands
/// with their symbolic equivalents and applies auto-capitalization.
///
/// A single punctuation command mapping.
#[derive(Debug, Clone)]
struct PunctuationCommand {
    /// The spoken phrase (lowercase).
    phrase: &'static str,
    /// The replacement text.
    replacement: &'static str,
    /// Whether the next character should be capitalized.
    capitalize_next: bool,
}

/// Post-processor with configurable punctuation commands.
pub struct PostProcessor {
    commands: Vec<PunctuationCommand>,
}

impl PostProcessor {
    /// Create a new post-processor with default punctuation commands.
    pub fn new() -> Self {
        Self {
            commands: Self::default_commands(),
        }
    }

    fn default_commands() -> Vec<PunctuationCommand> {
        vec![
            PunctuationCommand {
                phrase: "period",
                replacement: ".",
                capitalize_next: true,
            },
            PunctuationCommand {
                phrase: "full stop",
                replacement: ".",
                capitalize_next: true,
            },
            PunctuationCommand {
                phrase: "comma",
                replacement: ",",
                capitalize_next: false,
            },
            PunctuationCommand {
                phrase: "question mark",
                replacement: "?",
                capitalize_next: true,
            },
            PunctuationCommand {
                phrase: "exclamation mark",
                replacement: "!",
                capitalize_next: true,
            },
            PunctuationCommand {
                phrase: "exclamation point",
                replacement: "!",
                capitalize_next: true,
            },
            PunctuationCommand {
                phrase: "new line",
                replacement: "\n",
                capitalize_next: true,
            },
            PunctuationCommand {
                phrase: "new paragraph",
                replacement: "\n\n",
                capitalize_next: true,
            },
            PunctuationCommand {
                phrase: "tab",
                replacement: "\t",
                capitalize_next: false,
            },
            PunctuationCommand {
                phrase: "colon",
                replacement: ":",
                capitalize_next: false,
            },
            PunctuationCommand {
                phrase: "semicolon",
                replacement: ";",
                capitalize_next: false,
            },
            PunctuationCommand {
                phrase: "open quote",
                replacement: "\"",
                capitalize_next: false,
            },
            PunctuationCommand {
                phrase: "close quote",
                replacement: "\"",
                capitalize_next: false,
            },
            PunctuationCommand {
                phrase: "dash",
                replacement: "-",
                capitalize_next: false,
            },
            PunctuationCommand {
                phrase: "hyphen",
                replacement: "-",
                capitalize_next: false,
            },
        ]
    }

    /// Process dictated text: replace punctuation commands and auto-capitalize.
    pub fn process(&self, text: &str) -> String {
        if text.is_empty() {
            return String::new();
        }

        // Longer phrases first, so they win over shorter ones at the same spot.
        let mut sorted_commands: Vec<&PunctuationCommand> = self.commands.iter().collect();
        sorted_commands.sort_by_key(|command| std::cmp::Reverse(command.phrase.len()));

        // One pass over the input. A command must be a whole word: preceded by
        // the start or a space, followed by the end or a space.
        let mut result = String::with_capacity(text.len());
        let mut at_boundary = true;
        let mut rest = text;
        while let Some(ch) = rest.chars().next() {
            let matched = sorted_commands
                .iter()
                .filter(|_| at_boundary)
                .find_map(|cmd| strip_command(rest, cmd.phrase).map(|after| (cmd, after)));

            if let Some((cmd, after)) = matched {
                // The spaces around the spoken command are not part of the text.
                if result.ends_with(' ') {
                    result.pop();
                }
                result.push_str(cmd.replacement);
                rest = after.strip_prefix(' ').unwrap_or(after);
                // Sentence-ending commands need a separator only when more
                // dictated text follows; at the end it would be trailing space.
                if cmd.capitalize_next && !rest.is_empty() {
                    result.push(' ');
                }
                at_boundary = true;
            } else {
                result.push(ch);
                at_boundary = ch == ' ';
                rest = &rest[ch.len_utf8()..];
            }
        }

        // Auto-capitalize after sentence-ending punctuation
        Self::auto_capitalize(&mut result);

        // Capitalize first character
        Self::capitalize_first(&mut result);

        result
    }

    /// Capitalize the character following sentence-ending punctuation (. ? !).
    fn auto_capitalize(text: &mut String) {
        let mut result = String::with_capacity(text.len());
        let mut capitalize_next = false;
        for ch in text.chars() {
            if matches!(ch, '.' | '?' | '!' | '\n') {
                capitalize_next = true;
                result.push(ch);
            } else if capitalize_next && ch.is_ascii_lowercase() {
                result.push(ch.to_ascii_uppercase());
                capitalize_next = false;
            } else {
                if !ch.is_whitespace() {
                    capitalize_next = false;
                }
                result.push(ch);
            }
        }
        *text = result;
    }

    /// Capitalize the first alphabetic character in the text.
    fn capitalize_first(text: &mut String) {
        let mut result = String::with_capacity(text.len());
        let mut found = false;
        for ch in text.chars() {
            if !found && ch.is_ascii_lowercase() {
                result.push(ch.to_ascii_uppercase());
                found = true;
            } else {
                result.push(ch);
            }
        }
        *text = result;
    }
}

/// If `text` starts with `phrase` (ASCII, any case) as a complete word, return
/// what follows it.
fn strip_command<'a>(text: &'a str, phrase: &str) -> Option<&'a str> {
    let (head, after) = text.split_at_checked(phrase.len())?;
    let is_match =
        head.eq_ignore_ascii_case(phrase) && (after.is_empty() || after.starts_with(' '));
    is_match.then_some(after)
}

impl Default for PostProcessor {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_empty_input() {
        let pp = PostProcessor::new();
        assert_eq!(pp.process(""), "");
    }

    #[test]
    fn test_no_commands_in_text() {
        let pp = PostProcessor::new();
        assert_eq!(pp.process("hello world"), "Hello world");
    }

    #[test]
    fn test_period_replacement() {
        let pp = PostProcessor::new();
        let result = pp.process("hello world period");
        assert_eq!(result, "Hello world.");
    }

    #[test]
    fn test_comma_replacement() {
        let pp = PostProcessor::new();
        let result = pp.process("hello comma world");
        assert_eq!(result, "Hello,world");
    }

    #[test]
    fn test_question_mark_replacement() {
        let pp = PostProcessor::new();
        let result = pp.process("how are you question mark");
        assert_eq!(result, "How are you?");
    }

    #[test]
    fn test_exclamation_mark_replacement() {
        let pp = PostProcessor::new();
        let result = pp.process("wow exclamation mark");
        assert_eq!(result, "Wow!");
    }

    #[test]
    fn test_exclamation_point_replacement() {
        let pp = PostProcessor::new();
        let result = pp.process("wow exclamation point");
        assert_eq!(result, "Wow!");
    }

    #[test]
    fn test_new_line_replacement() {
        let pp = PostProcessor::new();
        let result = pp.process("hello new line world");
        assert_eq!(result, "Hello\n World");
    }

    #[test]
    fn test_new_paragraph_replacement() {
        let pp = PostProcessor::new();
        let result = pp.process("hello new paragraph world");
        assert_eq!(result, "Hello\n\n World");
    }

    #[test]
    fn test_colon_replacement() {
        let pp = PostProcessor::new();
        let result = pp.process("note colon important");
        assert_eq!(result, "Note:important");
    }

    #[test]
    fn test_semicolon_replacement() {
        let pp = PostProcessor::new();
        let result = pp.process("first semicolon second");
        assert_eq!(result, "First;second");
    }

    #[test]
    fn test_dash_replacement() {
        let pp = PostProcessor::new();
        let result = pp.process("well dash known");
        assert_eq!(result, "Well-known");
    }

    #[test]
    fn test_auto_capitalize_after_period() {
        let pp = PostProcessor::new();
        let result = pp.process("hello period world");
        assert_eq!(result, "Hello. World");
    }

    #[test]
    fn test_auto_capitalize_after_question_mark() {
        let pp = PostProcessor::new();
        let result = pp.process("really question mark yes");
        assert_eq!(result, "Really? Yes");
    }

    #[test]
    fn test_auto_capitalize_after_exclamation() {
        let pp = PostProcessor::new();
        let result = pp.process("wow exclamation mark great");
        assert_eq!(result, "Wow! Great");
    }

    #[test]
    fn test_capitalize_first_character() {
        let pp = PostProcessor::new();
        assert_eq!(pp.process("hello"), "Hello");
    }

    #[test]
    fn test_case_insensitive_commands() {
        let pp = PostProcessor::new();
        let result = pp.process("hello Period world");
        assert_eq!(result, "Hello. World");
    }

    #[test]
    fn test_full_stop_alias() {
        let pp = PostProcessor::new();
        let result = pp.process("hello full stop world");
        assert_eq!(result, "Hello. World");
    }

    #[test]
    fn test_open_close_quotes() {
        let pp = PostProcessor::new();
        let result = pp.process("he said open quote hello close quote");
        assert_eq!(result, "He said\"hello\"");
    }

    #[test]
    fn test_tab_replacement() {
        let pp = PostProcessor::new();
        let result = pp.process("column one tab column two");
        assert_eq!(result, "Column one\tcolumn two");
    }

    #[test]
    fn test_multiple_sentences() {
        let pp = PostProcessor::new();
        let result =
            pp.process("hello period how are you question mark i am fine exclamation mark");
        assert_eq!(result, "Hello. How are you? I am fine!");
    }

    #[test]
    fn punctuation_commands_replace_every_occurrence() {
        let pp = PostProcessor::new();
        let result = pp.process("hello comma world comma again");
        assert_eq!(result.matches(',').count(), 2);
        assert_eq!(result, "Hello,world,again");
        assert_eq!(
            pp.process("apples comma pears comma plums period thanks period"),
            "Apples,pears,plums. Thanks."
        );
    }

    #[test]
    fn adjacent_commands_are_all_replaced() {
        let pp = PostProcessor::new();
        assert_eq!(pp.process("hello period new line world"), "Hello.\n World");
    }

    #[test]
    fn commands_after_length_changing_characters_are_replaced() {
        let pp = PostProcessor::new();
        assert_eq!(pp.process("İİİİİ full stop"), "İİİİİ.");
        assert_eq!(pp.process("আমি comma তুমি comma সে"), "আমি,তুমি,সে");
    }

    #[test]
    fn command_words_inside_other_words_are_kept() {
        let pp = PostProcessor::new();
        assert_eq!(pp.process("the periodic table"), "The periodic table");
    }
}
