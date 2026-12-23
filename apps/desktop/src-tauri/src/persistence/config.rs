use super::{EventStore, ServerConfiguration, StorageMode, StoreError, StoreResult};
use rusqlite::{params, OptionalExtension, Transaction, TransactionBehavior};

/// Where the last disconnected server is remembered, so reconnecting can offer it.
pub const REMEMBERED_SERVER_IDENTITY_KEY: &str = "remembered_server_identity";

fn stored_server_configuration(
    transaction: &Transaction<'_>,
) -> StoreResult<Option<ServerConfiguration>> {
    transaction
        .query_row(
            "SELECT value FROM app_configuration WHERE key = 'server_configuration'",
            [],
            |row| row.get::<_, String>(0),
        )
        .optional()?
        .map(|json| {
            serde_json::from_str(&json)
                .map_err(|_| StoreError::InvalidStorageMode("invalid server configuration".into()))
        })
        .transpose()
}

fn write_storage_mode(transaction: &Transaction<'_>, mode: StorageMode) -> StoreResult<()> {
    transaction.execute(
        "INSERT INTO app_configuration(key, value) VALUES ('storage_mode', ?1)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        [mode.as_str()],
    )?;
    Ok(())
}

impl EventStore {
    pub fn storage_mode(&self) -> StoreResult<StorageMode> {
        let value: String = self.connection()?.query_row(
            "SELECT value FROM app_configuration WHERE key = 'storage_mode'",
            [],
            |row| row.get(0),
        )?;
        match value.as_str() {
            "local" => Ok(StorageMode::Local),
            "server" => Ok(StorageMode::Server),
            other => Err(StoreError::InvalidStorageMode(other.to_string())),
        }
    }

    pub fn set_storage_mode(&self, mode: StorageMode) -> StoreResult<()> {
        self.connection()?.execute(
            "INSERT INTO app_configuration(key, value) VALUES ('storage_mode', ?1)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            [mode.as_str()],
        )?;
        Ok(())
    }

    pub fn get_or_create_identity(&self, key: &str, prefix: &str) -> StoreResult<String> {
        let generated = format!("{}_{}", prefix, uuid::Uuid::new_v4());
        let connection = self.connection()?;
        connection.execute(
            "INSERT OR IGNORE INTO app_configuration(key, value) VALUES (?1, ?2)",
            params![key, generated],
        )?;
        connection
            .query_row(
                "SELECT value FROM app_configuration WHERE key = ?1",
                [key],
                |row| row.get(0),
            )
            .map_err(StoreError::from)
    }

    pub fn server_configuration(&self) -> StoreResult<Option<ServerConfiguration>> {
        let value = self
            .connection()?
            .query_row(
                "SELECT value FROM app_configuration WHERE key = 'server_configuration'",
                [],
                |row| row.get::<_, String>(0),
            )
            .optional()?;
        value
            .map(|json| {
                serde_json::from_str(&json).map_err(|_| {
                    StoreError::InvalidStorageMode("invalid server configuration".into())
                })
            })
            .transpose()
    }

    pub fn set_server_configuration(&self, configuration: &ServerConfiguration) -> StoreResult<()> {
        let value = serde_json::to_string(configuration).expect("server configuration serializes");
        self.connection()?.execute(
            "INSERT INTO app_configuration(key, value) VALUES ('server_configuration', ?1)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            [value],
        )?;
        Ok(())
    }

    pub fn clear_server_configuration(&self) -> StoreResult<()> {
        self.connection()?.execute(
            "DELETE FROM app_configuration WHERE key = 'server_configuration'",
            [],
        )?;
        Ok(())
    }

    /// Stores a server connection as one transaction: the device credential,
    /// the server configuration and, when `mode` is given, the storage mode.
    /// The credential of a connection this one replaces is removed in the same
    /// transaction, so no credential outlives the configuration that names it.
    ///
    /// `None` keeps the current storage mode. Enrollment uses that because the
    /// store stays local until the outline has been seeded.
    pub fn install_server_connection(
        &self,
        configuration: &ServerConfiguration,
        secret: &str,
        mode: Option<StorageMode>,
    ) -> StoreResult<()> {
        let value = serde_json::to_string(configuration).expect("server configuration serializes");
        let mut connection = self.connection()?;
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        // An unreadable previous configuration names no credential to remove.
        let previous = stored_server_configuration(&transaction).ok().flatten();
        if let Some(previous) = previous {
            if previous.credential_reference != configuration.credential_reference {
                transaction.execute(
                    "DELETE FROM local_credentials WHERE reference = ?1",
                    [&previous.credential_reference],
                )?;
            }
        }
        transaction.execute(
            "INSERT INTO local_credentials(reference, secret, created_at, updated_at)
             VALUES (?1, ?2, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
             ON CONFLICT(reference) DO UPDATE
                 SET secret = excluded.secret, updated_at = excluded.updated_at",
            params![configuration.credential_reference, secret],
        )?;
        transaction.execute(
            "INSERT INTO app_configuration(key, value) VALUES ('server_configuration', ?1)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            [value],
        )?;
        if let Some(mode) = mode {
            write_storage_mode(&transaction, mode)?;
        }
        transaction.commit()?;
        Ok(())
    }

    /// Removes the server connection as one transaction: the device credential
    /// and the server configuration go, and the storage mode returns to local.
    /// When a connection existed, `remember` describes it and that text is kept
    /// under `REMEMBERED_SERVER_IDENTITY_KEY` in the same transaction.
    ///
    /// Returns the removed configuration. Without a connection this only
    /// resets the storage mode, so disconnecting twice is harmless.
    pub fn remove_server_connection(
        &self,
        remember: impl FnOnce(&ServerConfiguration) -> String,
    ) -> StoreResult<Option<ServerConfiguration>> {
        let mut connection = self.connection()?;
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let previous = stored_server_configuration(&transaction)?;
        if let Some(previous) = &previous {
            transaction.execute(
                "INSERT INTO app_configuration(key, value) VALUES (?1, ?2)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                params![REMEMBERED_SERVER_IDENTITY_KEY, remember(previous)],
            )?;
            transaction.execute(
                "DELETE FROM local_credentials WHERE reference = ?1",
                [&previous.credential_reference],
            )?;
        }
        transaction.execute(
            "DELETE FROM app_configuration WHERE key = 'server_configuration'",
            [],
        )?;
        write_storage_mode(&transaction, StorageMode::Local)?;
        transaction.commit()?;
        Ok(previous)
    }

    pub fn app_configuration_value(&self, key: &str) -> StoreResult<Option<String>> {
        self.connection()?
            .query_row(
                "SELECT value FROM app_configuration WHERE key = ?1",
                [key],
                |row| row.get(0),
            )
            .optional()
            .map_err(StoreError::from)
    }

    pub fn set_app_configuration_value(&self, key: &str, value: &str) -> StoreResult<()> {
        self.connection()?.execute(
            "INSERT INTO app_configuration(key, value) VALUES (?1, ?2)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![key, value],
        )?;
        Ok(())
    }
}
