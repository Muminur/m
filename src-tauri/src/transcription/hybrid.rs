use crate::cloud_transcription::{CloudSegment, CloudTranscriptResult};
use crate::database::undo::UndoManager;
use crate::database::Database;
use crate::error::{AppError, CloudTranscriptionErrorCode};
use crate::network::guard::NetworkGuard;
use rusqlite::Connection;
use std::sync::Arc;

/// Hybrid transcription: refine local transcripts using cloud providers.
pub struct HybridTranscriber {
    #[allow(dead_code)]
    guard: Arc<NetworkGuard>,
}

impl HybridTranscriber {
    /// Create a new hybrid transcriber.
    pub fn new(guard: Arc<NetworkGuard>) -> Self {
        Self { guard }
    }

    /// Refine an existing local transcript using a cloud provider.
    ///
    /// Looks up the transcript's audio file, sends it to the cloud provider,
    /// and updates the segments in the database with the cloud results.
    pub async fn refine_with_cloud(
        &self,
        transcript_id: &str,
        provider_name: &str,
        api_key: &str,
        db: &Database,
        undo_mgr: &UndoManager,
    ) -> Result<(), AppError> {
        // Look up the transcript to get the audio path
        let audio_path = {
            let conn = db.get()?;
            let path: Option<String> = conn
                .query_row(
                    "SELECT audio_path FROM transcripts WHERE id = ?1",
                    rusqlite::params![transcript_id],
                    |row| row.get(0),
                )
                .map_err(|e| AppError::CloudTranscriptionError {
                    code: CloudTranscriptionErrorCode::TranscriptionFailed,
                    message: format!("Transcript not found: {}", e),
                })?;
            path.ok_or_else(|| AppError::CloudTranscriptionError {
                code: CloudTranscriptionErrorCode::TranscriptionFailed,
                message: "Transcript has no audio file".into(),
            })?
        };

        let audio = std::path::Path::new(&audio_path);
        if !audio.exists() {
            return Err(AppError::CloudTranscriptionError {
                code: CloudTranscriptionErrorCode::UploadFailed,
                message: format!("Audio file not found: {}", audio_path),
            });
        }

        // Create the appropriate cloud provider
        let provider: Box<dyn crate::cloud_transcription::CloudTranscriptionProvider> =
            match provider_name {
                "openai_whisper" => Box::new(
                    crate::cloud_transcription::openai_whisper::OpenAiWhisperProvider::new(
                        api_key.to_string(),
                        self.guard.clone(),
                    ),
                ),
                "deepgram" => {
                    Box::new(crate::cloud_transcription::deepgram::DeepgramProvider::new(
                        api_key.to_string(),
                        self.guard.clone(),
                    ))
                }
                "groq_whisper" => Box::new(
                    crate::cloud_transcription::groq_whisper::GroqWhisperProvider::new(
                        api_key.to_string(),
                        self.guard.clone(),
                    ),
                ),
                "elevenlabs" => Box::new(
                    crate::cloud_transcription::elevenlabs::ElevenLabsProvider::new(
                        api_key.to_string(),
                        self.guard.clone(),
                    ),
                ),
                other => {
                    return Err(AppError::CloudTranscriptionError {
                        code: CloudTranscriptionErrorCode::ProviderNotFound,
                        message: format!("Unknown cloud provider: {}", other),
                    });
                }
            };

        // Run cloud transcription
        let result = provider.transcribe(audio, None).await?;

        let mut conn = db.get()?;
        apply_refined_result(&mut conn, undo_mgr, transcript_id, &result)?;

        tracing::info!(
            transcript_id = transcript_id,
            provider = provider_name,
            segments = result.segments.len(),
            "Refined transcript with cloud provider"
        );

        Ok(())
    }
}

