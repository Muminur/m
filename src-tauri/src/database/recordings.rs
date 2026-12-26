use crate::error::{AppError, StorageErrorCode};
use chrono::Utc;
use rusqlite::{params, Connection};
use uuid::Uuid;

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct RecordingRow {
    pub id: String,
    pub source: String,
    pub device_id: Option<String>,
    pub device_name: Option<String>,
    pub audio_path: String,
    pub duration_ms: i64,
    pub sample_rate: i64,
    pub channels: i64,
    pub system_audio_path: Option<String>,
    pub transcript_id: Option<String>,
    pub created_at: i64,
}

/// A finished recording together with its placeholder transcript.
#[derive(Debug, Clone)]
pub struct NewRecording {
    pub id: String,
    pub source: String,
    pub transcript_source_type: String,
    pub title: String,
    pub device_id: Option<String>,
    pub audio_path: String,
    pub system_audio_path: Option<String>,
    pub duration_ms: i64,
    pub sample_rate: i64,
    pub channels: i64,
    /// When the recording was made, if it is stored later than that. It dates
    /// both rows; without it they are dated now.
    pub created_at: Option<i64>,
}

/// Store a recording and the empty transcript it will be transcribed into, in
/// one transaction. Returns the transcript id.
pub fn insert_with_transcript(
    conn: &mut Connection,
    new: &NewRecording,
) -> Result<String, AppError> {
    let tx = conn.transaction().map_err(|error| AppError::StorageError {
        code: StorageErrorCode::DatabaseError,
        message: format!("Failed to begin recording save: {error}"),
    })?;

    insert(
        &tx,
        &new.id,
        &new.source,
        new.device_id.as_deref(),
        None,
        &new.audio_path,
        new.system_audio_path.as_deref(),
        new.duration_ms,
        new.sample_rate,
        new.channels,
    )?;
    let transcript_id = super::transcripts::insert(
        &tx,
        &super::transcripts::NewTranscript {
            title: new.title.clone(),
            duration_ms: Some(new.duration_ms),
            language: None,
            model_id: None,
            source_type: Some(new.transcript_source_type.clone()),
            source_url: None,
            audio_path: Some(new.audio_path.clone()),
        },
    )?;
    link_transcript(&tx, &new.id, &transcript_id)?;
    if let Some(at) = new.created_at {
        tx.execute(
            "UPDATE recordings SET created_at = ?2 WHERE id = ?1",
            params![new.id, at],
        )?;
        tx.execute(
            "UPDATE transcripts SET created_at = ?2 WHERE id = ?1",
            params![transcript_id, at],
        )?;
    }

    tx.commit().map_err(|error| AppError::StorageError {
        code: StorageErrorCode::DatabaseError,
        message: format!("Failed to commit recording save: {error}"),
    })?;
    Ok(transcript_id)
}

#[allow(clippy::too_many_arguments)]
pub fn insert(
    conn: &Connection,
    id: &str,
    source: &str,
    device_id: Option<&str>,
    device_name: Option<&str>,
    audio_path: &str,
    system_audio_path: Option<&str>,
    duration_ms: i64,
    sample_rate: i64,
    channels: i64,
) -> Result<String, AppError> {
    let now = Utc::now().timestamp();

    conn.execute(
        "INSERT INTO recordings (id, source, device_id, device_name, audio_path, system_audio_path, duration_ms, sample_rate, channels, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
        params![id, source, device_id, device_name, audio_path, system_audio_path, duration_ms, sample_rate, channels, now],
    )
    .map_err(|e| AppError::StorageError {
        code: StorageErrorCode::DatabaseError,
        message: format!("Failed to insert recording: {}", e),
    })?;

    Ok(id.to_string())
}

pub fn link_transcript(
    conn: &Connection,
    recording_id: &str,
    transcript_id: &str,
) -> Result<(), AppError> {
    conn.execute(
        "UPDATE recordings SET transcript_id = ?2 WHERE id = ?1",
        params![recording_id, transcript_id],
    )
    .map_err(|e| AppError::StorageError {
        code: StorageErrorCode::DatabaseError,
        message: format!("Failed to link transcript to recording: {}", e),
    })?;
    Ok(())
}

pub fn get_by_id(conn: &Connection, id: &str) -> Result<Option<RecordingRow>, AppError> {
    let mut stmt = conn.prepare(
        "SELECT id, source, device_id, device_name, audio_path, system_audio_path, duration_ms, sample_rate, channels, transcript_id, created_at
         FROM recordings WHERE id = ?1"
    ).map_err(|e| AppError::StorageError {
        code: StorageErrorCode::DatabaseError,
        message: format!("Failed to prepare query: {}", e),
    })?;

    let result = stmt.query_row(params![id], |row| {
        Ok(RecordingRow {
            id: row.get(0)?,
            source: row.get(1)?,
            device_id: row.get(2)?,
            device_name: row.get(3)?,
            audio_path: row.get(4)?,
            system_audio_path: row.get(5)?,
            duration_ms: row.get(6)?,
            sample_rate: row.get(7)?,
            channels: row.get(8)?,
            transcript_id: row.get(9)?,
            created_at: row.get(10)?,
        })
    });

    match result {
        Ok(row) => Ok(Some(row)),
        Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
        Err(e) => Err(AppError::StorageError {
            code: StorageErrorCode::DatabaseError,
            message: format!("Failed to get recording: {}", e),
        }),
    }
}

