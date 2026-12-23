use super::{CheckpointRecord, EventStore, StorageMode, StoreResult};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde_json::Value;
use sha2::{Digest, Sha256};

const SEED_ATTEMPT_KEY: &str = "seed_attempt";

impl EventStore {
    /// Remembers the state that a copy is about to send, because the server accepts only an
    /// identical copy again when its answer is lost. `None` forgets it.
    pub fn set_seed_attempt(&self, attempt: Option<&CheckpointRecord>) -> StoreResult<()> {
        let connection = self.connection()?;
        match attempt {
            Some(attempt) => connection.execute(
                "INSERT INTO app_configuration(key, value) VALUES (?1, ?2)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                params![
                    SEED_ATTEMPT_KEY,
                    serde_json::to_string(attempt).expect("checkpoint serializes")
                ],
            )?,
            None => connection.execute(
                "DELETE FROM app_configuration WHERE key = ?1",
                [SEED_ATTEMPT_KEY],
            )?,
        };
        Ok(())
    }

    /// The remembered copy, while every event after it is still in the outbox. Otherwise
    /// settling it would leave out events that only another server has accepted.
    pub fn seed_attempt(&self, outline_id: &str) -> StoreResult<Option<CheckpointRecord>> {
        let connection = self.connection()?;
        let stored: Option<String> = connection
            .query_row(
                "SELECT value FROM app_configuration WHERE key = ?1",
                [SEED_ATTEMPT_KEY],
                |row| row.get(0),
            )
            .optional()?;
        let Some(attempt) = stored
            .and_then(|json| serde_json::from_str::<CheckpointRecord>(&json).ok())
            .filter(|attempt| {
                attempt.outline_id == outline_id
                    && Self::checkpoint_hash(&attempt.state_json) == attempt.integrity_hash
            })
        else {
            return Ok(None);
        };
        let accepted_later: bool = connection.query_row(
            "SELECT EXISTS (
               SELECT 1 FROM outline_events
               WHERE outline_id = ?1 AND local_sequence > ?2 AND status = 'accepted')",
            params![outline_id, attempt.local_sequence],
            |row| row.get(0),
        )?;
        Ok((!accepted_later).then_some(attempt))
    }

    /// Makes `checkpoint` the start of a new server history.
    ///
    /// It settles only the events that the checkpoint contains: later edits stay in the
    /// outbox. The server numbers its events from the checkpoint, so revisions from a
    /// previous server are forgotten.
    pub fn mark_seeded(
        &self,
        outline_id: &str,
        checkpoint: &CheckpointRecord,
    ) -> StoreResult<()> {
        let mut connection = self.connection()?;
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        transaction.execute(
            "UPDATE outline_events SET status = 'accepted'
             WHERE outline_id = ?1 AND status = 'pending' AND superseded_by IS NULL
               AND local_sequence <= ?2",
            params![outline_id, checkpoint.local_sequence],
        )?;
        transaction.execute(
            "UPDATE outline_events SET server_revision = NULL
             WHERE outline_id = ?1 AND server_revision IS NOT NULL",
            params![outline_id],
        )?;
        transaction.execute(
            "UPDATE outline_checkpoints SET server_revision = ?2 WHERE outline_id = ?1",
            params![outline_id, checkpoint.server_revision],
        )?;
        transaction.execute(
            "INSERT INTO outline_sync_state(outline_id, last_acked_revision, last_pulled_revision)
             VALUES (?1, ?2, ?2)
             ON CONFLICT(outline_id) DO UPDATE SET
               last_acked_revision = excluded.last_acked_revision,
               last_pulled_revision = excluded.last_pulled_revision,
               updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')",
            params![outline_id, checkpoint.server_revision],
        )?;
        transaction.execute(
            "INSERT OR REPLACE INTO outline_checkpoints
             (id, outline_id, document_version, schema_epoch, local_sequence, server_revision,
              state_json, integrity_hash, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            params![
                checkpoint.id,
                checkpoint.outline_id,
                checkpoint.document_version,
                checkpoint.schema_epoch,
                checkpoint.local_sequence,
                checkpoint.server_revision,
                checkpoint.state_json,
                checkpoint.integrity_hash,
                checkpoint.created_at,
            ],
        )?;
        transaction.execute(
            "DELETE FROM app_configuration WHERE key = ?1",
            [SEED_ATTEMPT_KEY],
        )?;
        transaction.commit()?;
        Ok(())
    }

    /// Matches a checkpoint that contains an edit which was rebased after the checkpoint was
    /// saved. The replacement would apply the edit a second time.
    const CONTAINS_REBASED_EDIT: &'static str = "EXISTS (
        SELECT 1 FROM outline_events original
        JOIN outline_events replacement ON replacement.id = original.superseded_by
        WHERE original.outline_id = outline_checkpoints.outline_id
          AND original.local_sequence <= outline_checkpoints.local_sequence
          AND replacement.local_sequence > outline_checkpoints.local_sequence)";

    /// Matches a checkpoint that contains an edit the server has not accepted. Local mode
    /// saves these, but the outbox cannot be rebased from one.
    const CONTAINS_UNSENT_EDIT: &'static str = "EXISTS (
        SELECT 1 FROM outline_events unsent
        WHERE unsent.outline_id = outline_checkpoints.outline_id
          AND unsent.status = 'pending' AND unsent.superseded_by IS NULL
          AND unsent.local_sequence <= outline_checkpoints.local_sequence)";

    pub const CHECKPOINT_RETENTION: i64 = 8;

    pub fn save_checkpoint(&self, checkpoint: &CheckpointRecord) -> StoreResult<()> {
        let connection = self.connection()?;
        connection.execute(
            "INSERT OR REPLACE INTO outline_checkpoints
             (id, outline_id, document_version, schema_epoch, local_sequence, server_revision,
              state_json, integrity_hash, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            params![
                checkpoint.id,
                checkpoint.outline_id,
                checkpoint.document_version,
                checkpoint.schema_epoch,
                checkpoint.local_sequence,
                checkpoint.server_revision,
                checkpoint.state_json,
                checkpoint.integrity_hash,
                checkpoint.created_at
            ],
        )?;
        // The newest checkpoint without unsent edits is kept however old it gets: it is the
        // only one that server mode can synchronize from.
        let (rebased, unsent) = (Self::CONTAINS_REBASED_EDIT, Self::CONTAINS_UNSENT_EDIT);
        connection.execute(
            &format!(
                "DELETE FROM outline_checkpoints
                 WHERE outline_id = ?1 AND document_version = ?2 AND schema_epoch = ?3
                   AND id NOT IN (
                     SELECT id FROM outline_checkpoints
                     WHERE outline_id = ?1 AND document_version = ?2 AND schema_epoch = ?3
                     ORDER BY local_sequence DESC, julianday(created_at) DESC, created_at DESC
                     LIMIT ?4
                   )
                   AND id NOT IN (
                     SELECT id FROM outline_checkpoints
                     WHERE outline_id = ?1 AND document_version = ?2 AND schema_epoch = ?3
                       AND NOT {rebased} AND NOT {unsent}
                     ORDER BY local_sequence DESC, julianday(created_at) DESC, created_at DESC
                     LIMIT 1
                   )"
            ),
            params![
                checkpoint.outline_id,
                checkpoint.document_version,
                checkpoint.schema_epoch,
                Self::CHECKPOINT_RETENTION
            ],
        )?;
        Ok(())
    }

    pub fn checkpoint_count(&self, outline_id: &str) -> StoreResult<i64> {
        let connection = self.connection()?;
        let count = connection.query_row(
            "SELECT count(*) FROM outline_checkpoints WHERE outline_id = ?1",
            params![outline_id],
            |row| row.get(0),
        )?;
        Ok(count)
    }

    pub fn latest_compatible_checkpoint(
        &self,
        outline_id: &str,
        document_version: i64,
        schema_epoch: i64,
    ) -> StoreResult<Option<CheckpointRecord>> {
        let server_mode = self.storage_mode()? == StorageMode::Server;
        let connection = self.connection()?;
        let select = |condition: &str| {
            Self::first_verified_checkpoint(
                &connection,
                outline_id,
                document_version,
                schema_epoch,
                condition,
            )
        };
        let rebased = Self::CONTAINS_REBASED_EDIT;
        let newest = match select(&format!("AND NOT {rebased}"))? {
            Some(checkpoint) => Some(checkpoint),
            None => select("")?,
        };
        let Some(mut selected) = newest else {
            return Ok(None);
        };
        if server_mode {
            // An older checkpoint with a higher revision precedes an outline that was started
            // again, so its events do not lead to the current document.
            let unsent = Self::CONTAINS_UNSENT_EDIT;
            if let Some(checkpoint) = select(&format!(
                "AND NOT {rebased} AND NOT {unsent} AND server_revision <= {}",
                selected.server_revision
            ))? {
                selected = checkpoint;
            }
        }
        if selected.local_sequence == 0 {
            return Ok(Some(selected));
        }

        // Older "Start Empty" builds wrote a valid replacement snapshot at
        // sequence zero even when an event log already existed. Recover one only
        // when its timestamp produces an unambiguous barrier and its document
        // exactly matches the next retained document event's before-hash.
        let Some(mut checkpoint) = Self::first_verified_checkpoint(
            &connection,
            outline_id,
            document_version,
            schema_epoch,
            "AND local_sequence = 0",
        )?
        else {
            return Ok(Some(selected));
        };
        let Some(barrier) = Self::legacy_reset_barrier(&connection, &checkpoint, &selected)? else {
            return Ok(Some(selected));
        };
        checkpoint.local_sequence = barrier;
        Ok(Some(checkpoint))
    }

    fn first_verified_checkpoint(
        connection: &Connection,
        outline_id: &str,
        document_version: i64,
        schema_epoch: i64,
        condition: &str,
    ) -> StoreResult<Option<CheckpointRecord>> {
        let mut statement = connection.prepare(&format!(
            "SELECT id, outline_id, document_version, schema_epoch, local_sequence,
                    server_revision, state_json, integrity_hash, created_at
             FROM outline_checkpoints
             WHERE outline_id = ?1 AND document_version = ?2 AND schema_epoch = ?3 {condition}
             ORDER BY local_sequence DESC, julianday(created_at) DESC, created_at DESC"
        ))?;
        let read = |row: &rusqlite::Row<'_>| {
            Ok(CheckpointRecord {
                id: row.get(0)?,
                outline_id: row.get(1)?,
                document_version: row.get(2)?,
                schema_epoch: row.get(3)?,
                local_sequence: row.get(4)?,
                server_revision: row.get(5)?,
                state_json: row.get(6)?,
                integrity_hash: row.get(7)?,
                created_at: row.get(8)?,
            })
        };
        let mut rows =
            statement.query_map(params![outline_id, document_version, schema_epoch], read)?;
        while let Some(checkpoint) = rows.next().transpose()? {
            if Self::checkpoint_hash(&checkpoint.state_json) == checkpoint.integrity_hash {
                return Ok(Some(checkpoint));
            }
        }
        Ok(None)
    }

    fn legacy_reset_barrier(
        connection: &Connection,
        checkpoint: &CheckpointRecord,
        selected: &CheckpointRecord,
    ) -> StoreResult<Option<i64>> {
        let reset_is_later: Option<i64> = connection.query_row(
            "SELECT CASE
               WHEN julianday(?1) IS NULL OR julianday(?2) IS NULL THEN NULL
               ELSE julianday(?1) > julianday(?2)
             END",
            params![checkpoint.created_at, selected.created_at],
            |row| row.get(0),
        )?;
        if reset_is_later != Some(1) {
            return Ok(None);
        }

        let state: Value = match serde_json::from_str(&checkpoint.state_json) {
            Ok(state) => state,
            Err(_) => return Ok(None),
        };
        let empty_domain_state = state
            .get("trash")
            .and_then(Value::as_array)
            .is_some_and(Vec::is_empty)
            && state
                .get("shortcuts")
                .and_then(Value::as_array)
                .is_some_and(Vec::is_empty);
        let Some(document) = state.get("doc") else {
            return Ok(None);
        };
        if !empty_domain_state {
            return Ok(None);
        }

        let chronology_violations: i64 = connection.query_row(
            "WITH ordered AS (
               SELECT julianday(created_at) AS stamp,
                      LAG(julianday(created_at)) OVER (ORDER BY local_sequence) AS previous_stamp
               FROM outline_events WHERE outline_id = ?1
             )
             SELECT COUNT(*) FROM ordered
             WHERE stamp IS NULL OR (previous_stamp IS NOT NULL AND stamp < previous_stamp)",
            [checkpoint.outline_id.as_str()],
            |row| row.get(0),
        )?;
        if chronology_violations != 0 {
            return Ok(None);
        }

        let ambiguous_timestamp_count: i64 = connection.query_row(
            "SELECT COUNT(*) FROM outline_events
             WHERE outline_id = ?1 AND julianday(created_at) = julianday(?2)",
            params![checkpoint.outline_id, checkpoint.created_at],
            |row| row.get(0),
        )?;
        if ambiguous_timestamp_count != 0 {
            return Ok(None);
        }
        let barrier: i64 = connection.query_row(
            "SELECT COALESCE(MAX(local_sequence), 0) FROM outline_events
             WHERE outline_id = ?1 AND julianday(created_at) < julianday(?2)",
            params![checkpoint.outline_id, checkpoint.created_at],
            |row| row.get(0),
        )?;
        if barrier < selected.local_sequence {
            return Ok(None);
        }

        let next_envelope: Option<String> = connection
            .query_row(
                "SELECT envelope_json FROM outline_events
                 WHERE outline_id = ?1 AND local_sequence > ?2 AND superseded_by IS NULL
                 ORDER BY local_sequence LIMIT 1",
                params![checkpoint.outline_id, barrier],
                |row| row.get(0),
            )
            .optional()?;
        let Some(next_envelope) = next_envelope else {
            return Ok(None);
        };
        let next_event: Value = match serde_json::from_str(&next_envelope) {
            Ok(event) => event,
            Err(_) => return Ok(None),
        };
        let is_document_event = matches!(
            next_event.get("type").and_then(Value::as_str),
            Some("document.steps_applied" | "document.undo_applied" | "document.redo_applied")
        );
        let expected_before_hash = next_event
            .pointer("/payload/beforeHash")
            .and_then(Value::as_str);
        let document_hash = format!(
            "{:x}",
            Sha256::digest(Self::canonical_json(document).as_bytes())
        );
        if !is_document_event || expected_before_hash != Some(document_hash.as_str()) {
            return Ok(None);
        }
        Ok(Some(barrier))
    }

    fn canonical_json(value: &Value) -> String {
        match value {
            Value::Null | Value::Bool(_) | Value::Number(_) | Value::String(_) => {
                serde_json::to_string(value).expect("JSON scalar serialization cannot fail")
            }
            Value::Array(values) => format!(
                "[{}]",
                values
                    .iter()
                    .map(Self::canonical_json)
                    .collect::<Vec<_>>()
                    .join(",")
            ),
            Value::Object(values) => {
                let mut entries = values.iter().collect::<Vec<_>>();
                entries.sort_by(|(left, _), (right, _)| left.cmp(right));
                format!(
                    "{{{}}}",
                    entries
                        .into_iter()
                        .map(|(key, child)| format!(
                            "{}:{}",
                            serde_json::to_string(key)
                                .expect("JSON object key serialization cannot fail"),
                            Self::canonical_json(child)
                        ))
                        .collect::<Vec<_>>()
                        .join(",")
                )
            }
        }
    }

    pub fn checkpoint_hash(state_json: &str) -> String {
        format!("{:x}", Sha256::digest(state_json.as_bytes()))
    }
}
