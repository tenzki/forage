//! Schema versioning for the local event store.
//!
//! The applied version lives in `PRAGMA user_version`. Opening a database
//! applies every migration above that version, in order, and never decides
//! whether a migration ran by looking at table definitions. The one exception
//! is a database written before versions were recorded: its version is derived
//! once from its shape and stored.

use super::{StoreError, StoreResult};
use rusqlite::Connection;

/// Ordered `(version, sql)` pairs. Versions are contiguous from 1 and a script
/// is never edited once released; schema changes append a new entry.
///
/// A script and its version are not committed atomically (0004 manages its own
/// transaction), so a script must tolerate being re-run after an interruption.
const MIGRATIONS: &[(i64, &str)] = &[
    (1, include_str!("../../migrations/0001_event_store.sql")),
    (2, include_str!("../../migrations/0002_agent_executor.sql")),
    (3, include_str!("../../migrations/0003_local_credentials.sql")),
    (4, include_str!("../../migrations/0004_completed_unplaced.sql")),
    (5, include_str!("../../migrations/0005_drop_asset_cache.sql")),
];

/// The newest schema this build can read and write.
pub const SCHEMA_VERSION: i64 = MIGRATIONS[MIGRATIONS.len() - 1].0;

/// Every table a build without version tracking could have created. Finding
/// any one of them marks the database as existing; none is required.
const UNTRACKED_TABLES: [&str; 9] = [
    "outline_events",
    "outline_checkpoints",
    "outline_sync_state",
    "app_configuration",
    "asset_cache",
    "local_agent_runs",
    "local_agent_run_attempts",
    "local_agent_run_activity",
    "local_credentials",
];

/// The last migration that builds without version tracking applied on every
/// open. Scripts up to here only create what is missing.
const UNTRACKED_BASELINE: i64 = 3;

fn user_version(connection: &Connection) -> StoreResult<i64> {
    Ok(connection.query_row("PRAGMA user_version", [], |row| row.get(0))?)
}

fn set_user_version(connection: &Connection, version: i64) -> StoreResult<()> {
    connection.pragma_update(None, "user_version", version)?;
    Ok(())
}

/// Fails before anything is written when the database belongs to a newer build.
/// Call this ahead of any pragma that could modify the file.
pub(super) fn refuse_newer(connection: &Connection) -> StoreResult<()> {
    let found = user_version(connection)?;
    if found > SCHEMA_VERSION {
        return Err(StoreError::UnsupportedSchema {
            found,
            supported: SCHEMA_VERSION,
        });
    }
    Ok(())
}

/// Brings the database to `SCHEMA_VERSION`.
pub(super) fn migrate(connection: &Connection) -> StoreResult<()> {
    refuse_newer(connection)?;
    let mut version = user_version(connection)?;
    if version == 0 {
        version = derive_untracked_version(connection)?;
        if version != 0 {
            set_user_version(connection, version)?;
        }
    }
    for (target, sql) in MIGRATIONS {
        if *target > version {
            connection.execute_batch(sql)?;
            set_user_version(connection, *target)?;
            version = *target;
        }
    }
    Ok(())
}

/// One-time derivation for a database at version 0: either it is new (no known
/// table) or an earlier build created it before versions were recorded.
///
/// Those builds ran migrations 1 to 3 on every open, which only create what is
/// missing, and then ran 4 only when the run table lacked `completed_unplaced`.
/// Repeating that here once gives the same result for every shape they could
/// leave behind, including a partly created one. Later opens read the recorded
/// version and never inspect table definitions.
fn derive_untracked_version(connection: &Connection) -> StoreResult<i64> {
    let mut found = false;
    for table in UNTRACKED_TABLES {
        found = found || table_sql(connection, table)?.is_some();
    }
    if !found {
        return Ok(0);
    }
    for (version, sql) in MIGRATIONS {
        if *version <= UNTRACKED_BASELINE {
            connection.execute_batch(sql)?;
        }
    }
    let runs = table_sql(connection, "local_agent_runs")?.unwrap_or_default();
    Ok(if runs.contains("'completed_unplaced'") {
        UNTRACKED_BASELINE + 1
    } else {
        UNTRACKED_BASELINE
    })
}

fn table_sql(connection: &Connection, table: &str) -> StoreResult<Option<String>> {
    use rusqlite::OptionalExtension;
    Ok(connection
        .query_row(
            "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?1",
            [table],
            |row| row.get(0),
        )
        .optional()?)
}

#[cfg(test)]
mod tests {
    use super::{MIGRATIONS, SCHEMA_VERSION};

    #[test]
    fn versions_are_contiguous_from_one() {
        for (index, (version, _)) in MIGRATIONS.iter().enumerate() {
            assert_eq!(*version, index as i64 + 1);
        }
        assert_eq!(SCHEMA_VERSION, MIGRATIONS.len() as i64);
    }
}
