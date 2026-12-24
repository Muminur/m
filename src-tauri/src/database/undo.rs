//! Segment edits and their undo/redo history.
//!
//! Every edit here runs in a transaction and is recorded only after it was
//! committed. Callers hold the database lock for the whole call, so the lock
//! order is always database first, history second.

use crate::database::segments::{self, SegmentRow};
use crate::error::{AppError, StorageErrorCode};
use rusqlite::{params, Connection, Params};
use std::collections::{HashMap, VecDeque};
use std::sync::{Mutex, MutexGuard, PoisonError};
use uuid::Uuid;

/// Undo steps kept per transcript. A group of edits counts as one step.
const MAX_UNDO_STACK: usize = 50;

#[derive(Debug, Clone)]
pub enum UndoOperation {
    UpdateText {
        segment_id: String,
        old_text: String,
        new_text: String,
    },
    DeleteSegment {
        segment_id: String,
    },
    MergeSegments {
        kept_id: String,
        removed_id: String,
        old_kept_text: String,
        merged_text: String,
        old_kept_end_ms: i64,
        new_kept_end_ms: i64,
    },
    SplitSegment {
        original_id: String,
        new_id: String,
        old_text: String,
        first_text: String,
        second_text: String,
        split_ms: i64,
        old_end_ms: i64,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Direction {
    Undo,
    Redo,
}

/// One undo step: the operations of one edit, or of one group of edits.
#[derive(Debug)]
struct Entry {
    /// When the entry reached its stack, to order entries across transcripts.
    seq: u64,
    group: Option<String>,
    operations: Vec<UndoOperation>,
}

#[derive(Debug, Default)]
struct Stacks {
    undo: VecDeque<Entry>,
    redo: VecDeque<Entry>,
}

impl Stacks {
    fn get(&self, direction: Direction) -> &VecDeque<Entry> {
        match direction {
            Direction::Undo => &self.undo,
            Direction::Redo => &self.redo,
        }
    }
}

#[derive(Debug, Default)]
struct History {
    by_transcript: HashMap<String, Stacks>,
    clock: u64,
    /// `clock` at the latest new edit in any transcript.
    last_edit: u64,
}

impl History {
    fn tick(&mut self) -> u64 {
        self.clock += 1;
        self.clock
    }

    /// The transcript whose newest entry is next in line. Without a scope that
    /// is the latest one overall, and any new edit ends the redo history.
    fn next(&self, direction: Direction, scope: Option<&str>) -> Option<String> {
        if let Some(id) = scope {
            let has_entry = !self.by_transcript.get(id)?.get(direction).is_empty();
            return has_entry.then(|| id.to_string());
        }
        self.by_transcript
            .iter()
            .filter_map(|(id, stacks)| Some((stacks.get(direction).back()?.seq, id)))
            .filter(|(seq, _)| direction == Direction::Undo || *seq > self.last_edit)
            .max()
            .map(|(_, id)| id.clone())
    }

    /// Take the newest entry off its stack. An applied one moves to the
    /// opposite stack; one that can no longer be applied is dropped.
    fn finish(&mut self, transcript_id: &str, direction: Direction, applied: bool) {
        let seq = self.tick();
        let Some(stacks) = self.by_transcript.get_mut(transcript_id) else {
            return;
        };
        let (from, to) = match direction {
            Direction::Undo => (&mut stacks.undo, &mut stacks.redo),
            Direction::Redo => (&mut stacks.redo, &mut stacks.undo),
        };
        if let Some(mut entry) = from.pop_back().filter(|_| applied) {
            entry.seq = seq;
            to.push_back(entry);
        }
    }
}

#[derive(Debug, Default)]
pub struct UndoManager {
    history: Mutex<History>,
}

impl UndoManager {
    pub fn new() -> Self {
        Self::default()
    }

    fn lock(&self) -> MutexGuard<'_, History> {
        self.history.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Record a new edit of a transcript, which ends that transcript's redo
    /// history. Edits with the same `group` become one step, unless a newer
    /// step already changed the same segment.
    pub fn push(&self, transcript_id: &str, operation: UndoOperation, group: Option<&str>) {
        let mut history = self.lock();
        let seq = history.tick();
        history.last_edit = seq;
        let stacks = history
            .by_transcript
            .entry(transcript_id.to_string())
            .or_default();
        stacks.redo.clear();

        if group.is_some() {
            for entry in stacks.undo.iter_mut().rev() {
                if entry.group.as_deref() == group {
                    entry.seq = seq;
                    entry.operations.push(operation);
                    return;
                }
                if entry.operations.iter().any(|op| op.overlaps(&operation)) {
                    break;
                }
            }
        }
        if stacks.undo.len() >= MAX_UNDO_STACK {
            stacks.undo.pop_front();
        }
        stacks.undo.push_back(Entry {
            seq,
            group: group.map(str::to_string),
            operations: vec![operation],
        });
    }

    /// Forget a transcript's history. Call this after its segments have been
    /// replaced as a whole, because the entries refer to the old rows.
    pub fn clear_transcript(&self, transcript_id: &str) {
        self.lock().by_transcript.remove(transcript_id);
    }

    pub fn can_undo(&self, transcript_id: Option<&str>) -> bool {
        self.lock().next(Direction::Undo, transcript_id).is_some()
    }

    pub fn can_redo(&self, transcript_id: Option<&str>) -> bool {
        self.lock().next(Direction::Redo, transcript_id).is_some()
    }
}

impl UndoOperation {
    /// The segments this operation changes.
    fn segment_ids(&self) -> [Option<&str>; 2] {
        match self {
            Self::UpdateText { segment_id, .. } | Self::DeleteSegment { segment_id } => {
                [Some(segment_id), None]
            }
            Self::MergeSegments {
                kept_id,
                removed_id,
                ..
            } => [Some(kept_id), Some(removed_id)],
            Self::SplitSegment {
                original_id,
                new_id,
                ..
            } => [Some(original_id), Some(new_id)],
        }
    }

    fn overlaps(&self, other: &Self) -> bool {
        let others = other.segment_ids();
        self.segment_ids()
            .iter()
            .flatten()
            .any(|id| others.contains(&Some(*id)))
    }

    /// Apply one direction of this operation. Returns false when a row it
    /// needs no longer exists; the caller then rolls back.
    fn apply(&self, conn: &Connection, direction: Direction) -> Result<bool, AppError> {
        let undo = direction == Direction::Undo;
        match self {
            Self::UpdateText {
                segment_id,
                old_text,
                new_text,
            } => set_text(conn, segment_id, if undo { old_text } else { new_text }),
            Self::DeleteSegment { segment_id } => set_deleted(conn, segment_id, !undo),
            Self::MergeSegments {
                kept_id,
                removed_id,
                old_kept_text,
                merged_text,
                old_kept_end_ms,
                new_kept_end_ms,
            } => {
                let (text, end_ms) = if undo {
                    (old_kept_text, old_kept_end_ms)
                } else {
                    (merged_text, new_kept_end_ms)
                };
                Ok(set_text_and_end(conn, kept_id, text, *end_ms)?
                    && set_deleted(conn, removed_id, !undo)?)
            }
            Self::SplitSegment {
                original_id,
                new_id,
                old_text,
                first_text,
                second_text,
                split_ms,
                old_end_ms,
            } => {
                // The second half stays in the table while it is undone, so
                // that a redo brings back the same row.
                shift_later_segments(conn, original_id, new_id, if undo { -1 } else { 1 })?;
                if undo {
                    return Ok(set_text_and_end(conn, original_id, old_text, *old_end_ms)?
                        && set_deleted(conn, new_id, true)?);
                }
                Ok(set_text_and_end(conn, original_id, first_text, *split_ms)?
                    && set_text(conn, new_id, second_text)?
                    && set_deleted(conn, new_id, false)?)
            }
        }
    }
}

// ─── Row updates ─────────────────────────────────────────────────────────────

fn update_row(conn: &Connection, sql: &str, params: impl Params) -> Result<bool, AppError> {
    conn.execute(sql, params)
        .map(|changed| changed > 0)
        .map_err(|e| AppError::StorageError {
            code: StorageErrorCode::DatabaseError,
            message: format!("Failed to update segment: {}", e),
        })
}

fn set_text(conn: &Connection, id: &str, text: &str) -> Result<bool, AppError> {
    update_row(
        conn,
        "UPDATE segments SET text = ?2 WHERE id = ?1",
        params![id, text],
    )
}

fn set_text_and_end(
    conn: &Connection,
    id: &str,
    text: &str,
    end_ms: i64,
) -> Result<bool, AppError> {
    update_row(
        conn,
        "UPDATE segments SET text = ?2, end_ms = ?3 WHERE id = ?1",
        params![id, text, end_ms],
    )
}

fn set_deleted(conn: &Connection, id: &str, deleted: bool) -> Result<bool, AppError> {
    update_row(
        conn,
        "UPDATE segments SET is_deleted = ?2 WHERE id = ?1",
        params![id, deleted],
    )
}

/// Make room after `original_id` for the second half of a split, or close the
/// gap again. Deleted rows move along, so undoing their deletion puts them back
/// in the right place.
fn shift_later_segments(
    conn: &Connection,
    original_id: &str,
    new_id: &str,
    by: i64,
) -> Result<(), AppError> {
    update_row(
        conn,
        "UPDATE segments SET index_num = index_num + ?3
         WHERE id <> ?2
           AND transcript_id = (SELECT transcript_id FROM segments WHERE id = ?1)
           AND index_num > (SELECT index_num FROM segments WHERE id = ?1)",
        params![original_id, new_id, by],
    )?;
    Ok(())
}

// ─── Edits ───────────────────────────────────────────────────────────────────

fn invalid_edit(message: impl Into<String>) -> AppError {
    AppError::StorageError {
        code: StorageErrorCode::DatabaseError,
        message: message.into(),
    }
}

/// Load a segment that is about to be edited.
fn visible_segment(conn: &Connection, segment_id: &str) -> Result<SegmentRow, AppError> {
    let segment = segments::get_by_id(conn, segment_id)?;
    if segment.is_deleted {
        return Err(invalid_edit(format!(
            "Segment '{segment_id}' has been deleted"
        )));
    }
    Ok(segment)
}

/// Apply a new edit in one transaction and record it.
fn perform(
    conn: &mut Connection,
    undo_mgr: &UndoManager,
    transcript_id: &str,
    operation: UndoOperation,
) -> Result<(), AppError> {
    let tx = conn.transaction()?;
    if !operation.apply(&tx, Direction::Redo)? {
        return Err(invalid_edit("Segment not found"));
    }
    tx.commit()?;
    undo_mgr.push(transcript_id, operation, None);
    Ok(())
}

/// Change a segment's text. Edits that share a `group` are undone together.
pub fn edit_text(
    conn: &mut Connection,
    undo_mgr: &UndoManager,
    segment_id: &str,
    text: &str,
    group: Option<&str>,
) -> Result<(), AppError> {
    let segment = visible_segment(conn, segment_id)?;
    if segment.text == text {
        return Ok(());
    }
    segments::update_text(conn, segment_id, text)?;
    undo_mgr.push(
        &segment.transcript_id,
        UndoOperation::UpdateText {
            segment_id: segment.id,
            old_text: segment.text,
            new_text: text.to_string(),
        },
        group,
    );
    Ok(())
}

pub fn delete_segment(
    conn: &mut Connection,
    undo_mgr: &UndoManager,
    segment_id: &str,
) -> Result<(), AppError> {
    let segment = visible_segment(conn, segment_id)?;
    perform(
        conn,
        undo_mgr,
        &segment.transcript_id,
        UndoOperation::DeleteSegment {
            segment_id: segment.id,
        },
    )
}

pub fn merge_segments(
    conn: &mut Connection,
    undo_mgr: &UndoManager,
    kept_id: &str,
    removed_id: &str,
) -> Result<(), AppError> {
    let kept = visible_segment(conn, kept_id)?;
    let removed = visible_segment(conn, removed_id)?;
    if kept.id == removed.id || kept.transcript_id != removed.transcript_id {
        return Err(invalid_edit(
            "Only two different segments of the same transcript can be merged",
        ));
    }
    let merged_text = format!("{} {}", kept.text.trim(), removed.text.trim());
    perform(
        conn,
        undo_mgr,
        &kept.transcript_id,
        UndoOperation::MergeSegments {
            kept_id: kept.id,
            removed_id: removed.id,
            old_kept_text: kept.text,
            merged_text,
            old_kept_end_ms: kept.end_ms,
            new_kept_end_ms: removed.end_ms,
        },
    )
}

/// Split a segment in two and return the id of the second half.
pub fn split_segment(
    conn: &mut Connection,
    undo_mgr: &UndoManager,
    segment_id: &str,
    split_pos: usize,
    split_ms: i64,
) -> Result<String, AppError> {
    let segment = visible_segment(conn, segment_id)?;
    let (first_text, second_text) = split_text(&segment.text, split_pos)
        .ok_or_else(|| invalid_edit("The split position must be inside the text"))?;
    if !(segment.start_ms..=segment.end_ms).contains(&split_ms) {
        return Err(invalid_edit("The split time must be inside the segment"));
    }

    let new_id = Uuid::new_v4().to_string();
    let operation = UndoOperation::SplitSegment {
        original_id: segment.id,
        new_id: new_id.clone(),
        old_text: segment.text,
        first_text,
        second_text: second_text.clone(),
        split_ms,
        old_end_ms: segment.end_ms,
    };
    let tx = conn.transaction()?;
    tx.execute(
        "INSERT INTO segments (id, transcript_id, index_num, start_ms, end_ms, text, speaker_id, confidence, is_deleted)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 1)",
        params![
            new_id,
            segment.transcript_id,
            segment.index_num + 1,
            split_ms,
            segment.end_ms,
            second_text,
            segment.speaker_id,
            segment.confidence,
        ],
    )?;
    if !operation.apply(&tx, Direction::Redo)? {
        return Err(invalid_edit("Segment not found"));
    }
    tx.commit()?;
    undo_mgr.push(&segment.transcript_id, operation, None);
    Ok(new_id)
}

/// Split text at a UTF-16 offset, the unit JavaScript uses for a caret. `None`
/// when the offset is inside a character or leaves one half blank.
fn split_text(text: &str, utf16_pos: usize) -> Option<(String, String)> {
    let mut units = 0;
    let (at, _) = text.char_indices().find(|(_, character)| {
        let here = units;
        units += character.len_utf16();
        here == utf16_pos
    })?;
    let (first, second) = (text[..at].trim(), text[at..].trim());
    (!first.is_empty() && !second.is_empty()).then(|| (first.to_string(), second.to_string()))
}

// ─── Undo and redo ───────────────────────────────────────────────────────────

/// Undo the newest step of a transcript, or of any transcript without a scope.
/// Returns false when there was nothing to undo or the step's rows are gone.
/// After an error the step stays in the history and can be tried again.
pub fn undo(
    conn: &mut Connection,
    undo_mgr: &UndoManager,
    transcript_id: Option<&str>,
) -> Result<bool, AppError> {
    step(conn, undo_mgr, transcript_id, Direction::Undo)
}

/// Redo the newest undone step. Same rules as [`undo`].
pub fn redo(
    conn: &mut Connection,
    undo_mgr: &UndoManager,
    transcript_id: Option<&str>,
) -> Result<bool, AppError> {
    step(conn, undo_mgr, transcript_id, Direction::Redo)
}

fn step(
    conn: &mut Connection,
    undo_mgr: &UndoManager,
    scope: Option<&str>,
    direction: Direction,
) -> Result<bool, AppError> {
    let mut history = undo_mgr.lock();
    let Some(transcript_id) = history.next(direction, scope) else {
        return Ok(false);
    };
    let Some(entry) = history
        .by_transcript
        .get(&transcript_id)
        .and_then(|stacks| stacks.get(direction).back())
    else {
        return Ok(false);
    };

    let applied = apply_entry(conn, entry, direction)?;
    history.finish(&transcript_id, direction, applied);
    Ok(applied)
}

/// Apply all operations of an entry in one transaction, or none of them.
fn apply_entry(
    conn: &mut Connection,
    entry: &Entry,
    direction: Direction,
) -> Result<bool, AppError> {
    let tx = conn.transaction()?;
    let mut operations: Vec<&UndoOperation> = entry.operations.iter().collect();
    if direction == Direction::Undo {
        operations.reverse();
    }
    for operation in operations {
        if !operation.apply(&tx, direction)? {
            return Ok(false); // dropping the transaction rolls it back
        }
    }
    tx.commit()?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::database::{migrations, transcripts};
    use crate::transcription::engine::SegmentResult;

    fn text_edit(segment_id: &str) -> UndoOperation {
        UndoOperation::UpdateText {
            segment_id: segment_id.into(),
            old_text: "old".into(),
            new_text: "new".into(),
        }
    }

    #[test]
    fn test_push_and_pop_undo() {
        let mgr = UndoManager::new();
        mgr.push("t", text_edit("s1"), None);
        assert!(mgr.can_undo(None));
        mgr.lock().finish("t", Direction::Undo, true);
        assert!(!mgr.can_undo(None));
        assert!(mgr.can_redo(None));
    }

    #[test]
    fn test_redo_cleared_on_new_push() {
        let mgr = UndoManager::new();
        mgr.push("t", text_edit("s1"), None);
        mgr.lock().finish("t", Direction::Undo, true);
        assert!(mgr.can_redo(None));

        mgr.push("t", text_edit("s2"), None);
        assert!(!mgr.can_redo(None));
        assert!(!mgr.can_redo(Some("t")));
    }

    #[test]
    fn test_max_stack_size() {
        let mgr = UndoManager::new();
        for i in 0..60 {
            mgr.push("t", text_edit(&format!("s{i}")), None);
        }
        assert_eq!(mgr.lock().by_transcript["t"].undo.len(), MAX_UNDO_STACK);
    }

    // ── Edits and history on a real database ──────────────────────────────────

    fn test_db() -> Connection {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "foreign_keys", "ON").unwrap();
        migrations::run(&mut conn).unwrap();
        conn
    }

    /// A transcript with one segment per text, one second each.
    fn add_transcript(conn: &Connection, texts: &[&str]) -> (String, Vec<String>) {
        let transcript_id = transcripts::insert(
            conn,
            &transcripts::NewTranscript {
                title: "T".into(),
                duration_ms: None,
                language: None,
                model_id: None,
                source_type: None,
                source_url: None,
                audio_path: None,
            },
        )
        .unwrap();
        let rows: Vec<SegmentResult> = texts
            .iter()
            .enumerate()
            .map(|(index, text)| SegmentResult {
                index,
                start_ms: index as i64 * 1000,
                end_ms: (index as i64 + 1) * 1000,
                text: text.to_string(),
                confidence: 0.9,
            })
            .collect();
        let ids = segments::insert_batch(conn, &transcript_id, &rows).unwrap();
        (transcript_id, ids)
    }

    fn texts(conn: &Connection, transcript_id: &str) -> Vec<String> {
        segments::get_by_transcript(conn, transcript_id)
            .unwrap()
            .into_iter()
            .map(|segment| segment.text)
            .collect()
    }

    /// (text, index, start, end) of every visible segment, in reading order.
    fn layout(conn: &Connection, transcript_id: &str) -> Vec<(String, i64, i64, i64)> {
        segments::get_by_transcript(conn, transcript_id)
            .unwrap()
            .into_iter()
            .map(|s| (s.text, s.index_num, s.start_ms, s.end_ms))
            .collect()
    }

    #[test]
    fn update_segment_pushes_undo() {
        let mut conn = test_db();
        let mgr = UndoManager::new();
        let (tid, ids) = add_transcript(&conn, &["old"]);

        edit_text(&mut conn, &mgr, &ids[0], "new", None).unwrap();
        assert!(mgr.can_undo(Some(&tid)));
        assert!(undo(&mut conn, &mgr, Some(&tid)).unwrap());
        assert_eq!(texts(&conn, &tid), ["old"]);
        assert!(redo(&mut conn, &mgr, Some(&tid)).unwrap());
        assert_eq!(texts(&conn, &tid), ["new"]);
    }

    #[test]
    fn unchanged_or_failed_edit_leaves_no_history() {
        let mut conn = test_db();
        let mgr = UndoManager::new();
        let (tid, ids) = add_transcript(&conn, &["same"]);

        edit_text(&mut conn, &mgr, &ids[0], "same", None).unwrap();
        edit_text(&mut conn, &mgr, "missing", "x", None).unwrap_err();
        assert!(!mgr.can_undo(Some(&tid)));
        assert!(!mgr.can_undo(None));
    }

    #[test]
    fn undo_is_scoped_to_transcript() {
        let mut conn = test_db();
        let mgr = UndoManager::new();
        let (a, a_ids) = add_transcript(&conn, &["a"]);
        let (b, b_ids) = add_transcript(&conn, &["b"]);
        edit_text(&mut conn, &mgr, &a_ids[0], "a2", None).unwrap();
        edit_text(&mut conn, &mgr, &b_ids[0], "b2", None).unwrap();

        assert!(undo(&mut conn, &mgr, Some(&a)).unwrap());
        assert_eq!(texts(&conn, &a), ["a"]);
        assert_eq!(texts(&conn, &b), ["b2"]);
        assert!(!mgr.can_undo(Some(&a)));
        assert!(!undo(&mut conn, &mgr, Some(&a)).unwrap());
        assert!(mgr.can_undo(Some(&b)));

        // A new edit in B does not take away A's redo.
        edit_text(&mut conn, &mgr, &b_ids[0], "b3", None).unwrap();
        assert!(redo(&mut conn, &mgr, Some(&a)).unwrap());
        assert_eq!(texts(&conn, &a), ["a2"]);
    }

    #[test]
    fn unscoped_undo_follows_the_global_order() {
        let mut conn = test_db();
        let mgr = UndoManager::new();
        let (a, a_ids) = add_transcript(&conn, &["a"]);
        let (b, b_ids) = add_transcript(&conn, &["b"]);
        edit_text(&mut conn, &mgr, &a_ids[0], "a2", None).unwrap();
        edit_text(&mut conn, &mgr, &b_ids[0], "b2", None).unwrap();

        assert!(undo(&mut conn, &mgr, None).unwrap());
        assert_eq!(texts(&conn, &b), ["b"]);
        assert_eq!(texts(&conn, &a), ["a2"]);
        assert!(undo(&mut conn, &mgr, None).unwrap());
        assert_eq!(texts(&conn, &a), ["a"]);
        assert!(!undo(&mut conn, &mgr, None).unwrap());

        assert!(redo(&mut conn, &mgr, None).unwrap());
        assert_eq!(texts(&conn, &a), ["a2"]);
        assert_eq!(texts(&conn, &b), ["b"]);

        // As before: any new edit ends the unscoped redo history.
        edit_text(&mut conn, &mgr, &a_ids[0], "a3", None).unwrap();
        assert!(!mgr.can_redo(None));
        assert!(!redo(&mut conn, &mgr, None).unwrap());
        assert!(mgr.can_redo(Some(&b)));
    }

    #[test]
    fn undo_of_missing_row_discards_entry() {
        let mut conn = test_db();
        let mgr = UndoManager::new();
        let (tid, ids) = add_transcript(&conn, &["one", "two"]);
        edit_text(&mut conn, &mgr, &ids[0], "one!", None).unwrap();
        delete_segment(&mut conn, &mgr, &ids[1]).unwrap();
        conn.execute("DELETE FROM segments WHERE id = ?1", [&ids[1]])
            .unwrap();

        assert!(!undo(&mut conn, &mgr, Some(&tid)).unwrap());
        assert!(!mgr.can_redo(Some(&tid)));
        assert!(undo(&mut conn, &mgr, Some(&tid)).unwrap());
        assert_eq!(texts(&conn, &tid), ["one"]);
    }

    #[test]
    fn undo_survives_transient_failure() {
        let mut conn = test_db();
        let mgr = UndoManager::new();
        let (tid, ids) = add_transcript(&conn, &["one", "two"]);
        merge_segments(&mut conn, &mgr, &ids[0], &ids[1]).unwrap();
        // Fails in the second statement of the undo.
        let fail = "CREATE TEMP TRIGGER fail BEFORE UPDATE OF is_deleted ON main.segments
             BEGIN SELECT RAISE(FAIL, 'disk full'); END;";

        conn.execute_batch(fail).unwrap();
        undo(&mut conn, &mgr, Some(&tid)).unwrap_err();
        assert_eq!(texts(&conn, &tid), ["one two"], "nothing half applied");
        conn.execute_batch("DROP TRIGGER fail").unwrap();
        assert!(undo(&mut conn, &mgr, Some(&tid)).unwrap());
        assert_eq!(texts(&conn, &tid), ["one", "two"]);

        conn.execute_batch(fail).unwrap();
        redo(&mut conn, &mgr, Some(&tid)).unwrap_err();
        assert_eq!(texts(&conn, &tid), ["one", "two"], "nothing half applied");
        conn.execute_batch("DROP TRIGGER fail").unwrap();
        assert!(redo(&mut conn, &mgr, Some(&tid)).unwrap());
        assert_eq!(texts(&conn, &tid), ["one two"]);
    }

    #[test]
    fn redo_keeps_remaining_redo_history() {
        let mut conn = test_db();
        let mgr = UndoManager::new();
        let (tid, ids) = add_transcript(&conn, &["0"]);
        for text in ["1", "2", "3"] {
            edit_text(&mut conn, &mgr, &ids[0], text, None).unwrap();
        }
        for _ in 0..3 {
            assert!(undo(&mut conn, &mgr, Some(&tid)).unwrap());
        }
        for expected in ["1", "2", "3"] {
            assert!(redo(&mut conn, &mgr, Some(&tid)).unwrap());
            assert_eq!(texts(&conn, &tid), [expected]);
        }
        assert!(!redo(&mut conn, &mgr, Some(&tid)).unwrap());
    }

    #[test]
    fn grouped_edits_undo_together() {
        let mut conn = test_db();
        let mgr = UndoManager::new();
        let (tid, ids) = add_transcript(&conn, &["a", "b", "c"]);
        edit_text(&mut conn, &mgr, &ids[0], "first", None).unwrap();
        for id in &ids {
            edit_text(&mut conn, &mgr, id, "x", Some("g1")).unwrap();
        }

        assert!(undo(&mut conn, &mgr, Some(&tid)).unwrap());
        assert_eq!(texts(&conn, &tid), ["first", "b", "c"]);
        assert!(redo(&mut conn, &mgr, Some(&tid)).unwrap());
        assert_eq!(texts(&conn, &tid), ["x", "x", "x"]);

        // The whole group is one transaction: one failing row undoes nothing.
        conn.execute_batch(&format!(
            "CREATE TEMP TRIGGER fail BEFORE UPDATE OF text ON main.segments
             WHEN old.id = '{}' BEGIN SELECT RAISE(FAIL, 'disk full'); END;",
            ids[0]
        ))
        .unwrap();
        undo(&mut conn, &mgr, Some(&tid)).unwrap_err();
        assert_eq!(texts(&conn, &tid), ["x", "x", "x"]);
    }

    #[test]
    fn a_group_counts_once_against_the_limit() {
        let mut conn = test_db();
        let mgr = UndoManager::new();
        let (tid, ids) = add_transcript(&conn, &["start"]);
        edit_text(&mut conn, &mgr, &ids[0], "before", None).unwrap();
        for i in 0..MAX_UNDO_STACK + 10 {
            edit_text(&mut conn, &mgr, &ids[0], &format!("g{i}"), Some("g")).unwrap();
        }
        assert!(undo(&mut conn, &mgr, Some(&tid)).unwrap());
        assert_eq!(texts(&conn, &tid), ["before"]);
        assert!(undo(&mut conn, &mgr, Some(&tid)).unwrap());
        assert_eq!(texts(&conn, &tid), ["start"]);
    }

    #[test]
    fn group_interrupted_by_another_edit() {
        let mut conn = test_db();
        let mgr = UndoManager::new();
        let (tid, ids) = add_transcript(&conn, &["a", "b", "c"]);
        edit_text(&mut conn, &mgr, &ids[0], "x", Some("g")).unwrap();
        edit_text(&mut conn, &mgr, &ids[1], "typed", None).unwrap();
        // Joins the group: nothing newer touched this segment.
        edit_text(&mut conn, &mgr, &ids[2], "x", Some("g")).unwrap();
        // Must stay newer than the typed edit it is based on.
        edit_text(&mut conn, &mgr, &ids[1], "x", Some("g")).unwrap();

        assert!(undo(&mut conn, &mgr, Some(&tid)).unwrap());
        assert_eq!(texts(&conn, &tid), ["x", "typed", "x"]);
        assert!(undo(&mut conn, &mgr, Some(&tid)).unwrap());
        assert_eq!(texts(&conn, &tid), ["x", "b", "x"]);
        assert!(undo(&mut conn, &mgr, Some(&tid)).unwrap());
        assert_eq!(texts(&conn, &tid), ["a", "b", "c"]);
    }

    #[test]
    fn clearing_a_transcript_keeps_the_others() {
        let mut conn = test_db();
        let mgr = UndoManager::new();
        let (a, a_ids) = add_transcript(&conn, &["a"]);
        let (b, b_ids) = add_transcript(&conn, &["b"]);
        for text in ["1", "2"] {
            edit_text(&mut conn, &mgr, &a_ids[0], text, None).unwrap();
        }
        undo(&mut conn, &mgr, Some(&a)).unwrap();
        edit_text(&mut conn, &mgr, &b_ids[0], "b2", None).unwrap();

        mgr.clear_transcript(&a);
        assert!(!mgr.can_undo(Some(&a)) && !mgr.can_redo(Some(&a)));
        assert!(mgr.can_undo(Some(&b)));
    }

    #[test]
    fn delete_undo_and_redo() {
        let mut conn = test_db();
        let mgr = UndoManager::new();
        let (tid, ids) = add_transcript(&conn, &["a", "b"]);
        delete_segment(&mut conn, &mgr, &ids[0]).unwrap();
        assert_eq!(texts(&conn, &tid), ["b"]);
        assert!(undo(&mut conn, &mgr, Some(&tid)).unwrap());
        assert_eq!(texts(&conn, &tid), ["a", "b"]);
        assert!(redo(&mut conn, &mgr, Some(&tid)).unwrap());
        assert_eq!(texts(&conn, &tid), ["b"]);
        // A second delete of the same row must not leave a bogus entry.
        delete_segment(&mut conn, &mgr, &ids[0]).unwrap_err();
    }

    // ── Split ─────────────────────────────────────────────────────────────────

    #[test]
    fn split_keeps_segment_order() {
        let mut conn = test_db();
        let mgr = UndoManager::new();
        let (tid, ids) = add_transcript(&conn, &["hello world", "b", "c"]);
        let before = layout(&conn, &tid);

        split_segment(&mut conn, &mgr, &ids[0], 5, 400).unwrap();
        let split = [
            ("hello".to_string(), 0, 0, 400),
            ("world".to_string(), 1, 400, 1000),
            ("b".to_string(), 2, 1000, 2000),
            ("c".to_string(), 3, 2000, 3000),
        ];
        assert_eq!(layout(&conn, &tid), split);

        assert!(undo(&mut conn, &mgr, Some(&tid)).unwrap());
        assert_eq!(layout(&conn, &tid), before);
        assert!(redo(&mut conn, &mgr, Some(&tid)).unwrap());
        assert_eq!(layout(&conn, &tid), split);
    }

    #[test]
    fn redo_split_restores_second_half() {
        let mut conn = test_db();
        let mgr = UndoManager::new();
        let (tid, ids) = add_transcript(&conn, &["hello world"]);
        let new_id = split_segment(&mut conn, &mgr, &ids[0], 5, 400).unwrap();
        edit_text(&mut conn, &mgr, &new_id, "there", None).unwrap();

        for _ in 0..2 {
            assert!(undo(&mut conn, &mgr, Some(&tid)).unwrap());
            assert_eq!(texts(&conn, &tid), ["hello", "world"]);
            assert!(undo(&mut conn, &mgr, Some(&tid)).unwrap());
            assert_eq!(texts(&conn, &tid), ["hello world"]);
            assert!(redo(&mut conn, &mgr, Some(&tid)).unwrap());
            assert_eq!(texts(&conn, &tid), ["hello", "world"]);
            assert!(redo(&mut conn, &mgr, Some(&tid)).unwrap());
            assert_eq!(texts(&conn, &tid), ["hello", "there"]);
        }
    }

    #[test]
    fn split_position_is_a_utf16_offset() {
        let mut conn = test_db();
        let mgr = UndoManager::new();
        // "😀" is one character but two UTF-16 units, as JavaScript counts.
        let (tid, ids) = add_transcript(&conn, &["😀abc"]);
        split_segment(&mut conn, &mgr, &ids[0], 3, 500).unwrap();
        assert_eq!(texts(&conn, &tid), ["😀a", "bc"]);
    }

    #[test]
    fn split_rejects_a_position_outside_the_text() {
        let mut conn = test_db();
        let mgr = UndoManager::new();
        let (tid, ids) = add_transcript(&conn, &["😀 ok ", "b"]);
        let before = layout(&conn, &tid);
        // Start, inside the emoji, only blanks left, end, past the end.
        for position in [0, 1, 5, 6, 99] {
            split_segment(&mut conn, &mgr, &ids[0], position, 500).unwrap_err();
        }
        for time in [-1, 1001] {
            split_segment(&mut conn, &mgr, &ids[0], 3, time).unwrap_err();
        }
        assert_eq!(layout(&conn, &tid), before);
        assert!(!mgr.can_undo(None));
    }
}