pub fn list_recent(conn: &Connection, limit: u32) -> Result<Vec<RecordingRow>, AppError> {
    let mut stmt = conn.prepare(
        "SELECT id, source, device_id, device_name, audio_path, system_audio_path, duration_ms, sample_rate, channels, transcript_id, created_at
         FROM recordings ORDER BY created_at DESC LIMIT ?1"
    ).map_err(|e| AppError::StorageError {
        code: StorageErrorCode::DatabaseError,
        message: format!("Failed to prepare query: {}", e),
    })?;

    let rows = stmt
        .query_map(params![limit], |row| {
            Ok(RecordingRow {
                id: row.get(0)?,
                source: row.get(1)?,
                device_id: row.get(2)?,
                device_name: row.get(3)?,
                audio_path: row.get(4)?,
                system_audio_path: row.get(5)?,
                duration_ms: row.get(6)?,
                sample_rate: row.get(7)?,
                channels: row.get(8)?,
                transcript_id: row.get(9)?,
                created_at: row.get(10)?,
            })
        })
        .map_err(|e| AppError::StorageError {
            code: StorageErrorCode::DatabaseError,
            message: format!("Failed to list recordings: {}", e),
        })?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| AppError::StorageError {
            code: StorageErrorCode::DatabaseError,
            message: format!("Failed to collect recordings: {}", e),
        })?;

    Ok(rows)
}

pub fn update_duration(conn: &Connection, id: &str, duration_ms: i64) -> Result<(), AppError> {
    conn.execute(
        "UPDATE recordings SET duration_ms = ?2 WHERE id = ?1",
        params![id, duration_ms],
    )
    .map_err(|e| AppError::StorageError {
        code: StorageErrorCode::DatabaseError,
        message: format!("Failed to update recording duration: {}", e),
    })?;
    Ok(())
}

// Watch folder events

pub fn insert_watch_event(
    conn: &Connection,
    folder_path: &str,
    file_path: &str,
    file_name: &str,
) -> Result<String, AppError> {
    let id = Uuid::new_v4().to_string();
    let now = Utc::now().timestamp();

    conn.execute(
        "INSERT INTO watch_folder_events (id, folder_path, file_path, file_name, status, created_at)
         VALUES (?1, ?2, ?3, ?4, 'detected', ?5)",
        params![id, folder_path, file_path, file_name, now],
    )
    .map_err(|e| AppError::StorageError {
        code: StorageErrorCode::DatabaseError,
        message: format!("Failed to insert watch event: {}", e),
    })?;

    Ok(id)
}

