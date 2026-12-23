use crate::assets::{AssetMetadata, AssetStore, MAX_ASSET_BYTES};
use crate::persistence::{
    AgentActivityRecord, AgentRunHistoryRecord, AgentRunRecord, CheckpointRecord, EventRecord,
    EventStore, StorageMode, StoredEvent, SyncState,
};
use crate::errors::CommandError;
use base64::Engine;

pub struct NativeState {
    pub event_store: EventStore,
    pub asset_store: AssetStore,
    pub agent_sessions_dir: std::path::PathBuf,
    pub http_client: reqwest::Client,
}

const SERVER_AGENT_CONFIGURATION_MIRROR_KEY: &str = "server_agent_configuration_mirror";
const REMEMBERED_SERVER_RUNS_KEY: &str = "remembered_server_runs";
const SERVER_PROVISIONING_STATE_KEY: &str = "server_provisioning_state";
use crate::persistence::REMEMBERED_SERVER_IDENTITY_KEY;

fn json_configuration(
    state: &NativeState,
    key: &str,
) -> Result<Option<serde_json::Value>, CommandError> {
    state.event_store.app_configuration_value(key)
        .map_err(command_error)?
        .map(|value| serde_json::from_str(&value).map_err(command_error))
        .transpose()
}

fn set_json_configuration(
    state: &NativeState,
    key: &str,
    value: serde_json::Value,
) -> Result<(), CommandError> {
    state.event_store.set_app_configuration_value(
        key,
        &serde_json::to_string(&value).map_err(command_error)?,
    ).map_err(command_error)
}

#[tauri::command]
pub async fn server_agent_configuration_mirror(app: tauri::AppHandle) -> Result<Option<serde_json::Value>, CommandError> {
    blocking(&app, move |state| {
        json_configuration(state, SERVER_AGENT_CONFIGURATION_MIRROR_KEY)
    })
    .await
}

#[tauri::command]
pub async fn server_agent_set_configuration_mirror(
    app: tauri::AppHandle,
    mirror: serde_json::Value,
) -> Result<(), CommandError> {
    blocking(&app, move |state| {
        set_json_configuration(state, SERVER_AGENT_CONFIGURATION_MIRROR_KEY, mirror)
    })
    .await
}

#[tauri::command]
pub async fn server_agent_remembered_runs(app: tauri::AppHandle) -> Result<Option<serde_json::Value>, CommandError> {
    blocking(&app, move |state| {
        json_configuration(state, REMEMBERED_SERVER_RUNS_KEY)
    })
    .await
}

#[tauri::command]
pub async fn server_agent_set_remembered_runs(
    app: tauri::AppHandle,
    runs: serde_json::Value,
) -> Result<(), CommandError> {
    blocking(&app, move |state| {
        set_json_configuration(state, REMEMBERED_SERVER_RUNS_KEY, runs)
    })
    .await
}

#[tauri::command]
pub async fn server_provisioning_state(app: tauri::AppHandle) -> Result<Option<serde_json::Value>, CommandError> {
    blocking(&app, move |state| {
        json_configuration(state, SERVER_PROVISIONING_STATE_KEY)
    })
    .await
}

#[tauri::command]
pub async fn server_set_provisioning_state(
    app: tauri::AppHandle,
    progress: serde_json::Value,
) -> Result<(), CommandError> {
    blocking(&app, move |state| {
        set_json_configuration(state, SERVER_PROVISIONING_STATE_KEY, progress)
    })
    .await
}

#[tauri::command]
pub async fn remembered_server_identity(app: tauri::AppHandle) -> Result<Option<serde_json::Value>, CommandError> {
    blocking(&app, move |state| {
        json_configuration(state, REMEMBERED_SERVER_IDENTITY_KEY)
    })
    .await
}

#[tauri::command]
pub async fn set_remembered_server_identity(
    app: tauri::AppHandle,
    identity: serde_json::Value,
) -> Result<(), CommandError> {
    blocking(&app, move |state| {
        set_json_configuration(state, REMEMBERED_SERVER_IDENTITY_KEY, identity)
    })
    .await
}

