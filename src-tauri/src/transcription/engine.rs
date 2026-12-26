#[cfg(target_os = "macos")]
use crate::error::AudioErrorCode;
use crate::error::{AppError, TranscriptionErrorCode};
use crate::settings::AccelerationBackend;
use std::path::Path;
use std::sync::atomic::AtomicBool;
#[cfg(target_os = "macos")]
use std::sync::atomic::Ordering;
use std::sync::Arc;

/// Whether this build contains the speech engine. Without it every
/// transcription fails, and a recording is only saved.
pub const fn is_built_in() -> bool {
    cfg!(target_os = "macos")
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptionParams {
    pub language: Option<String>,
    pub translate: bool,
    pub beam_size: i32,
    pub temperature: f32,
    pub n_threads: i32,
    pub word_timestamps: bool,
    pub initial_prompt: Option<String>,
    pub no_speech_threshold: Option<f32>,
}

impl Default for TranscriptionParams {
    fn default() -> Self {
        Self {
            language: None,
            translate: false,
            beam_size: 5,
            temperature: 0.0,
            n_threads: 4,
            word_timestamps: false,
            initial_prompt: None,
            no_speech_threshold: Some(0.6),
        }
    }
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SegmentResult {
    pub index: usize,
    pub start_ms: i64,
    pub end_ms: i64,
    pub text: String,
    pub confidence: f32,
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct TranscriptionOutput {
    pub segments: Vec<SegmentResult>,
    /// ISO 639-1 language of the emitted text (e.g. `en`, `bn`, `ar`).
    pub language: Option<String>,
    pub backend_used: AccelerationBackend,
    pub wall_time_ms: u64,
}

// ─── Platform-neutral helpers for the macOS inference code ────────────────────

/// whisper.cpp rejects more than `WHISPER_MAX_DECODERS` (8) beams.
const MAX_BEAM_SIZE: i32 = 8;

/// The language the caller actually chose. "auto", blank and missing all mean
/// "detect it" and give `None`.
pub fn explicit_language(requested: Option<&str>) -> Option<&str> {
    requested
        .map(str::trim)
        .filter(|lang| !lang.is_empty() && !lang.eq_ignore_ascii_case("auto"))
}

/// Language to pass to whisper; `None` asks it to detect the language. An
/// English-only model can do neither detection nor another language.
pub fn resolve_language(requested: Option<&str>, is_multilingual: bool) -> Option<String> {
    if is_multilingual {
        explicit_language(requested).map(str::to_string)
    } else {
        Some("en".to_string())
    }
}

/// Keep the beam size within what whisper.cpp accepts.
pub fn clamp_beam_size(beam_size: i32) -> i32 {
    beam_size.clamp(1, MAX_BEAM_SIZE)
}

/// Text of one segment from whisper's raw bytes. Whisper can split a
/// multi-byte character at a segment boundary; the broken remains at the ends
/// are dropped instead of failing the whole transcription.
pub fn segment_text(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes)
        .trim_matches(|c: char| c.is_whitespace() || c == char::REPLACEMENT_CHARACTER)
        .to_string()
}

/// Turn whisper's result into ours. An aborted run comes back as a generic
/// failure, so a set cancel flag decides before the error does.
pub fn check_inference_result(cancelled: bool, result: Result<(), String>) -> Result<(), AppError> {
    if cancelled {
        return Err(AppError::TranscriptionError {
            code: TranscriptionErrorCode::Cancelled,
            message: "Transcription was cancelled".into(),
        });
    }
    result.map_err(|e| AppError::TranscriptionError {
        code: TranscriptionErrorCode::InferenceFailure,
        message: format!("Whisper inference failed: {}", e),
    })
}

#[derive(Debug)]
pub struct WhisperEngine {
    #[allow(dead_code)] // Stored for future use (benchmarks, logging)
    model_path: std::path::PathBuf,
    pub backend: AccelerationBackend,
}

impl WhisperEngine {
    pub fn new(model_path: &Path, backend: AccelerationBackend) -> Result<Self, AppError> {
        if !model_path.exists() {
            return Err(AppError::ModelError {
                code: crate::error::ModelErrorCode::NotFound,
                message: format!("Model file not found: {:?}", model_path),
            });
        }
        Ok(Self {
            model_path: model_path.to_path_buf(),
            backend,
        })
    }

    pub fn transcribe(
        &self,
        params: &TranscriptionParams,
        pcm_data: &[f32],
        progress_callback: impl Fn(f32) + Send + 'static,
        abort_flag: Arc<AtomicBool>,
    ) -> Result<TranscriptionOutput, AppError> {
        #[cfg(target_os = "macos")]
        {
            use whisper_rs::{
                FullParams, SamplingStrategy, WhisperContext, WhisperContextParameters,
            };

            // CoreML is unimplemented — no .mlmodelc packages available on CDN yet
            if self.backend == AccelerationBackend::CoreMl {
                return Err(AppError::TranscriptionError {
                    code: TranscriptionErrorCode::BackendUnavailable,
                    message: "CoreML backend requires .mlmodelc model packages (not yet available)"
                        .into(),
                });
            }

            if pcm_data.is_empty() {
                return Err(AppError::AudioError {
                    code: AudioErrorCode::InvalidAudioFormat,
                    message: "PCM data is empty".into(),
                });
            }

            // Build context parameters based on requested backend.
            //
            // CRITICAL: Metal is unstable on Intel x86_64. With older ggml
            // it calls abort() and kills the whole process; with newer ggml
            // it silently produces NaN/garbage output (the infamous "hotly"
            // single-token result with NaN beam scores). Force-disable GPU
            // on any non-Apple-Silicon target regardless of what the user's
            // settings.json says. Apple Silicon (aarch64) is the only place
            // Metal is safe to use here.
            let allow_gpu = cfg!(target_arch = "aarch64");
            let ctx_params = {
                let mut p = WhisperContextParameters::default();
                if self.backend == AccelerationBackend::Cpu || !allow_gpu {
                    p.use_gpu(false);
                    if !allow_gpu {
                        tracing::info!(
                            "Forcing CPU backend (target_arch != aarch64). Requested: {:?}",
                            self.backend
                        );
                    }
                }
                p
            };

            let ctx = WhisperContext::new_with_params(
                self.model_path.to_str().unwrap_or_default(),
                ctx_params,
            )
            .map_err(|e| AppError::TranscriptionError {
                code: TranscriptionErrorCode::ModelNotLoaded,
                message: format!("Failed to load whisper model: {}", e),
            })?;

            // Declared before `full_params`, which borrows it.
            let language = resolve_language(params.language.as_deref(), ctx.is_multilingual());

            let beam_size = clamp_beam_size(params.beam_size);
            let mut full_params = FullParams::new(if beam_size > 1 {
                SamplingStrategy::BeamSearch {
                    beam_size,
                    patience: -1.0,
                }
            } else {
                SamplingStrategy::Greedy { best_of: 1 }
            });

            full_params.set_n_threads(params.n_threads);
            full_params.set_translate(params.translate);
            full_params.set_temperature(params.temperature.clamp(0.0, 1.0));
            full_params.set_print_special(false);
            full_params.set_print_progress(false);
            full_params.set_print_realtime(false);
            full_params.set_print_timestamps(true);

            // Always set it: whisper.cpp defaults to "en", not to detection.
            full_params.set_language(language.as_deref());

            if let Some(prompt) = &params.initial_prompt {
                full_params.set_initial_prompt(prompt.as_str());
            }

            if let Some(threshold) = params.no_speech_threshold {
                full_params.set_no_speech_thold(threshold);
            }

            // Makes Cancel stop inference instead of waiting for it to finish.
            //
            // The explicit Box type is required: whisper-rs 0.16.0 stores a
            // `Box<dyn FnMut() -> bool>` but calls it through a pointer to the
            // closure type it was given. The two only agree for this type; a
            // bare closure would read invalid memory.
            let abort_check = Arc::clone(&abort_flag);
            let abort_callback: Box<dyn FnMut() -> bool> =
                Box::new(move || abort_check.load(Ordering::SeqCst));
            full_params.set_abort_callback_safe::<_, Box<dyn FnMut() -> bool>>(abort_callback);

            // Progress callback — also checks abort flag
            let abort_clone = Arc::clone(&abort_flag);
            full_params.set_progress_callback_safe(move |progress| {
                if abort_clone.load(Ordering::Relaxed) {
                    return;
                }
                progress_callback(progress as f32 / 100.0);
            });

            let mut state = ctx
                .create_state()
                .map_err(|e| AppError::TranscriptionError {
                    code: TranscriptionErrorCode::InferenceFailure,
                    message: format!("Failed to create whisper state: {}", e),
                })?;

            let wall_start = std::time::Instant::now();

            let inference = state.full(full_params, pcm_data);

            let wall_time_ms = wall_start.elapsed().as_millis() as u64;

            check_inference_result(
                abort_flag.load(Ordering::SeqCst),
                inference.map_err(|e| e.to_string()),
            )?;

            // Persist the language chosen/detected by Whisper so downstream
            // translation receives the right FLORES source code. Whisper's
            // built-in translate task always emits English text even when the
            // detected speech language differs.
            let output_language = if params.translate {
                Some("en".to_string())
            } else {
                whisper_rs::get_lang_str(state.full_lang_id_from_state()).map(str::to_string)
            };

            // whisper-rs 0.16.0: full_n_segments() returns c_int directly (not Result)
            let n_segments = state.full_n_segments();

            let mut results = Vec::with_capacity(n_segments as usize);

            for i in 0..n_segments {
                // whisper-rs 0.16.0: use get_segment(i) -> Option<WhisperSegment>
                let segment = match state.get_segment(i) {
                    Some(s) => s,
                    None => continue,
                };

                let text = match segment.to_bytes() {
                    Ok(bytes) => segment_text(bytes),
                    Err(e) => {
                        tracing::warn!("Skipping segment {} without text: {}", i, e);
                        continue;
                    }
                };

                // start/end_timestamp() returns centiseconds; multiply by 10 → milliseconds
                let start_ms = segment.start_timestamp() * 10;
                let end_ms = segment.end_timestamp() * 10;

                let n_tokens = segment.n_tokens();
                let confidence = if n_tokens > 0 {
                    let sum: f32 = (0..n_tokens)
                        .filter_map(|t| segment.get_token(t))
                        .map(|tok| tok.token_probability())
                        .sum();
                    sum / n_tokens as f32
                } else {
                    0.0
                };

                results.push(SegmentResult {
                    index: i as usize,
                    start_ms,
                    end_ms,
                    text,
                    confidence,
                });
            }

            // Report the backend actually used — must match what was passed
            // to WhisperContextParameters above. On Intel we force CPU even
            // when the user asked for Auto/Metal, so we must report CPU.
            let backend_used = if (self.backend == AccelerationBackend::Auto
                || self.backend == AccelerationBackend::Metal)
                && allow_gpu
            {
                AccelerationBackend::Metal
            } else {
                AccelerationBackend::Cpu
            };

            Ok(TranscriptionOutput {
                segments: results,
                language: output_language,
                backend_used,
                wall_time_ms,
            })
        }

        // Non-macOS: whisper-rs is not compiled in
        #[cfg(not(target_os = "macos"))]
        {
            let _ = (params, pcm_data, progress_callback, abort_flag);
            Err(AppError::TranscriptionError {
                code: TranscriptionErrorCode::ModelNotLoaded,
                message: "Whisper transcription requires macOS (Metal backend)".into(),
            })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::settings::AccelerationBackend;
    use std::path::PathBuf;

    #[test]
    fn test_whisper_engine_rejects_missing_model() {
        let result = WhisperEngine::new(
            &PathBuf::from("/nonexistent/model.bin"),
            AccelerationBackend::Auto,
        );
        assert!(result.is_err());
        match result.unwrap_err() {
            AppError::ModelError {
                code: crate::error::ModelErrorCode::NotFound,
                ..
            } => {}
            other => panic!("Expected ModelNotFound, got {:?}", other),
        }
    }

    #[test]
    fn test_transcription_params_default() {
        let params = TranscriptionParams::default();
        assert_eq!(params.beam_size, 5);
        assert_eq!(params.n_threads, 4);
        assert!(!params.translate);
        assert!(params.language.is_none());
    }

    #[test]
    fn test_params_deserialize_from_frontend_camel_case() {
        let params: TranscriptionParams = serde_json::from_value(serde_json::json!({
            "language": "ar",
            "translate": false,
            "beamSize": 5,
            "temperature": 0.0,
            "nThreads": 4,
            "wordTimestamps": false,
            "initialPrompt": null,
            "noSpeechThreshold": null
        }))
        .expect("frontend transcription params should deserialize");

        assert_eq!(params.language.as_deref(), Some("ar"));
        assert_eq!(params.beam_size, 5);
        assert_eq!(params.n_threads, 4);
    }

    #[test]
    fn test_segment_result_serializes() {
        let seg = SegmentResult {
            index: 0,
            start_ms: 0,
            end_ms: 1500,
            text: "Hello world".into(),
            confidence: 0.95,
        };
        let json = serde_json::to_value(&seg).unwrap();
        let confidence = json["confidence"].as_f64().unwrap();
        assert!(
            (confidence - 0.95).abs() < 1e-3,
            "confidence={}",
            confidence
        );
        assert_eq!(json["text"], "Hello world");
    }

    #[test]
    fn language_auto_maps_to_none() {
        for requested in [None, Some("auto"), Some("Auto"), Some(""), Some("  ")] {
            assert_eq!(resolve_language(requested, true), None, "{requested:?}");
        }
    }

    #[test]
    fn english_only_model_forces_en() {
        for requested in [None, Some("auto"), Some("bn"), Some("en")] {
            assert_eq!(resolve_language(requested, false).as_deref(), Some("en"));
        }
    }

    #[test]
    fn explicit_language_is_kept() {
        assert_eq!(resolve_language(Some("bn"), true).as_deref(), Some("bn"));
    }

    #[test]
    fn beam_size_is_clamped_to_supported_range() {
        let clamped = [-1, 0, 1, 5, 8, 9, 10].map(clamp_beam_size);
        assert_eq!(clamped, [1, 1, 1, 5, 8, 8, 8]);
    }

    #[test]
    fn invalid_utf8_segment_is_recovered_lossily() {
        // "আমি" cut in the middle of its last character, and the next segment
        // starting with the bytes that were cut off.
        let full = " আমি যাই".as_bytes();
        let cut = " আমি".len() - 1;
        assert_eq!(segment_text(&full[..cut]), "আম");
        assert_eq!(segment_text(&full[cut..]), "যাই");
        // Damage inside the text stays visible; valid text is only trimmed.
        assert_eq!(segment_text(b"a \xFF b"), "a \u{FFFD} b");
        assert_eq!(segment_text(" héllo ".as_bytes()), "héllo");
    }

    #[test]
    fn aborted_inference_is_reported_as_cancelled() {
        for result in [Ok(()), Err("Generic whisper error".to_string())] {
            assert!(matches!(
                check_inference_result(true, result),
                Err(AppError::TranscriptionError {
                    code: TranscriptionErrorCode::Cancelled,
                    ..
                })
            ));
        }
        assert!(check_inference_result(false, Ok(())).is_ok());
        assert!(matches!(
            check_inference_result(false, Err("boom".into())),
            Err(AppError::TranscriptionError {
                code: TranscriptionErrorCode::InferenceFailure,
                ..
            })
        ));
    }
}
