use super::{agent_runs, EventRecord, EventStore, StoreError, StoreResult, StoredEvent, SyncState};
use rusqlite::{params, OptionalExtension, Transaction, TransactionBehavior};

impl EventStore {
    pub fn append(&self, event: &EventRecord) -> StoreResult<i64> {
        let mut connection = self.connection()?;
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        append_event(&transaction, event)?;
        let sequence = transaction.query_row(
            "SELECT local_sequence FROM outline_events WHERE id = ?1", [&event.id], |row| row.get(0),
        )?;
        transaction.commit()?;
        Ok(sequence)
    }

    pub fn commit_rebase(
        &self,
        outline_id: &str,
        pulled_events: &[EventRecord],
        replacements: &[(String, EventRecord)],
        pulled_revision: i64,
        acknowledgements: &[(&str, i64)],
    ) -> StoreResult<()> {
        let mut connection = self.connection()?;
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        for event in pulled_events {
            append_event(&transaction, event)?;
        }
        for (original_id, replacement) in replacements {
            append_event(&transaction, replacement)?;
            transaction.execute(
                "UPDATE outline_events SET superseded_by = ?2
                 WHERE id = ?1 AND status = 'pending'
                   AND (superseded_by IS NULL OR superseded_by = ?2)",
                params![original_id, replacement.id],
            )?;
        }
        let mut highest_acked = 0;
        for (event_id, revision) in acknowledgements {
            accept_event(&transaction, outline_id, event_id, *revision)?;
            highest_acked = highest_acked.max(*revision);
        }
        transaction.execute(
            "INSERT INTO outline_sync_state(outline_id, last_acked_revision, last_pulled_revision)
             VALUES (?1, ?2, ?3)
             ON CONFLICT(outline_id) DO UPDATE SET
               last_acked_revision = MAX(last_acked_revision, excluded.last_acked_revision),
               last_pulled_revision = MAX(last_pulled_revision, excluded.last_pulled_revision),
               updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')",
            params![outline_id, highest_acked, pulled_revision.max(0)],
        )?;
        transaction.commit()?;
        Ok(())
    }

    pub fn event(&self, id: &str) -> StoreResult<Option<StoredEvent>> {
        self.connection()?
            .query_row(
                "SELECT local_sequence, id, outline_id, base_revision, server_revision,
                    envelope_json, status, superseded_by, created_at
             FROM outline_events WHERE id = ?1",
                [id],
                row_to_event,
            )
            .optional()
            .map_err(StoreError::from)
    }

    pub fn events_after_sequence(
        &self,
        outline_id: &str,
        sequence: i64,
    ) -> StoreResult<Vec<StoredEvent>> {
        self.query_events(
            "SELECT local_sequence, id, outline_id, base_revision, server_revision,
                    envelope_json, status, superseded_by, created_at
             FROM outline_events WHERE outline_id = ?1 AND local_sequence > ?2
             ORDER BY local_sequence ASC",
            params![outline_id, sequence],
        )
    }

    /// At most `limit` events after `sequence`, in sequence order. A result
    /// shorter than `limit` means nothing follows it.
    pub fn events_after_sequence_page(
        &self,
        outline_id: &str,
        sequence: i64,
        limit: u32,
    ) -> StoreResult<Vec<StoredEvent>> {
        self.query_events(
            "SELECT local_sequence, id, outline_id, base_revision, server_revision,
                    envelope_json, status, superseded_by, created_at
             FROM outline_events WHERE outline_id = ?1 AND local_sequence > ?2
             ORDER BY local_sequence ASC LIMIT ?3",
            params![outline_id, sequence, limit],
        )
    }

    pub fn events_before_sequence(
        &self,
        outline_id: &str,
        sequence: i64,
        limit: i64,
    ) -> StoreResult<Vec<StoredEvent>> {
        let mut events = self.query_events(
            "SELECT local_sequence, id, outline_id, base_revision, server_revision,
                    envelope_json, status, superseded_by, created_at
             FROM outline_events WHERE outline_id = ?1 AND local_sequence <= ?2
             ORDER BY local_sequence DESC LIMIT ?3",
            params![outline_id, sequence, limit.clamp(1, 5000)],
        )?;
        events.reverse();
        Ok(events)
    }

    pub fn pending_events(&self, outline_id: &str, limit: i64) -> StoreResult<Vec<StoredEvent>> {
        self.query_events(
            "SELECT local_sequence, id, outline_id, base_revision, server_revision,
                    envelope_json, status, superseded_by, created_at
             FROM outline_events
             WHERE outline_id = ?1 AND status = 'pending' AND superseded_by IS NULL
             ORDER BY local_sequence ASC LIMIT ?2",
            params![outline_id, limit.clamp(1, 1000)],
        )
    }

    fn query_events<P: rusqlite::Params>(
        &self,
        sql: &str,
        params: P,
    ) -> StoreResult<Vec<StoredEvent>> {
        let connection = self.connection()?;
        let mut statement = connection.prepare(sql)?;
        let rows = statement.query_map(params, row_to_event)?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(StoreError::from)
    }

    pub fn supersede(&self, event_id: &str, replacement_id: &str) -> StoreResult<()> {
        self.connection()?.execute(
            "UPDATE outline_events SET superseded_by = ?2
             WHERE id = ?1 AND status = 'pending' AND superseded_by IS NULL",
            params![event_id, replacement_id],
        )?;
        Ok(())
    }