fn command_error(error: impl Into<CommandError>) -> CommandError {
    error.into()
}

/// Runs `work` on the blocking pool so neither the main thread nor an async
/// runtime worker waits on SQLite or the filesystem. Managed state is resolved
/// inside the task from the application handle.
pub(crate) async fn blocking_with_app<T, E, F>(
    app: &tauri::AppHandle,
    work: F,
) -> Result<T, CommandError>
where
    F: FnOnce(&tauri::AppHandle) -> Result<T, E> + Send + 'static,
    T: Send + 'static,
    E: Into<CommandError> + Send + 'static,
{
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || work(&app))
        .await
        .map_err(|error| CommandError::internal(format!("storage task failed: {error}")))?
        .map_err(Into::into)
}

/// `blocking_with_app` for work that only needs the stores.
pub(crate) async fn blocking<T, E, F>(app: &tauri::AppHandle, work: F) -> Result<T, CommandError>
where
    F: FnOnce(&NativeState) -> Result<T, E> + Send + 'static,
    T: Send + 'static,
    E: Into<CommandError> + Send + 'static,
{
    use tauri::Manager;
    blocking_with_app(app, move |app| work(&app.state::<NativeState>())).await
}

fn validate_local_credential_reference(reference: &str) -> Result<(), CommandError> {
    if matches!(reference, "local-openai" | "local-openai-codex" | "local-anthropic" | "local-openrouter" | "local-opencode-go") {
        return Ok(());
    }

    if let Some(id) = reference
        .strip_prefix("forage-mcp/")
        .and_then(|value| value.strip_suffix("/configuration"))
    {
        if !id.is_empty()
            && id.len() <= 80
            && id.chars().next().is_some_and(|character| character.is_ascii_alphanumeric())
            && id.chars().all(|character| character.is_ascii_alphanumeric() || matches!(character, '.' | '_' | '-'))
        {
            return Ok(());
        }
        return Err(CommandError::invalid_argument("invalid local credential reference"));
    }

    let Some(scoped) = reference.strip_prefix("forage-extension/") else {
        return Err(CommandError::invalid_argument("invalid local credential reference"));
    };
    let Some((installation_id, setting_key)) = scoped.split_once('/') else {
        return Err(CommandError::invalid_argument("invalid local credential reference"));
    };
    let installation_is_valid = !installation_id.is_empty()
        && installation_id.len() <= 128
        && installation_id
            .chars()
            .next()
            .is_some_and(|character| character.is_ascii_alphanumeric())
        && installation_id.chars().all(|character| {
            character.is_ascii_alphanumeric() || matches!(character, '.' | '_' | ':' | '-')
        });
    let setting_is_valid = !setting_key.is_empty()
        && setting_key.len() <= 64
        && setting_key
            .chars()
            .next()
            .is_some_and(|character| character.is_ascii_lowercase())
        && setting_key
            .chars()
            .all(|character| {
                character.is_ascii_lowercase()
                    || character.is_ascii_digit()
                    || character == '_'
            });
    if installation_is_valid && setting_is_valid {
        Ok(())
    } else {
        Err(CommandError::invalid_argument("invalid local credential reference"))
    }
}

#[cfg(test)]
mod local_credential_reference_tests {
    use super::validate_local_credential_reference;

    #[test]
    fn accepts_model_and_scoped_extension_references() {
        assert!(validate_local_credential_reference("local-openai").is_ok());
        assert!(validate_local_credential_reference("local-openai-codex").is_ok());
        for provider in ["anthropic", "openrouter", "opencode-go"] {
            assert!(validate_local_credential_reference(&format!("local-{provider}")).is_ok());
        }
        assert!(validate_local_credential_reference(
            "forage-extension/installation-1/api_token"
        )
        .is_ok());
    }