/// Update a watch-folder event. The transcript may be gone by now (a failed job
/// removes its empty transcript); the link is then stored as NULL.
pub fn update_watch_event_status(
    conn: &Connection,
    id: &str,
    status: &str,
    transcript_id: Option<&str>,
    error_message: Option<&str>,
) -> Result<(), AppError> {
    let now = Utc::now().timestamp();
    conn.execute(
        "UPDATE watch_folder_events
         SET status = ?2,
             transcript_id = (SELECT id FROM transcripts WHERE id = ?3),
             error_message = ?4,
             processed_at = ?5
         WHERE id = ?1",
        params![id, status, transcript_id, error_message, now],
    )
    .map_err(|e| AppError::StorageError {
        code: StorageErrorCode::DatabaseError,
        message: format!("Failed to update watch event: {}", e),
    })?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::database::migrations;
    use rusqlite::Connection;

    fn test_db() -> Connection {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "foreign_keys", "ON").unwrap();
        migrations::run(&mut conn).unwrap();
        conn
    }

    #[test]
    fn test_insert_and_get_recording() {
        let conn = test_db();
        let id = insert(
            &conn,
            "rec-001",
            "mic",
            Some("dev1"),
            Some("Built-in Mic"),
            "/tmp/rec.wav",
            None,
            5000,
            16000,
            1,
        )
        .unwrap();
        assert_eq!(id, "rec-001");
        assert!(!id.is_empty());

        let rec = get_by_id(&conn, &id).unwrap().unwrap();
        assert_eq!(rec.source, "mic");
        assert_eq!(rec.device_id.as_deref(), Some("dev1"));
        assert_eq!(rec.duration_ms, 5000);
        assert_eq!(rec.sample_rate, 16000);
        assert!(rec.transcript_id.is_none());
    }

    #[test]
    fn test_link_transcript() {
        let conn = test_db();
        let rec_id = insert(
            &conn,
            "rec-link",
            "mic",
            None,
            None,
            "/tmp/rec.wav",
            None,
            1000,
            16000,
            1,
        )
        .unwrap();

        // Create a transcript to link
        let tid = crate::database::transcripts::insert(
            &conn,
            &crate::database::transcripts::NewTranscript {
                title: "Recording".into(),
                duration_ms: Some(1000),
                language: None,
                model_id: None,
                source_type: Some("mic".into()),
                source_url: None,
                audio_path: Some("/tmp/rec.wav".into()),
            },
        )
        .unwrap();

        link_transcript(&conn, &rec_id, &tid).unwrap();
        let rec = get_by_id(&conn, &rec_id).unwrap().unwrap();
        assert_eq!(rec.transcript_id.as_deref(), Some(tid.as_str()));
    }

    #[test]
    fn insert_with_transcript_stores_both_rows_or_none() {
        let mut conn = test_db();
        let mut new = NewRecording {
            id: "rec-1".into(),
            source: "both".into(),
            transcript_source_type: "meeting".into(),
            title: "Recording".into(),
            device_id: None,
            audio_path: "/tmp/a_mic.wav".into(),
            system_audio_path: Some("/tmp/a_system.wav".into()),
            duration_ms: 1000,
            sample_rate: 16000,
            channels: 1,
            created_at: None,
        };
        let transcript_id = insert_with_transcript(&mut conn, &new).unwrap();
        let row = get_by_id(&conn, "rec-1").unwrap().unwrap();
        assert_eq!(row.transcript_id, Some(transcript_id));

        new.id = "rec-2".into();
        new.transcript_source_type = "not a source".into();
        assert!(insert_with_transcript(&mut conn, &new).is_err());
        assert!(get_by_id(&conn, "rec-2").unwrap().is_none());
    }

    #[test]
    fn test_list_recent() {
        let conn = test_db();
        for i in 0..5 {
            insert(
                &conn,
                &format!("rec-{}", i),
                "mic",
                None,
                None,
                &format!("/tmp/rec{}.wav", i),
                None,
                1000,
                16000,
                1,
            )
            .unwrap();
        }
        let recs = list_recent(&conn, 3).unwrap();
        assert_eq!(recs.len(), 3);
    }

    #[test]
    fn test_update_duration() {
        let conn = test_db();
        let id = insert(
            &conn,
            "rec-dur",
            "mic",
            None,
            None,
            "/tmp/rec.wav",
            None,
            0,
            16000,
            1,
        )
        .unwrap();
        update_duration(&conn, &id, 30000).unwrap();
        let rec = get_by_id(&conn, &id).unwrap().unwrap();
        assert_eq!(rec.duration_ms, 30000);
    }

    #[test]
    fn test_watch_folder_events() {
        let conn = test_db();
        let id = insert_watch_event(&conn, "/watch", "/watch/test.mp3", "test.mp3").unwrap();
        assert!(!id.is_empty());

        let transcript_id = crate::database::transcripts::insert(
            &conn,
            &crate::database::transcripts::NewTranscript {
                title: "Watched file".into(),
                duration_ms: None,
                language: None,
                model_id: None,
                source_type: Some("file".into()),
                source_url: None,
                audio_path: Some("/watch/test.mp3".into()),
            },
        )
        .unwrap();

        update_watch_event_status(&conn, &id, "transcribed", Some(&transcript_id), None).unwrap();
    }

    #[test]
    fn watch_event_update_tolerates_missing_transcript() {
        let conn = test_db();
        let id = insert_watch_event(&conn, "/watch", "/watch/a.mp3", "a.mp3").unwrap();

        update_watch_event_status(&conn, &id, "failed", Some("gone"), Some("bad file")).unwrap();

        let row: (String, Option<String>, Option<String>) = conn
            .query_row(
                "SELECT status, transcript_id, error_message FROM watch_folder_events WHERE id = ?1",
                [&id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .unwrap();
        assert_eq!(row, ("failed".into(), None, Some("bad file".into())));
    }

    #[test]
    fn watch_event_update_keeps_existing_transcript() {
        let conn = test_db();
        let id = insert_watch_event(&conn, "/watch", "/watch/a.mp3", "a.mp3").unwrap();
        conn.execute(
            "INSERT INTO transcripts (id, title, created_at, updated_at) VALUES ('t1', 'A', 0, 0)",
            [],
        )
        .unwrap();

        update_watch_event_status(&conn, &id, "transcribed", Some("t1"), None).unwrap();

        let stored: Option<String> = conn
            .query_row(
                "SELECT transcript_id FROM watch_folder_events WHERE id = ?1",
                [&id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(stored.as_deref(), Some("t1"));
    }
}
