use super::{
    AgentActivityRecord, AgentRunHistoryRecord, AgentRunRecord, EventRecord, EventStore, StoreError,
    StoreResult,
};
use rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};
use serde_json::Value;
use std::collections::HashSet;

/// The closed set of local agent run states. Every rule about which states are
/// terminal, retryable or startable is decided here by an exhaustive `match`,
/// so adding a status fails to compile until each rule is answered.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AgentRunStatus {
    Queued,
    Running,
    RetryWait,
    Completed,
    CompletedUnplaced,
    Failed,
    Cancelled,
    Interrupted,
}

impl AgentRunStatus {
    pub const ALL: [Self; 8] = [
        Self::Queued,
        Self::Running,
        Self::RetryWait,
        Self::Completed,
        Self::CompletedUnplaced,
        Self::Failed,
        Self::Cancelled,
        Self::Interrupted,
    ];

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Queued => "queued",
            Self::Running => "running",
            Self::RetryWait => "retry_wait",
            Self::Completed => "completed",
            Self::CompletedUnplaced => "completed_unplaced",
            Self::Failed => "failed",
            Self::Cancelled => "cancelled",
            Self::Interrupted => "interrupted",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|status| status.as_str() == value)
    }

    /// No further attempt will run and the outcome is final.
    pub const fn is_terminal(self) -> bool {
        match self {
            Self::Queued | Self::Running | Self::RetryWait => false,
            Self::Completed
            | Self::CompletedUnplaced
            | Self::Failed
            | Self::Cancelled
            | Self::Interrupted => true,
        }
    }

    /// The user may start a new run as a retry of one in this state.
    pub const fn is_retryable(self) -> bool {
        match self {
            Self::Failed | Self::Cancelled | Self::Interrupted => true,
            Self::Queued
            | Self::Running
            | Self::RetryWait
            | Self::Completed
            | Self::CompletedUnplaced => false,
        }
    }

    /// A new attempt may begin from this state.
    pub const fn can_begin_attempt(self) -> bool {
        match self {
            Self::Queued | Self::RetryWait => true,
            Self::Running
            | Self::Completed
            | Self::CompletedUnplaced
            | Self::Failed
            | Self::Cancelled
            | Self::Interrupted => false,
        }
    }

    /// Only these states may hold a result identity and payload.
    pub const fn carries_result(self) -> bool {
        match self {
            Self::Completed | Self::CompletedUnplaced => true,
            Self::Queued
            | Self::Running
            | Self::RetryWait
            | Self::Failed
            | Self::Cancelled
            | Self::Interrupted => false,
        }
    }

    /// Settled history that clearing may forget. A complete result that still
    /// needs a destination is terminal but must be kept.
    pub const fn is_clearable(self) -> bool {
        match self {
            Self::Completed | Self::Failed | Self::Cancelled | Self::Interrupted => true,
            Self::Queued | Self::Running | Self::RetryWait | Self::CompletedUnplaced => false,
        }
    }

    /// Quoted, comma-separated SQL literals for the statuses `include` accepts,
    /// for use inside `status IN (...)`. Values come only from `as_str`.
    pub fn sql_list(include: impl Fn(Self) -> bool) -> String {
        Self::ALL
            .into_iter()
            .filter(|status| include(*status))
            .map(|status| format!("'{}'", status.as_str()))
            .collect::<Vec<_>>()
            .join(", ")
    }

    fn sql_terminal() -> String {
        Self::sql_list(Self::is_terminal)
    }

    fn sql_active() -> String {
        Self::sql_list(|status| !status.is_terminal())
    }
}

