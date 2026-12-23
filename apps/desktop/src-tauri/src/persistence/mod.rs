use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::Path;
use std::sync::{Mutex, MutexGuard};

mod agent_runs;
mod checkpoints;
mod config;
mod credentials;
mod events;
mod schema;

pub use agent_runs::AgentRunStatus;
pub use config::REMEMBERED_SERVER_IDENTITY_KEY;
pub use schema::SCHEMA_VERSION;

#[derive(Debug, thiserror::Error)]
pub enum StoreError {
    #[error("SQLite event store failed: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("event store lock was poisoned")]
    Poisoned,
    #[error("event id {0} was reused with different content")]
    EventIdConflict(String),
    #[error("stored credential is missing")]
    CredentialMissing,
    #[error("invalid storage mode {0}")]
    InvalidStorageMode(String),
    #[error("agent run {0} conflicts with persisted history")]
    AgentRunConflict(String),
    #[error("agent run {0} is not in a valid state for this operation")]
    InvalidAgentRunState(String),
    #[error("the event store uses schema version {found}, but this build supports up to {supported}")]
    UnsupportedSchema { found: i64, supported: i64 },
}

pub type StoreResult<T> = Result<T, StoreError>;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EventRecord {
    pub id: String,
    pub outline_id: String,
    pub base_revision: i64,
    pub server_revision: Option<i64>,
    pub envelope: Value,
    pub status: String,
    pub superseded_by: Option<String>,
    pub created_at: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredEvent {
    pub local_sequence: i64,
    #[serde(flatten)]
    pub record: EventRecord,
}

impl std::ops::Deref for StoredEvent {
    type Target = EventRecord;
    fn deref(&self) -> &Self::Target {
        &self.record
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointRecord {
    pub id: String,
    pub outline_id: String,
    pub document_version: i64,
    pub schema_epoch: i64,
    pub local_sequence: i64,
    pub server_revision: i64,
    pub state_json: String,
    pub integrity_hash: String,
    pub created_at: String,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncState {
    pub outline_id: String,
    pub last_acked_revision: i64,
    pub last_pulled_revision: i64,
    pub server_instance_id: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StorageMode {
    Local,
    Server,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerConfiguration {
    pub origin: String,
    pub instance_id: String,
    pub credential_reference: String,
    pub outline_id: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentRunRecord {
    pub id: String,
    pub outline_id: String,
    pub snapshot: Value,
    pub status: String,
    pub attempt_count: i64,
    pub result_identity: Option<String>,
    pub result: Option<Value>,
    pub retry_of_run_id: Option<String>,
    pub cancel_requested_at: Option<String>,
    pub error_code: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentActivityRecord {
    pub run_id: String,
    pub sequence: i64,
    pub event: Value,
    pub created_at: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentRunHistoryRecord {
    pub run: AgentRunRecord,
    pub activity: Vec<AgentActivityRecord>,
}

impl StorageMode {
    fn as_str(self) -> &'static str {
        match self {
            Self::Local => "local",
            Self::Server => "server",
        }
    }
}

pub struct EventStore {
    connection: Mutex<Connection>,
    agent_recovery_done: std::sync::atomic::AtomicBool,
}

impl EventStore {
    pub fn open(path: impl AsRef<Path>) -> StoreResult<Self> {
        let path = path.as_ref();
        let connection = Connection::open(path)?;
        let store = Self::initialize(connection, true)?;
        restrict_to_owner(path);
        Ok(store)
    }

    pub fn open_in_memory() -> StoreResult<Self> {
        Self::initialize(Connection::open_in_memory()?, false)
    }

    fn initialize(connection: Connection, enable_wal: bool) -> StoreResult<Self> {
        connection.busy_timeout(std::time::Duration::from_secs(5))?;
        // Checked before any pragma that writes, so a database from a newer
        // build is left exactly as it was found.
        schema::refuse_newer(&connection)?;
        connection.pragma_update(None, "foreign_keys", "ON")?;
        if enable_wal {
            connection.pragma_update(None, "journal_mode", "WAL")?;
            connection.pragma_update(None, "synchronous", "NORMAL")?;
        }
        schema::migrate(&connection)?;
        Ok(Self {
            connection: Mutex::new(connection),
            agent_recovery_done: std::sync::atomic::AtomicBool::new(false),
        })
    }

    /// A panic while the connection was held unwinds through any open
    /// transaction, which rolls back, so the connection is still usable.
    fn connection(&self) -> StoreResult<MutexGuard<'_, Connection>> {
        Ok(crate::locks::lock(&self.connection))
    }
}

/// Local secrets live in this database, so keep it readable only by its owner.
#[cfg(unix)]
fn restrict_to_owner(path: &Path) {
    use std::os::unix::fs::PermissionsExt;
    for suffix in ["", "-wal", "-shm"] {
        let mut name = path.as_os_str().to_os_string();
        name.push(suffix);
        let _ = std::fs::set_permissions(
            std::path::PathBuf::from(name),
            std::fs::Permissions::from_mode(0o600),
        );
    }
}

#[cfg(not(unix))]
fn restrict_to_owner(_path: &Path) {}