/// Replace a transcript's segments with a cloud provider's result, in one
/// transaction, and forget the undo history of the replaced segments. A result
/// without any text is an error and changes nothing.
fn apply_refined_result(
    conn: &mut Connection,
    undo_mgr: &UndoManager,
    transcript_id: &str,
    result: &CloudTranscriptResult,
) -> Result<(), AppError> {
    let mut refined: Vec<CloudSegment> = result
        .segments
        .iter()
        .filter(|segment| !segment.text.trim().is_empty())
        .cloned()
        .collect();
    let full_text = result.text.trim();
    if refined.is_empty() && full_text.is_empty() {
        return Err(AppError::CloudTranscriptionError {
            code: CloudTranscriptionErrorCode::TranscriptionFailed,
            message: "The provider returned no text; the existing transcript was kept".into(),
        });
    }

    let tx = conn
        .transaction()
        .map_err(|e| AppError::CloudTranscriptionError {
            code: CloudTranscriptionErrorCode::TranscriptionFailed,
            message: format!("Failed to begin transaction: {}", e),
        })?;

    if refined.is_empty() {
        // Text without timing becomes one segment over the whole recording.
        let end_ms: i64 = tx.query_row(
            "SELECT COALESCE(
                 (SELECT duration_ms FROM transcripts WHERE id = ?1),
                 (SELECT MAX(end_ms) FROM segments WHERE transcript_id = ?1),
                 0)",
            rusqlite::params![transcript_id],
            |row| row.get(0),
        )?;
        refined.push(CloudSegment {
            start_ms: 0,
            end_ms: end_ms.max(0) as u64,
            text: full_text.to_string(),
            speaker: None,
        });
    }

    tx.execute(
        "DELETE FROM segments WHERE transcript_id = ?1",
        rusqlite::params![transcript_id],
    )?;

    for (idx, seg) in refined.iter().enumerate() {
        let seg_id = uuid::Uuid::new_v4().to_string();
        tx.execute(
            "INSERT INTO segments (id, transcript_id, index_num, start_ms, end_ms, text, speaker_id, confidence, is_deleted)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 1.0, 0)",
            rusqlite::params![
                seg_id,
                transcript_id,
                idx as i64,
                seg.start_ms as i64,
                seg.end_ms as i64,
                seg.text,
                seg.speaker,
            ],
        )?;
    }

    let word_count: i64 = refined
        .iter()
        .map(|seg| seg.text.split_whitespace().count() as i64)
        .sum();
    tx.execute(
        "UPDATE transcripts
         SET language = ?2, word_count = ?3, updated_at = strftime('%s', 'now')
         WHERE id = ?1",
        rusqlite::params![transcript_id, result.language, word_count],
    )?;

    tx.commit().map_err(|e| AppError::CloudTranscriptionError {
        code: CloudTranscriptionErrorCode::TranscriptionFailed,
        message: format!("Failed to commit refined segments: {}", e),
    })?;
    undo_mgr.clear_transcript(transcript_id);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::database::{migrations, segments, transcripts, undo};
    use crate::settings::NetworkPolicy;
    use crate::transcription::engine::SegmentResult;

    #[test]
    fn test_hybrid_transcriber_new() {
        let guard = Arc::new(NetworkGuard::new(NetworkPolicy::AllowAll).unwrap());
        let _transcriber = HybridTranscriber::new(guard);
    }

    /// A four-second transcript with two segments.
    fn seeded() -> (Connection, String, Vec<String>) {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "foreign_keys", "ON").unwrap();
        migrations::run(&mut conn).unwrap();
        let id = transcripts::insert(
            &conn,
            &transcripts::NewTranscript {
                title: "T".into(),
                duration_ms: Some(4000),
                language: Some("en".into()),
                model_id: None,
                source_type: None,
                source_url: None,
                audio_path: None,
            },
        )
        .unwrap();
        let rows: Vec<SegmentResult> = ["one", "two"]
            .iter()
            .enumerate()
            .map(|(index, text)| SegmentResult {
                index,
                start_ms: index as i64 * 1000,
                end_ms: index as i64 * 1000 + 900,
                text: text.to_string(),
                confidence: 0.9,
            })
            .collect();
        let ids = segments::insert_batch(&conn, &id, &rows).unwrap();
        (conn, id, ids)
    }

    fn cloud_result(text: &str, segment_texts: &[&str]) -> CloudTranscriptResult {
        CloudTranscriptResult {
            text: text.into(),
            segments: segment_texts
                .iter()
                .enumerate()
                .map(|(index, text)| CloudSegment {
                    start_ms: index as u64 * 1000,
                    end_ms: index as u64 * 1000 + 1000,
                    text: text.to_string(),
                    speaker: None,
                })
                .collect(),
            language: "nl".into(),
        }
    }

    fn stored(conn: &Connection, id: &str) -> Vec<(String, i64, i64)> {
        segments::get_by_transcript(conn, id)
            .unwrap()
            .into_iter()
            .map(|s| (s.text, s.start_ms, s.end_ms))
            .collect()
    }

    #[test]
    fn refine_with_empty_result_keeps_transcript() {
        let (mut conn, id, ids) = seeded();
        let undo_mgr = UndoManager::new();
        undo::edit_text(&mut conn, &undo_mgr, &ids[0], "edited", None).unwrap();
        let before = stored(&conn, &id);

        for empty in [cloud_result(" ", &[]), cloud_result("", &["", " "])] {
            apply_refined_result(&mut conn, &undo_mgr, &id, &empty).unwrap_err();
            assert_eq!(stored(&conn, &id), before);
        }
        assert!(undo_mgr.can_undo(Some(&id)));
    }

    #[test]
    fn refine_replaces_segments_and_clears_history() {
        let (mut conn, id, ids) = seeded();
        let undo_mgr = UndoManager::new();
        undo::edit_text(&mut conn, &undo_mgr, &ids[0], "edited", None).unwrap();

        let result = cloud_result("a b c", &["a b", "c"]);
        apply_refined_result(&mut conn, &undo_mgr, &id, &result).unwrap();

        assert_eq!(
            stored(&conn, &id),
            [("a b".to_string(), 0, 1000), ("c".to_string(), 1000, 2000)]
        );
        let row = transcripts::get_by_id(&conn, &id).unwrap().unwrap();
        assert_eq!(row.language.as_deref(), Some("nl"));
        assert_eq!(row.word_count, 3);
        assert!(!undo_mgr.can_undo(None));
    }

    #[test]
    fn refine_with_only_text_stores_one_segment() {
        let (mut conn, id, _) = seeded();
        let result = cloud_result(" whole text ", &[]);
        apply_refined_result(&mut conn, &UndoManager::new(), &id, &result).unwrap();
        assert_eq!(stored(&conn, &id), [("whole text".to_string(), 0, 4000)]);
    }
}