    pub fn acknowledge_batch(
        &self,
        outline_id: &str,
        acknowledgements: &[(&str, i64)],
    ) -> StoreResult<()> {
        let mut connection = self.connection()?;
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut highest = 0;
        for (event_id, revision) in acknowledgements {
            accept_event(&transaction, outline_id, event_id, *revision)?;
            highest = highest.max(*revision);
        }
        transaction.execute(
            "INSERT INTO outline_sync_state(outline_id, last_acked_revision)
             VALUES (?1, ?2)
             ON CONFLICT(outline_id) DO UPDATE SET
               last_acked_revision = MAX(last_acked_revision, excluded.last_acked_revision),
               updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')",
            params![outline_id, highest],
        )?;
        transaction.commit()?;
        Ok(())
    }

    pub fn sync_state(&self, outline_id: &str) -> StoreResult<SyncState> {
        Ok(self
            .connection()?
            .query_row(
                "SELECT outline_id, last_acked_revision, last_pulled_revision, server_instance_id
             FROM outline_sync_state WHERE outline_id = ?1",
                [outline_id],
                |row| {
                    Ok(SyncState {
                        outline_id: row.get(0)?,
                        last_acked_revision: row.get(1)?,
                        last_pulled_revision: row.get(2)?,
                        server_instance_id: row.get(3)?,
                    })
                },
            )
            .optional()?
            .unwrap_or_else(|| SyncState {
                outline_id: outline_id.to_string(),
                ..SyncState::default()
            }))
    }

    pub fn record_pulled_revision(&self, outline_id: &str, revision: i64) -> StoreResult<()> {
        self.connection()?.execute(
            "INSERT INTO outline_sync_state(outline_id, last_pulled_revision)
             VALUES (?1, ?2)
             ON CONFLICT(outline_id) DO UPDATE SET
               last_pulled_revision = MAX(last_pulled_revision, excluded.last_pulled_revision),
               updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')",
            params![outline_id, revision.max(0)],
        )?;
        Ok(())
    }
}

/// Appends one event and applies the store-side effects that must commit with it.
///
/// The steps are listed here on purpose: inserting an event never touches agent
/// tables by itself. A durable agent result is marked placed in the same
/// transaction as the document event that places it.
fn append_event(transaction: &Transaction<'_>, event: &EventRecord) -> StoreResult<()> {
    insert_event(transaction, event)?;
    agent_runs::mark_result_placed_by_event(transaction, event)
}

/// Records the revision the server gave an event, also on local checkpoints that contain it.
/// A checkpoint left at an older revision would have the event pulled and applied again.
fn accept_event(
    transaction: &Transaction<'_>,
    outline_id: &str,
    event_id: &str,
    revision: i64,
) -> StoreResult<()> {
    transaction.execute(
        "UPDATE outline_events
         SET status = 'accepted', server_revision = ?3
         WHERE id = ?1 AND outline_id = ?2
           AND (server_revision IS NULL OR server_revision = ?3)",
        params![event_id, outline_id, revision],
    )?;
    transaction.execute(
        "UPDATE outline_checkpoints SET server_revision = ?3
         WHERE outline_id = ?2 AND server_revision < ?3
           AND local_sequence >= (
             SELECT local_sequence FROM outline_events
             WHERE id = ?1 AND outline_id = ?2 AND server_revision = ?3)",
        params![event_id, outline_id, revision],
    )?;
    Ok(())
}

/// Idempotent insert: repeating an identical event is accepted, reusing its
/// identifier for different content is a conflict.
fn insert_event(transaction: &Transaction<'_>, event: &EventRecord) -> StoreResult<()> {
    let envelope_json = serde_json::to_string(&event.envelope)
        .expect("serde_json::Value serialization cannot fail");
    let inserted = transaction.execute(
        "INSERT OR IGNORE INTO outline_events
         (id, outline_id, base_revision, server_revision, envelope_json, status, superseded_by, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        params![event.id, event.outline_id, event.base_revision, event.server_revision,
            envelope_json, event.status, event.superseded_by, event.created_at],
    )?;
    if inserted == 0 {
        let existing: String = transaction.query_row(
            "SELECT envelope_json FROM outline_events WHERE id = ?1",
            [&event.id],
            |row| row.get(0),
        )?;
        if existing != envelope_json {
            return Err(StoreError::EventIdConflict(event.id.clone()));
        }
    }
    Ok(())
}

fn row_to_event(row: &rusqlite::Row<'_>) -> rusqlite::Result<StoredEvent> {
    let envelope_json: String = row.get(5)?;
    let envelope = serde_json::from_str(&envelope_json).map_err(|error| {
        rusqlite::Error::FromSqlConversionFailure(
            envelope_json.len(),
            rusqlite::types::Type::Text,
            Box::new(error),
        )
    })?;
    Ok(StoredEvent {
        local_sequence: row.get(0)?,
        record: EventRecord {
            id: row.get(1)?,
            outline_id: row.get(2)?,
            base_revision: row.get(3)?,
            server_revision: row.get(4)?,
            envelope,
            status: row.get(6)?,
            superseded_by: row.get(7)?,
            created_at: row.get(8)?,
        },
    })
}