impl EventStore {
    pub fn admit_agent_run(&self, run: &AgentRunRecord) -> StoreResult<()> {
        let snapshot_json = serde_json::to_string(&run.snapshot)
            .expect("serde_json::Value serialization cannot fail");
        let result_json = run.result.as_ref().map(|value| {
            serde_json::to_string(value).expect("serde_json::Value serialization cannot fail")
        });
        let connection = self.connection()?;
        let inserted = connection.execute(
            "INSERT OR IGNORE INTO local_agent_runs
             (id, outline_id, snapshot_json, status, attempt_count, result_identity, result_json,
              retry_of_run_id, cancel_requested_at, error_code, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
            params![
                run.id,
                run.outline_id,
                snapshot_json,
                run.status,
                run.attempt_count,
                run.result_identity,
                result_json,
                run.retry_of_run_id,
                run.cancel_requested_at,
                run.error_code,
                run.created_at,
                run.updated_at
            ],
        )?;
        if inserted == 0 {
            let existing = self.agent_run_with_connection(&connection, &run.id)?;
            if existing.as_ref() != Some(run) {
                return Err(StoreError::AgentRunConflict(run.id.clone()));
            }
        }
        Ok(())
    }

    pub fn agent_run(&self, id: &str) -> StoreResult<Option<AgentRunRecord>> {
        let connection = self.connection()?;
        self.agent_run_with_connection(&connection, id)
    }

    fn agent_run_with_connection(
        &self,
        connection: &Connection,
        id: &str,
    ) -> StoreResult<Option<AgentRunRecord>> {
        connection
            .query_row(
                "SELECT id, outline_id, snapshot_json, status, attempt_count, result_identity,
                        result_json, retry_of_run_id, cancel_requested_at, error_code, created_at, updated_at
                 FROM local_agent_runs WHERE id = ?1",
                [id],
                row_to_agent_run,
            )
            .optional()
            .map_err(StoreError::from)
    }

    pub fn begin_agent_attempt(&self, run_id: &str, started_at: &str) -> StoreResult<i64> {
        let mut connection = self.connection()?;
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let next_attempt: i64 = transaction
            .query_row(
                &format!(
                    "SELECT attempt_count + 1 FROM local_agent_runs
                     WHERE id = ?1 AND status IN ({})",
                    AgentRunStatus::sql_list(AgentRunStatus::can_begin_attempt)
                ),
                [run_id],
                |row| row.get(0),
            )
            .optional()?
            .ok_or_else(|| StoreError::InvalidAgentRunState(run_id.to_string()))?;
        transaction.execute(
            "UPDATE local_agent_runs SET status = 'running', attempt_count = ?2, updated_at = ?3
             WHERE id = ?1",
            params![run_id, next_attempt, started_at],
        )?;
        transaction.execute(
            "INSERT INTO local_agent_run_attempts
             (run_id, attempt_number, status, started_at) VALUES (?1, ?2, 'running', ?3)",
            params![run_id, next_attempt, started_at],
        )?;
        transaction.commit()?;
        Ok(next_attempt)
    }

    pub fn append_agent_activity(
        &self,
        run_id: &str,
        event: &Value,
        created_at: &str,
    ) -> StoreResult<i64> {
        let event_json =
            serde_json::to_string(event).expect("serde_json::Value serialization cannot fail");
        let mut connection = self.connection()?;
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let sequence: i64 = transaction.query_row(
            "SELECT COALESCE(MAX(sequence), 0) + 1 FROM local_agent_run_activity WHERE run_id = ?1",
            [run_id],
            |row| row.get(0),
        )?;
        transaction.execute(
            "INSERT INTO local_agent_run_activity(run_id, sequence, event_json, created_at)
             SELECT ?1, ?2, ?3, ?4 WHERE EXISTS (SELECT 1 FROM local_agent_runs WHERE id = ?1)",
            params![run_id, sequence, event_json, created_at],
        )?;
        transaction.commit()?;
        Ok(sequence)
    }

    pub fn agent_activity_after(
        &self,
        run_id: &str,
        after_sequence: i64,
        limit: i64,
    ) -> StoreResult<Vec<AgentActivityRecord>> {
        let connection = self.connection()?;
        let mut statement = connection.prepare(
            "SELECT run_id, sequence, event_json, created_at
             FROM local_agent_run_activity
             WHERE run_id = ?1 AND sequence > ?2
             ORDER BY sequence ASC LIMIT ?3",
        )?;
        let rows = statement.query_map(
            params![run_id, after_sequence.max(0), limit.clamp(1, 200)],
            row_to_agent_activity,
        )?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(StoreError::from)
    }

    /// Most recent runs for an outline, newest first, each with its full activity trail
    /// so the desktop activity sidebar survives a restart.
    pub fn recent_agent_runs(
        &self,
        outline_id: &str,
        limit: i64,
    ) -> StoreResult<Vec<AgentRunHistoryRecord>> {
        let connection = self.connection()?;
        let runs = {
            let mut statement = connection.prepare(
                "SELECT id, outline_id, snapshot_json, status, attempt_count, result_identity,
                        result_json, retry_of_run_id, cancel_requested_at, error_code, created_at, updated_at
                 FROM local_agent_runs WHERE outline_id = ?1
                 ORDER BY created_at DESC, rowid DESC LIMIT ?2",
            )?;
            let rows = statement.query_map(params![outline_id, limit.clamp(1, 200)], row_to_agent_run)?;
            rows.collect::<Result<Vec<_>, _>>()?
        };
        let mut statement = connection.prepare(
            "SELECT run_id, sequence, event_json, created_at
             FROM local_agent_run_activity WHERE run_id = ?1
             ORDER BY sequence ASC LIMIT 500",
        )?;
        let mut history = Vec::with_capacity(runs.len());
        for run in runs {
            let activity = statement
                .query_map([run.id.as_str()], row_to_agent_activity)?
                .collect::<Result<Vec<_>, _>>()?;
            history.push(AgentRunHistoryRecord { run, activity });
        }
        Ok(history)
    }

    /// Forget settled history, but never discard a complete result that still
    /// needs a user-selected destination. Attempts and activity cascade.
    pub fn clear_agent_runs(&self, outline_id: &str) -> StoreResult<usize> {
        let mut connection = self.connection()?;
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        transaction.execute(
            "UPDATE local_agent_runs SET retry_of_run_id = NULL WHERE outline_id = ?1",
            [outline_id],
        )?;
        let removed = transaction.execute(
            &format!(
                "DELETE FROM local_agent_runs
                 WHERE outline_id = ?1 AND COALESCE(json_extract(snapshot_json, '$.thread.callId'), id) IN (
                   SELECT COALESCE(json_extract(snapshot_json, '$.thread.callId'), id) FROM local_agent_runs
                   WHERE outline_id = ?1 GROUP BY COALESCE(json_extract(snapshot_json, '$.thread.callId'), id)
                   HAVING min(status IN ({})) = 1
                 )",
                AgentRunStatus::sql_list(AgentRunStatus::is_clearable)
            ),
            [outline_id],
        )?;
        transaction.commit()?;
        Ok(removed)
    }

    /// Call identities of every remaining conversation turn, across all outlines.
    /// A call's agent session file is kept only while one of its runs remains.
    pub fn agent_conversation_ids(&self) -> StoreResult<HashSet<String>> {
        let connection = self.connection()?;
        let mut statement = connection.prepare(
            "SELECT DISTINCT json_extract(snapshot_json, '$.thread.callId')
             FROM local_agent_runs
             WHERE json_type(snapshot_json, '$.thread.callId') = 'text'",
        )?;
        let rows = statement.query_map([], |row| row.get::<_, String>(0))?;
        rows.collect::<Result<HashSet<_>, _>>()
            .map_err(StoreError::from)
    }

    pub fn cancel_agent_run(&self, run_id: &str, cancelled_at: &str) -> StoreResult<()> {
        let mut connection = self.connection()?;
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let changed = transaction.execute(
            &format!(
                "UPDATE local_agent_runs
                 SET cancel_requested_at = COALESCE(cancel_requested_at, ?2),
                     status = 'cancelled', updated_at = ?2
                 WHERE id = ?1 AND status IN ({})",
                AgentRunStatus::sql_active()
            ),
            params![run_id, cancelled_at],
        )?;
        let terminal_exists: bool = transaction.query_row(
            &format!(
                "SELECT EXISTS(SELECT 1 FROM local_agent_runs WHERE id = ?1 AND status IN ({}))",
                AgentRunStatus::sql_terminal()
            ),
            [run_id],
            |row| row.get(0),
        )?;
        if changed == 0 && !terminal_exists {
            return Err(StoreError::InvalidAgentRunState(run_id.to_string()));
        }
        transaction.execute(
            "UPDATE local_agent_run_attempts SET status = 'cancelled', finished_at = ?2
             WHERE run_id = ?1 AND status = 'running'",
            params![run_id, cancelled_at],
        )?;
        transaction.commit()?;
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    pub fn settle_agent_run(
        &self,
        run_id: &str,
        status: &str,
        result_identity: Option<&str>,
        result: Option<&Value>,
        error_code: Option<&str>,
        settled_at: &str,
    ) -> StoreResult<()> {
        let Some(settled) = AgentRunStatus::parse(status).filter(|status| status.is_terminal())
        else {
            return Err(StoreError::InvalidAgentRunState(run_id.to_string()));
        };
        if (result_identity.is_some() || result.is_some()) && !settled.carries_result() {
            return Err(StoreError::InvalidAgentRunState(run_id.to_string()));
        }
        if result_identity.is_some() != result.is_some() {
            return Err(StoreError::InvalidAgentRunState(run_id.to_string()));
        }
        let result_json = result.map(|value| {
            serde_json::to_string(value).expect("serde_json::Value serialization cannot fail")
        });
        let mut connection = self.connection()?;
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let existing: (String, Option<String>) = transaction
            .query_row(
                "SELECT status, result_identity FROM local_agent_runs WHERE id = ?1",
                [run_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?
            .ok_or_else(|| StoreError::InvalidAgentRunState(run_id.to_string()))?;
        if AgentRunStatus::parse(&existing.0).is_some_and(AgentRunStatus::is_terminal) {
            if existing.0 == status && existing.1.as_deref() == result_identity {
                return Ok(());
            }
            return Err(StoreError::AgentRunConflict(run_id.to_string()));
        }
        transaction.execute(
            "UPDATE local_agent_runs
             SET status = ?2, result_identity = ?3, result_json = ?4, error_code = ?5, updated_at = ?6
             WHERE id = ?1",
            params![run_id, status, result_identity, result_json, error_code, settled_at],
        )?;
        // Attempts have no placement state: an unplaced result is a completed attempt.
        let attempt_status = match settled {
            AgentRunStatus::CompletedUnplaced => AgentRunStatus::Completed.as_str(),
            other => other.as_str(),
        };
        transaction.execute(
            "UPDATE local_agent_run_attempts SET status = ?2, finished_at = ?3, error_code = ?4
             WHERE run_id = ?1 AND status = 'running'",
            params![run_id, attempt_status, settled_at, error_code],
        )?;
        transaction.commit()?;
        Ok(())
    }

    /// Mark a durably retained result placed after its ordinary document
    /// transaction has been accepted. Repeating the transition is harmless;
    /// any other terminal state fails closed.
    pub fn place_agent_run_result(&self, run_id: &str, placed_at: &str) -> StoreResult<()> {
        let connection = self.connection()?;
        let changed = connection.execute(
            "UPDATE local_agent_runs SET status = 'completed', updated_at = ?2
             WHERE id = ?1 AND status = 'completed_unplaced'
               AND result_identity IS NOT NULL AND result_json IS NOT NULL",
            params![run_id, placed_at],
        )?;
        if changed == 1 {
            return Ok(());
        }
        let completed: bool = connection.query_row(
            "SELECT EXISTS(SELECT 1 FROM local_agent_runs
             WHERE id = ?1 AND status = 'completed'
               AND result_identity IS NOT NULL AND result_json IS NOT NULL)",
            [run_id],
            |row| row.get(0),
        )?;
        if completed {
            Ok(())
        } else {
            Err(StoreError::InvalidAgentRunState(run_id.to_string()))
        }
    }

    pub fn interrupt_unfinished_agent_runs(&self, interrupted_at: &str) -> StoreResult<usize> {
        // Outline switches reuse this store. Only process startup can reclaim old attempts.
        if self.agent_recovery_done.swap(true, std::sync::atomic::Ordering::SeqCst) { return Ok(0); }
        let mut connection = self.connection()?;
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let changed = transaction.execute(
            &format!(
                "UPDATE local_agent_runs SET status = CASE WHEN json_extract(snapshot_json, '$.runtime') = 'pi-durable'
                   THEN 'queued' ELSE 'interrupted' END, error_code = 'desktop_restarted', updated_at = ?1
                 WHERE status IN ({})",
                AgentRunStatus::sql_active()
            ),
            [interrupted_at],
        )?;
        transaction.execute(
            "UPDATE local_agent_run_attempts
             SET status = 'interrupted', error_code = 'desktop_restarted', finished_at = ?1
             WHERE status = 'running'",
            [interrupted_at],
        )?;
        transaction.commit()?;
        Ok(changed)
    }

    pub fn retry_agent_run(
        &self,
        original_run_id: &str,
        retry: &AgentRunRecord,
    ) -> StoreResult<()> {
        if retry.retry_of_run_id.as_deref() != Some(original_run_id)
            || retry.status != AgentRunStatus::Queued.as_str()
        {
            return Err(StoreError::InvalidAgentRunState(
                original_run_id.to_string(),
            ));
        }
        let original = self
            .agent_run(original_run_id)?
            .ok_or_else(|| StoreError::InvalidAgentRunState(original_run_id.to_string()))?;
        if !AgentRunStatus::parse(&original.status).is_some_and(AgentRunStatus::is_retryable) {
            return Err(StoreError::InvalidAgentRunState(
                original_run_id.to_string(),
            ));
        }
        self.admit_agent_run(retry)
    }
}

/// Marks a retained durable result placed when `event` is the document
/// transaction that places it. Runs inside the caller's event transaction so
/// the placement and the event commit or roll back together. Events that do
/// not place a result are ignored.
pub(super) fn mark_result_placed_by_event(
    transaction: &Transaction<'_>,
    event: &EventRecord,
) -> StoreResult<()> {
    if event.envelope.get("type").and_then(Value::as_str) != Some("document.steps_applied") {
        return Ok(());
    }
    let Some(run_id) = event
        .envelope
        .get("changeGroupId")
        .and_then(Value::as_str)
        .and_then(|group| group.strip_prefix("agent-result:"))
    else {
        return Ok(());
    };
    transaction.execute(
        "UPDATE local_agent_runs SET status = 'completed', updated_at = ?3
         WHERE id = ?1 AND outline_id = ?2 AND status = 'completed_unplaced'
           AND result_identity IS NOT NULL AND result_json IS NOT NULL
           AND json_extract(snapshot_json, '$.runtime') = 'pi-durable'",
        params![run_id, event.outline_id, event.created_at],
    )?;
    Ok(())
}

fn row_to_agent_run(row: &rusqlite::Row<'_>) -> rusqlite::Result<AgentRunRecord> {
    let snapshot_json: String = row.get(2)?;
    let result_json: Option<String> = row.get(6)?;
    Ok(AgentRunRecord {
        id: row.get(0)?,
        outline_id: row.get(1)?,
        snapshot: serde_json::from_str(&snapshot_json).map_err(|error| {
            rusqlite::Error::FromSqlConversionFailure(
                snapshot_json.len(),
                rusqlite::types::Type::Text,
                Box::new(error),
            )
        })?,
        status: row.get(3)?,
        attempt_count: row.get(4)?,
        result_identity: row.get(5)?,
        result: result_json
            .map(|value| serde_json::from_str(&value))
            .transpose()
            .map_err(|error| {
                rusqlite::Error::FromSqlConversionFailure(
                    0,
                    rusqlite::types::Type::Text,
                    Box::new(error),
                )
            })?,
        retry_of_run_id: row.get(7)?,
        cancel_requested_at: row.get(8)?,
        error_code: row.get(9)?,
        created_at: row.get(10)?,
        updated_at: row.get(11)?,
    })
}

fn row_to_agent_activity(row: &rusqlite::Row<'_>) -> rusqlite::Result<AgentActivityRecord> {
    let event_json: String = row.get(2)?;
    Ok(AgentActivityRecord {
        run_id: row.get(0)?,
        sequence: row.get(1)?,
        event: serde_json::from_str(&event_json).map_err(|error| {
            rusqlite::Error::FromSqlConversionFailure(
                event_json.len(),
                rusqlite::types::Type::Text,
                Box::new(error),
            )
        })?,
        created_at: row.get(3)?,
    })
}

#[cfg(test)]
mod status_tests {
    use super::AgentRunStatus;

    /// Fails to compile when a variant is added without extending `ALL`.
    const fn position(status: AgentRunStatus) -> usize {
        match status {
            AgentRunStatus::Queued => 0,
            AgentRunStatus::Running => 1,
            AgentRunStatus::RetryWait => 2,
            AgentRunStatus::Completed => 3,
            AgentRunStatus::CompletedUnplaced => 4,
            AgentRunStatus::Failed => 5,
            AgentRunStatus::Cancelled => 6,
            AgentRunStatus::Interrupted => 7,
        }
    }

    #[test]
    fn all_lists_every_status_once() {
        for (index, status) in AgentRunStatus::ALL.into_iter().enumerate() {
            assert_eq!(position(status), index);
            assert_eq!(AgentRunStatus::parse(status.as_str()), Some(status));
        }
        assert_eq!(AgentRunStatus::parse("unknown"), None);
    }

    #[test]
    fn every_status_is_classified_consistently() {
        for status in AgentRunStatus::ALL {
            let active = !status.is_terminal();
            // Each status is either still in flight or final, and the narrower
            // rules only ever apply inside the matching half.
            if status.is_retryable() || status.carries_result() || status.is_clearable() {
                assert!(status.is_terminal(), "{status:?}");
            }
            if status.can_begin_attempt() {
                assert!(active, "{status:?}");
            }
            assert!(
                !(status.is_retryable() && status.carries_result()),
                "{status:?} cannot both hold a result and be retried"
            );
            if status.is_terminal() {
                assert!(
                    status.is_retryable() || status.carries_result(),
                    "{status:?} is terminal but neither retryable nor a result"
                );
            }
        }
    }

    #[test]
    fn sql_lists_are_generated_from_the_classification() {
        assert_eq!(
            AgentRunStatus::sql_terminal(),
            "'completed', 'completed_unplaced', 'failed', 'cancelled', 'interrupted'"
        );
        assert_eq!(AgentRunStatus::sql_active(), "'queued', 'running', 'retry_wait'");
        assert_eq!(
            AgentRunStatus::sql_list(AgentRunStatus::can_begin_attempt),
            "'queued', 'retry_wait'"
        );
        assert_eq!(
            AgentRunStatus::sql_list(AgentRunStatus::is_retryable),
            "'failed', 'cancelled', 'interrupted'"
        );
        assert_eq!(
            AgentRunStatus::sql_list(AgentRunStatus::is_clearable),
            "'completed', 'failed', 'cancelled', 'interrupted'"
        );
    }

    #[test]
    fn statuses_match_the_table_constraint() {
        let schema = include_str!("../../migrations/0004_completed_unplaced.sql");
        let constraint = schema
            .split("status IN (")
            .nth(1)
            .and_then(|rest| rest.split(')').next())
            .expect("status constraint");
        let mut declared = constraint
            .split(',')
            .map(|value| value.trim().trim_matches('\'').to_string())
            .collect::<Vec<_>>();
        let mut known = AgentRunStatus::ALL
            .into_iter()
            .map(|status| status.as_str().to_string())
            .collect::<Vec<_>>();
        declared.sort();
        known.sort();
        assert_eq!(declared, known);
    }

    #[test]
    fn serializes_as_the_stored_text() {
        for status in AgentRunStatus::ALL {
            assert_eq!(
                serde_json::to_value(status).unwrap(),
                serde_json::Value::String(status.as_str().to_string())
            );
        }
    }
}
