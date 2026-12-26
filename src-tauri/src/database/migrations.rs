use crate::error::{AppError, StorageErrorCode};
use rusqlite::Connection;

const MIGRATIONS: &[(&str, &str)] = &[
    (
        "V001",
        include_str!("../../migrations/V001__initial_schema.sql"),
    ),
    (
        "V002",
        include_str!("../../migrations/V002__fts5_search.sql"),
    ),
    (
        "V003",
        include_str!("../../migrations/V003__ai_templates.sql"),
    ),
    (
        "V004",
        include_str!("../../migrations/V004__integrations.sql"),
    ),
    (
        "V005",
        include_str!("../../migrations/V005__export_presets.sql"),
    ),
    (
        "V006",
        include_str!("../../migrations/V006__whisper_jobs.sql"),
    ),
    (
        "V007",
        include_str!("../../migrations/V007__acceleration_stats.sql"),
    ),
    (
        "V008",
        include_str!("../../migrations/V008__smart_folders.sql"),
    ),
    (
        "V009",
        include_str!("../../migrations/V009__segments_fts_population.sql"),
    ),
    (
        "V010",
        include_str!("../../migrations/V010__recordings.sql"),
    ),
    (
        "V011",
        include_str!("../../migrations/V011__recordings_system_audio_path.sql"),
    ),
    (
        "V012",
        include_str!("../../migrations/V012__dictation_history.sql"),
    ),
    (
        "V013",
        include_str!("../../migrations/V013__batch_jobs.sql"),
    ),
    (
        "V014",
        include_str!("../../migrations/V014__batch_job_timestamps.sql"),
    ),
    (
        "V015",
        include_str!("../../migrations/V015__batch_jobs_model.sql"),
    ),
    (
        "V016",
        include_str!("../../migrations/V016__api_keys_stub.sql"),
    ),
    (
        "V017",
        include_str!("../../migrations/V017__translations.sql"),
    ),
    (
        "V018",
        include_str!("../../migrations/V018__translation_models.sql"),
    ),
    (
        "V019",
        include_str!("../../migrations/V019__whisper_model_sha256.sql"),
    ),
    (
        "V020",
        include_str!("../../migrations/V020__transcript_acceleration_stats.sql"),
    ),
    (
        "V021",
        include_str!("../../migrations/V021__translation_invalidation.sql"),
    ),
];

pub fn run(conn: &mut Connection) -> Result<(), AppError> {
    apply(conn, MIGRATIONS)
}

/// Run the migrations up to and including `last_version`, to set up a database
/// as an older release left it.
#[cfg(test)]
pub(crate) fn run_up_to(conn: &mut Connection, last_version: &str) -> Result<(), AppError> {
    let last = MIGRATIONS
        .iter()
        .position(|(version, _)| *version == last_version)
        .unwrap_or_else(|| panic!("unknown migration {last_version}"));
    apply(conn, &MIGRATIONS[..=last])
}