    #[test]
    fn accepts_only_connection_scoped_mcp_configuration_references() {
        assert!(validate_local_credential_reference("forage-mcp/connection-1/configuration").is_ok());
        for reference in [
            "mcp-connection-1",
            "forage-mcp//configuration",
            "forage-mcp/../configuration",
            "forage-mcp/connection-1/token",
            "forage-mcp/connection-1/configuration/extra",
            "forage-mcp/connection-1/nested/configuration",
        ] {
            assert!(validate_local_credential_reference(reference).is_err(), "accepted {reference}");
        }
    }

    #[test]
    fn a_rejected_reference_is_an_invalid_argument_with_the_existing_text() {
        let error = validate_local_credential_reference("extension-secret").unwrap_err();
        assert_eq!(error.code, crate::errors::ErrorCode::InvalidArgument);
        assert_eq!(error.message, "invalid local credential reference");
    }

    #[test]
    fn rejects_unscoped_or_malformed_extension_references() {
        for reference in [
            "extension-secret",
            "forage-extension//api_token",
            "forage-extension/installation-1/ApiToken",
            "forage-extension/installation-1/api/token",
            "forage-extension/../api_token",
        ] {
            assert!(
                validate_local_credential_reference(reference).is_err(),
                "accepted {reference}"
            );
        }
    }
}

#[tauri::command]
pub async fn asset_ingest_data_url(
    app: tauri::AppHandle,
    data_url: String,
) -> Result<AssetMetadata, CommandError> {
    blocking(&app, move |state| {
        if data_url.len() > (MAX_ASSET_BYTES * 4 / 3) + 128 {
            return Err(CommandError::invalid_argument("generated image exceeds the allowed encoded size"));
        }
        let (header, encoded) = data_url
            .split_once(',')
            .ok_or_else(|| CommandError::invalid_argument("invalid generated image data URL"))?;
        let media_type = header
            .strip_prefix("data:")
            .and_then(|value| value.strip_suffix(";base64"))
            .ok_or_else(|| CommandError::invalid_argument("invalid generated image data URL"))?;
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(encoded)
            .map_err(|error| CommandError::invalid_argument(error.to_string()))?;
        state
            .asset_store
            .ingest(&bytes, Some(media_type))
            .map_err(command_error)
    })
    .await
}

/// The asset's raw bytes as a binary response, read and hash-checked once.
#[tauri::command]
pub async fn asset_read(
    app: tauri::AppHandle,
    asset_id: String,
) -> Result<tauri::ipc::Response, CommandError> {
    blocking(&app, move |state| {
        state
            .asset_store
            .read_verified(&asset_id)
            .map(tauri::ipc::Response::new)
    })
    .await
}

#[tauri::command]
pub async fn asset_metadata(
    app: tauri::AppHandle,
    asset_id: String,
) -> Result<AssetMetadata, CommandError> {
    blocking(&app, move |state| state.asset_store.metadata_for(&asset_id)).await
}

#[tauri::command]
pub async fn event_store_append(
    app: tauri::AppHandle,
    event: EventRecord,
) -> Result<i64, CommandError> {
    blocking(&app, move |state| {
        state.event_store.append(&event).map_err(command_error)
    })
    .await
}

/// Events after `local_sequence` in sequence order. With `limit`, at most that
/// many; a page shorter than `limit` is the last one, and the next page starts
/// after the final event's sequence.
#[tauri::command]
pub async fn event_store_events_after(
    app: tauri::AppHandle,
    outline_id: String,
    local_sequence: i64,
    limit: Option<u32>,
) -> Result<Vec<StoredEvent>, CommandError> {
    blocking(&app, move |state| match limit {
        Some(limit) => state
            .event_store
            .events_after_sequence_page(&outline_id, local_sequence, limit),
        None => state
            .event_store
            .events_after_sequence(&outline_id, local_sequence),
    })
    .await
}

