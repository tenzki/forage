use super::{CheckpointRecord, EventStore, StoreResult};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde_json::Value;
use sha2::{Digest, Sha256};

impl EventStore {
    pub fn mark_seeded(
        &self,
        outline_id: &str,
        checkpoint: &CheckpointRecord,
    ) -> StoreResult<()> {
        let mut connection = self.connection()?;
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        transaction.execute(
            "UPDATE outline_events
             SET status = 'accepted', server_revision = NULL
             WHERE outline_id = ?1 AND status = 'pending' AND superseded_by IS NULL",
            params![outline_id],
        )?;
        let local_sequence: i64 = transaction.query_row(
            "SELECT COALESCE(MAX(local_sequence), 0) FROM outline_events WHERE outline_id = ?1",
            params![outline_id],
            |row| row.get(0),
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
                local_sequence,
                checkpoint.server_revision,
                checkpoint.state_json,
                checkpoint.integrity_hash,
                checkpoint.created_at,
            ],
        )?;
        transaction.commit()?;
        Ok(())
    }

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
        connection.execute(
            "DELETE FROM outline_checkpoints
             WHERE outline_id = ?1 AND document_version = ?2 AND schema_epoch = ?3
               AND id NOT IN (
                 SELECT id FROM outline_checkpoints
                 WHERE outline_id = ?1 AND document_version = ?2 AND schema_epoch = ?3
                 ORDER BY local_sequence DESC, julianday(created_at) DESC, created_at DESC
                 LIMIT ?4
               )",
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
        let connection = self.connection()?;
        let Some(selected) = Self::first_verified_checkpoint(
            &connection,
            outline_id,
            document_version,
            schema_epoch,
            None,
        )?
        else {
            return Ok(None);
        };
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
            Some(0),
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
        local_sequence: Option<i64>,
    ) -> StoreResult<Option<CheckpointRecord>> {
        let mut statement = connection.prepare(&format!(
            "SELECT id, outline_id, document_version, schema_epoch, local_sequence,
                    server_revision, state_json, integrity_hash, created_at
             FROM outline_checkpoints
             WHERE outline_id = ?1 AND document_version = ?2 AND schema_epoch = ?3{}
             ORDER BY local_sequence DESC, julianday(created_at) DESC, created_at DESC",
            if local_sequence.is_some() {
                " AND local_sequence = ?4"
            } else {
                ""
            },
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
        let mut rows = match local_sequence {
            Some(sequence) => statement.query_map(
                params![outline_id, document_version, schema_epoch, sequence],
                read,
            )?,
            None => {
                statement.query_map(params![outline_id, document_version, schema_epoch], read)?
            }
        };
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