fn apply(conn: &mut Connection, migrations: &[(&str, &str)]) -> Result<(), AppError> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS _migrations (
            version TEXT PRIMARY KEY,
            applied_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now'))
        )",
    )
    .map_err(|e| AppError::StorageError {
        code: StorageErrorCode::MigrationFailed,
        message: format!("Failed to create migrations table: {}", e),
    })?;

    for (version, sql) in migrations {
        let already_applied: bool = conn
            .query_row(
                "SELECT COUNT(*) > 0 FROM _migrations WHERE version = ?1",
                rusqlite::params![version],
                |row| row.get(0),
            )
            .unwrap_or(false);

        if !already_applied {
            tracing::info!("Applying migration {}", version);

            // Run migration and record it atomically in a single transaction
            let tx = conn.transaction().map_err(|e| AppError::StorageError {
                code: StorageErrorCode::MigrationFailed,
                message: format!("Failed to begin transaction for {}: {}", version, e),
            })?;

            tx.execute_batch(sql).map_err(|e| AppError::StorageError {
                code: StorageErrorCode::MigrationFailed,
                message: format!("Migration {} failed: {}", version, e),
            })?;

            tx.execute(
                "INSERT INTO _migrations (version) VALUES (?1)",
                rusqlite::params![version],
            )
            .map_err(|e| AppError::StorageError {
                code: StorageErrorCode::MigrationFailed,
                message: format!("Failed to record migration {}: {}", version, e),
            })?;

            tx.commit().map_err(|e| AppError::StorageError {
                code: StorageErrorCode::MigrationFailed,
                message: format!("Failed to commit migration {}: {}", version, e),
            })?;

            tracing::info!("Migration {} applied successfully", version);
        }
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::database::{segments, translations};

    /// A V020 database with two translated segments, as an upgrading user has.
    fn populated_v020() -> Connection {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "foreign_keys", "ON").unwrap();
        run_up_to(&mut conn, "V020").unwrap();
        conn.execute_batch(
            "INSERT INTO transcripts (id, title, created_at, updated_at) VALUES ('t', 'T', 0, 0);
             INSERT INTO segments (id, transcript_id, index_num, start_ms, end_ms, text)
             VALUES ('s1', 't', 0, 0, 1000, 'one'), ('s2', 't', 1, 1000, 2000, 'two');",
        )
        .unwrap();
        for (lang, one, two) in [("nld_Latn", "een", "twee"), ("deu_Latn", "eins", "zwei")] {
            translations::insert_batch(
                &conn,
                "t",
                lang,
                None,
                &[("s1".into(), one.into()), ("s2".into(), two.into())],
            )
            .unwrap();
        }
        conn
    }

    fn translated(conn: &Connection) -> Vec<String> {
        let mut stmt = conn
            .prepare("SELECT text FROM translations ORDER BY text")
            .unwrap();
        let rows = stmt.query_map([], |row| row.get(0)).unwrap();
        rows.collect::<Result<_, _>>().unwrap()
    }

    fn applied(conn: &Connection) -> Vec<String> {
        let mut stmt = conn
            .prepare("SELECT version FROM _migrations ORDER BY version")
            .unwrap();
        let rows = stmt.query_map([], |row| row.get(0)).unwrap();
        rows.collect::<Result<_, _>>().unwrap()
    }

    #[test]
    fn full_chain_applies_to_an_empty_database() {
        let mut conn = Connection::open_in_memory().unwrap();
        run(&mut conn).unwrap();
        run(&mut conn).unwrap(); // the next app start
        let versions = applied(&conn);
        assert_eq!(versions.len(), MIGRATIONS.len());
        assert_eq!(versions.last().map(String::as_str), Some("V021"));
    }

    #[test]
    fn v021_keeps_existing_segments_and_translations() {
        let mut conn = populated_v020();
        assert_eq!(applied(&conn).last().map(String::as_str), Some("V020"));
        run(&mut conn).unwrap();
        assert_eq!(applied(&conn).last().map(String::as_str), Some("V021"));
        assert_eq!(segments::get_by_transcript(&conn, "t").unwrap().len(), 2);
        assert_eq!(translated(&conn), ["een", "eins", "twee", "zwei"]);
    }

    #[test]
    fn translation_is_dropped_when_segment_text_changes() {
        let mut conn = populated_v020();
        run(&mut conn).unwrap();
        segments::update_text(&conn, "s1", "One").unwrap();
        assert_eq!(translated(&conn), ["twee", "zwei"]);
    }

    #[test]
    fn translation_survives_unrelated_segment_update() {
        let mut conn = populated_v020();
        run(&mut conn).unwrap();
        segments::update_text(&conn, "s1", "one").unwrap();
        conn.execute(
            "UPDATE segments SET index_num = 5, end_ms = 900, is_deleted = 1 WHERE id = 's1'",
            [],
        )
        .unwrap();
        assert_eq!(translated(&conn), ["een", "eins", "twee", "zwei"]);
    }
}