#[tauri::command]
pub async fn event_store_events_before(
    app: tauri::AppHandle,
    outline_id: String,
    local_sequence: i64,
    limit: i64,
) -> Result<Vec<StoredEvent>, CommandError> {
    blocking(&app, move |state| {
        state
            .event_store
            .events_before_sequence(&outline_id, local_sequence, limit)
            .map_err(command_error)
    })
    .await
}

#[tauri::command]
pub async fn event_store_pending(
    app: tauri::AppHandle,
    outline_id: String,
    limit: i64,
) -> Result<Vec<StoredEvent>, CommandError> {
    blocking(&app, move |state| {
        state
            .event_store
            .pending_events(&outline_id, limit)
            .map_err(command_error)
    })
    .await
}

#[tauri::command]
pub async fn event_store_acknowledge(
    app: tauri::AppHandle,
    outline_id: String,
    acknowledgements: Vec<(String, i64)>,
) -> Result<(), CommandError> {
    blocking(&app, move |state| {
        let borrowed = acknowledgements
            .iter()
            .map(|(event_id, revision)| (event_id.as_str(), *revision))
            .collect::<Vec<_>>();
        state
            .event_store
            .acknowledge_batch(&outline_id, &borrowed)
            .map_err(command_error)
    })
    .await
}

#[tauri::command]
pub async fn event_store_supersede(
    app: tauri::AppHandle,
    event_id: String,
    replacement_id: String,
) -> Result<(), CommandError> {
    blocking(&app, move |state| {
        state
            .event_store
            .supersede(&event_id, &replacement_id)
            .map_err(command_error)
    })
    .await
}

#[tauri::command]
pub async fn event_store_commit_rebase(
    app: tauri::AppHandle,
    outline_id: String,
    pulled_events: Vec<EventRecord>,
    replacements: Vec<(String, EventRecord)>,
    pulled_revision: i64,
    acknowledgements: Vec<(String, i64)>,
) -> Result<(), CommandError> {
    blocking(&app, move |state| {
        let borrowed_acknowledgements = acknowledgements
            .iter()
            .map(|(event_id, revision)| (event_id.as_str(), *revision))
            .collect::<Vec<_>>();
        state
            .event_store
            .commit_rebase(
                &outline_id,
                &pulled_events,
                &replacements,
                pulled_revision,
                &borrowed_acknowledgements,
            )
            .map_err(command_error)
    })
    .await
}

#[tauri::command]
pub async fn event_store_save_checkpoint(
    app: tauri::AppHandle,
    checkpoint: CheckpointRecord,
) -> Result<(), CommandError> {
    blocking(&app, move |state| {
        state
            .event_store
            .save_checkpoint(&checkpoint)
            .map_err(command_error)
    })
    .await
}

#[tauri::command]
pub async fn event_store_latest_checkpoint(
    app: tauri::AppHandle,
    outline_id: String,
    document_version: i64,
    schema_epoch: i64,
) -> Result<Option<CheckpointRecord>, CommandError> {
    blocking(&app, move |state| {
        state
            .event_store
            .latest_compatible_checkpoint(&outline_id, document_version, schema_epoch)
            .map_err(command_error)
    })
    .await
}

#[tauri::command]
pub async fn event_store_sync_state(
    app: tauri::AppHandle,
    outline_id: String,
) -> Result<SyncState, CommandError> {
    blocking(&app, move |state| {
        state
            .event_store
            .sync_state(&outline_id)
            .map_err(command_error)
    })
    .await
}

#[tauri::command]
pub async fn event_store_record_pulled(
    app: tauri::AppHandle,
    outline_id: String,
    revision: i64,
) -> Result<(), CommandError> {
    blocking(&app, move |state| {
        state
            .event_store
            .record_pulled_revision(&outline_id, revision)
            .map_err(command_error)
    })
    .await
}

#[tauri::command]
pub async fn event_store_seed_attempt(
    app: tauri::AppHandle,
    outline_id: String,
) -> Result<Option<CheckpointRecord>, CommandError> {
    blocking(&app, move |state| {
        state
            .event_store
            .seed_attempt(&outline_id)
            .map_err(command_error)
    })
    .await
}

