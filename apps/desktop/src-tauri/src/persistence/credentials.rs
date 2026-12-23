use super::{EventStore, StoreError, StoreResult};
use rusqlite::{params, OptionalExtension};

impl EventStore {
    /// Store a local secret by reference, replacing any previous value.
    pub fn store_credential(&self, reference: &str, secret: &str) -> StoreResult<()> {
        let connection = self.connection()?;
        connection.execute(
            "INSERT INTO local_credentials(reference, secret, created_at, updated_at)
             VALUES (?1, ?2, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
             ON CONFLICT(reference) DO UPDATE
                 SET secret = excluded.secret, updated_at = excluded.updated_at",
            params![reference, secret],
        )?;
        Ok(())
    }

    pub fn load_credential(&self, reference: &str) -> StoreResult<String> {
        let connection = self.connection()?;
        connection
            .query_row(
                "SELECT secret FROM local_credentials WHERE reference = ?1",
                [reference],
                |row| row.get(0),
            )
            .optional()?
            .ok_or(StoreError::CredentialMissing)
    }

    /// Removing an absent credential succeeds, so disconnect flows stay idempotent.
    pub fn remove_credential(&self, reference: &str) -> StoreResult<()> {
        let connection = self.connection()?;
        connection.execute(
            "DELETE FROM local_credentials WHERE reference = ?1",
            [reference],
        )?;
        Ok(())
    }

    pub fn compare_exchange_mcp_credentials(
        &self,
        reference: &str,
        previous: Option<&str>,
        replacement: &str,
        configuration: Option<(&str, Option<&str>)>,
    ) -> StoreResult<bool> {
        let mut connection = self.connection()?;
        let transaction =
            connection.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let current: Option<String> = transaction
            .query_row(
                "SELECT secret FROM local_credentials WHERE reference = ?1",
                [reference],
                |row| row.get(0),
            )
            .optional()?;
        if current.as_deref() != previous {
            return Ok(false);
        }
        transaction.execute(
            "INSERT INTO local_credentials(reference, secret, created_at, updated_at)
             VALUES (?1, ?2, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
             ON CONFLICT(reference) DO UPDATE SET secret = excluded.secret, updated_at = excluded.updated_at",
            params![reference, replacement],
        )?;
        if let Some((key, secret)) = configuration {
            if let Some(secret) = secret {
                transaction.execute(
                    "INSERT INTO local_credentials(reference, secret, created_at, updated_at)
                     VALUES (?1, ?2, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
                     ON CONFLICT(reference) DO UPDATE SET secret = excluded.secret, updated_at = excluded.updated_at",
                    params![key, secret],
                )?;
            } else {
                transaction.execute("DELETE FROM local_credentials WHERE reference = ?1", [key])?;
            }
        }
        transaction.commit()?;
        Ok(true)
    }
}