#[tauri::command]
pub async fn event_store_set_seed_attempt(
    app: tauri::AppHandle,
    attempt: Option<CheckpointRecord>,
) -> Result<(), CommandError> {
    blocking(&app, move |state| {
        state
            .event_store
            .set_seed_attempt(attempt.as_ref())
            .map_err(command_error)
    })
    .await
}

#[tauri::command]
pub async fn event_store_mark_seeded(
    app: tauri::AppHandle,
    outline_id: String,
    checkpoint: CheckpointRecord,
) -> Result<(), CommandError> {
    blocking(&app, move |state| {
        state
            .event_store
            .mark_seeded(&outline_id, &checkpoint)
            .map_err(command_error)
    })
    .await
}

#[tauri::command]
pub async fn event_store_storage_mode(app: tauri::AppHandle) -> Result<StorageMode, CommandError> {
    blocking(&app, move |state| {
        state.event_store.storage_mode().map_err(command_error)
    })
    .await
}

#[tauri::command]
pub async fn event_store_set_storage_mode(
    app: tauri::AppHandle,
    mode: StorageMode,
) -> Result<(), CommandError> {
    blocking(&app, move |state| {
        state
            .event_store
            .set_storage_mode(mode)
            .map_err(command_error)
    })
    .await
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalIdentity {
    pub outline_id: String,
    pub actor_id: String,
    pub device_id: String,
}

#[tauri::command]
pub async fn event_store_identity(app: tauri::AppHandle) -> Result<LocalIdentity, CommandError> {
    blocking(&app, move |state| {
        Ok::<_, CommandError>(LocalIdentity {
            outline_id: state
                .event_store
                .get_or_create_identity("outline_id", "outline")
                .map_err(command_error)?,
            actor_id: state
                .event_store
                .get_or_create_identity("actor_id", "owner")
                .map_err(command_error)?,
            device_id: state
                .event_store
                .get_or_create_identity("device_id", "device")
                .map_err(command_error)?,
        })
    })
    .await
}

#[tauri::command]
pub async fn agent_run_admit(app: tauri::AppHandle, run: AgentRunRecord) -> Result<(), CommandError> {
    blocking(&app, move |state| {
        state
            .event_store
            .admit_agent_run(&run)
            .map_err(command_error)
    })
    .await
}

#[tauri::command]
pub async fn agent_run_get(
    app: tauri::AppHandle,
    run_id: String,
) -> Result<Option<AgentRunRecord>, CommandError> {
    blocking(&app, move |state| {
        state.event_store.agent_run(&run_id).map_err(command_error)
    })
    .await
}

#[tauri::command]
pub async fn agent_run_begin_attempt(
    app: tauri::AppHandle,
    run_id: String,
    started_at: String,
) -> Result<i64, CommandError> {
    blocking(&app, move |state| {
        state
            .event_store
            .begin_agent_attempt(&run_id, &started_at)
            .map_err(command_error)
    })
    .await
}

#[tauri::command]
pub async fn agent_run_append_activity(
    app: tauri::AppHandle,
    run_id: String,
    event: serde_json::Value,
    created_at: String,
) -> Result<i64, CommandError> {
    blocking(&app, move |state| {
        state
            .event_store
            .append_agent_activity(&run_id, &event, &created_at)
            .map_err(command_error)
    })
    .await
}

#[tauri::command]
pub async fn agent_run_activity_after(
    app: tauri::AppHandle,
    run_id: String,
    after_sequence: i64,
    limit: i64,
) -> Result<Vec<AgentActivityRecord>, CommandError> {
    blocking(&app, move |state| {
        state
            .event_store
            .agent_activity_after(&run_id, after_sequence, limit)
            .map_err(command_error)
    })
    .await
}

#[tauri::command]
pub async fn agent_run_recent(
    app: tauri::AppHandle,
    outline_id: String,
    limit: i64,
) -> Result<Vec<AgentRunHistoryRecord>, CommandError> {
    blocking(&app, move |state| {
        state
            .event_store
            .recent_agent_runs(&outline_id, limit)
            .map_err(command_error)
    })
    .await
}

#[tauri::command]
pub async fn agent_runs_clear(app: tauri::AppHandle, outline_id: String) -> Result<usize, CommandError> {
    blocking(&app, move |state| {
        let removed = state
            .event_store
            .clear_agent_runs(&outline_id)
            .map_err(command_error)?;
        // The history is already gone; a file left behind is pruned at next startup.
        if let Err(error) =
            crate::agent_sessions::prune_orphaned(&state.event_store, &state.agent_sessions_dir)
        {
            eprintln!("failed to delete cleared agent session files: {error}");
        }
        Ok::<_, CommandError>(removed)
    })
    .await
}

#[tauri::command]
pub async fn agent_run_cancel(
    app: tauri::AppHandle,
    run_id: String,
    cancelled_at: String,
) -> Result<(), CommandError> {
    blocking(&app, move |state| {
        state
            .event_store
            .cancel_agent_run(&run_id, &cancelled_at)
            .map_err(command_error)
    })
    .await
}

#[tauri::command]
pub async fn agent_run_settle(
    app: tauri::AppHandle,
    run_id: String,
    status: String,
    result_identity: Option<String>,
    result: Option<serde_json::Value>,
    error_code: Option<String>,
    settled_at: String,
) -> Result<(), CommandError> {
    blocking(&app, move |state| {
        state
            .event_store
            .settle_agent_run(
                &run_id,
                &status,
                result_identity.as_deref(),
                result.as_ref(),
                error_code.as_deref(),
                &settled_at,
            )
            .map_err(command_error)
    })
    .await
}

#[tauri::command]
pub async fn agent_run_place_result(
    app: tauri::AppHandle,
    run_id: String,
    placed_at: String,
) -> Result<(), CommandError> {
    blocking(&app, move |state| {
        state
            .event_store
            .place_agent_run_result(&run_id, &placed_at)
            .map_err(command_error)
    })
    .await
}

#[tauri::command]
pub async fn agent_run_retry(
    app: tauri::AppHandle,
    original_run_id: String,
    run: AgentRunRecord,
) -> Result<(), CommandError> {
    blocking(&app, move |state| {
        state
            .event_store
            .retry_agent_run(&original_run_id, &run)
            .map_err(command_error)
    })
    .await
}

#[tauri::command]
pub async fn agent_run_interrupt_unfinished(
    app: tauri::AppHandle,
    interrupted_at: String,
) -> Result<usize, CommandError> {
    blocking(&app, move |state| {
        state
            .event_store
            .interrupt_unfinished_agent_runs(&interrupted_at)
            .map_err(command_error)
    })
    .await
}

#[tauri::command]
pub async fn local_credential_store(
    app: tauri::AppHandle,
    reference: String,
    secret: String,
) -> Result<(), CommandError> {
    blocking(&app, move |state| {
        validate_local_credential_reference(&reference)?;
        if secret.is_empty() || secret.len() > 100_000 {
            return Err(CommandError::invalid_argument("invalid local credential secret"));
        }
        state
            .event_store
            .store_credential(&reference, &secret)
            .map_err(command_error)
    })
    .await
}

#[tauri::command]
pub async fn local_credential_load(
    app: tauri::AppHandle,
    reference: String,
) -> Result<String, CommandError> {
    blocking(&app, move |state| {
        validate_local_credential_reference(&reference)?;
        state
            .event_store
            .load_credential(&reference)
            .map_err(command_error)
    })
    .await
}

#[tauri::command]
pub async fn local_credential_remove(
    app: tauri::AppHandle,
    reference: String,
) -> Result<(), CommandError> {
    blocking(&app, move |state| {
        validate_local_credential_reference(&reference)?;
        state
            .event_store
            .remove_credential(&reference)
            .map_err(command_error)
    })
    .await
}
