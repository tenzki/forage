//! Tauri adapters for the server connection. Each command validates its
//! arguments, builds a `ServerClient` from managed state and maps the typed
//! error to the text the frontend has always received.

use crate::commands::{blocking, NativeState};
use crate::errors::{CommandError, ErrorCode};
use crate::locks::lock;
use crate::server_client::{
    ServerClient, MAX_AGENT_RESPONSE_BYTES, MAX_STATUS_BYTES,
};
use reqwest::Method;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager, State};

fn text(error: impl Into<CommandError>) -> CommandError {
    error.into()
}

/// The client for the stored connection. The store is read off the async runtime.
async fn connected(app: &AppHandle) -> Result<ServerClient, CommandError> {
    blocking(app, |native| {
        ServerClient::connect(&native.http_client, &native.event_store).map_err(text)
    })
    .await
}

async fn agent_request(
    app: &AppHandle,
    method: Method,
    suffix: &str,
    body: Option<Value>,
    maximum: usize,
) -> Result<Value, CommandError> {
    connected(app)
        .await?
        .outline_request(method, suffix, body, maximum)
        .await
        .map_err(text)
}

/// In-flight provider connection attempts that the user may cancel, plus
/// cancellations that arrived before their request registered.
#[derive(Default)]
pub struct ProviderRequests(Mutex<ProviderRequestTable>);

#[derive(Default)]
struct ProviderRequestTable {
    pending: BTreeMap<String, tokio::sync::oneshot::Sender<()>>,
    cancelled: BTreeMap<String, Instant>,
}

impl ProviderRequests {
    const CAPACITY: usize = 32;
    const CANCELLATION_MEMORY: Duration = Duration::from_secs(30);

    fn register(&self, id: &str) -> Result<tokio::sync::oneshot::Receiver<()>, CommandError> {
        let mut requests = lock(&self.0);
        requests
            .cancelled
            .retain(|_, time| time.elapsed() < Self::CANCELLATION_MEMORY);
        if requests.cancelled.remove(id).is_some() {
            return Err(CommandError::new(ErrorCode::Cancelled, "Provider connection cancelled."));
        }
        if requests.pending.len() >= Self::CAPACITY || requests.pending.contains_key(id) {
            return Err(CommandError::new(ErrorCode::Busy, "provider connection is already busy"));
        }
        let (sender, receiver) = tokio::sync::oneshot::channel();
        requests.pending.insert(id.to_string(), sender);
        Ok(receiver)
    }

    fn cancel(&self, id: String) {
        let mut requests = lock(&self.0);
        requests
            .cancelled
            .retain(|_, time| time.elapsed() < Self::CANCELLATION_MEMORY);
        if let Some(sender) = requests.pending.remove(&id) {
            let _ = sender.send(());
        } else if requests.cancelled.len() < Self::CAPACITY {
            requests.cancelled.insert(id, Instant::now());
        }
    }

    fn finish(&self, id: &str) {
        lock(&self.0).pending.remove(id);
    }
}

/// Forgets a registered request when its command ends, however it ends.
struct ProviderRequestGuard<'a>(&'a ProviderRequests, String);

impl Drop for ProviderRequestGuard<'_> {
    fn drop(&mut self) {
        self.0.finish(&self.1);
    }
}

#[tauri::command]
pub async fn server_enroll(
    state: State<'_, NativeState>,
    origin: String,
    device_token: String,
) -> Result<Value, CommandError> {
    ServerClient::enroll(&state.http_client, &state.event_store, &origin, &device_token)
        .await
        .map_err(text)
}

#[tauri::command]
pub async fn server_seed_outline(app: AppHandle, document_state: Value) -> Result<Value, CommandError> {
    let client = connected(&app).await?;
    client
        .seed_outline(&app.state::<NativeState>().asset_store, document_state)
        .await
        .map_err(text)
}

#[tauri::command]
pub async fn server_test_connection(app: AppHandle) -> Result<Value, CommandError> {
    connected(&app).await?.test_connection().await.map_err(text)
}

/// What the user's connection test runs. Unlike `server_test_connection`, it uses the token.
#[tauri::command]
pub async fn server_verify_connection(app: AppHandle) -> Result<(), CommandError> {
    connected(&app).await?.verify_connection().await.map_err(text)
}

#[tauri::command]
pub async fn server_checkpoint(
    app: AppHandle,
    with_assets: Option<bool>,
) -> Result<Value, CommandError> {
    let client = connected(&app).await?;
    if with_assets.unwrap_or(false) {
        client
            .checkpoint_with_assets(&app.state::<NativeState>().asset_store)
            .await
    } else {
        client.checkpoint().await
    }
    .map_err(text)
}

#[tauri::command]
pub async fn server_pull_events(
    app: AppHandle,
    after_revision: i64,
    limit: i64,
) -> Result<Value, CommandError> {
    let client = connected(&app).await?;
    client
        .pull_events(&app.state::<NativeState>().asset_store, after_revision, limit)
        .await
        .map_err(text)
}

#[tauri::command]
pub async fn server_push_events(
    app: AppHandle,
    base_revision: i64,
    events: Vec<Value>,
) -> Result<Value, CommandError> {
    if events.is_empty() || events.len() > 100 {
        return Err(CommandError::invalid_argument("event batch must contain 1 to 100 events"));
    }
    let client = connected(&app).await?;
    client
        .push_events(&app.state::<NativeState>().asset_store, base_revision, events)
        .await
        .map_err(text)
}

#[tauri::command]
pub async fn server_upload_asset(app: AppHandle, asset_id: String) -> Result<Value, CommandError> {
    let client = connected(&app).await?;
    client
        .upload_asset(&app.state::<NativeState>().asset_store, &asset_id)
        .await
        .map_err(text)
}

#[tauri::command]
pub async fn server_download_asset(app: AppHandle, asset_id: String) -> Result<Value, CommandError> {
    let client = connected(&app).await?;
    client
        .download_asset(&app.state::<NativeState>().asset_store, &asset_id)
        .await
        .map_err(text)
}

#[tauri::command]
pub async fn server_disconnect(app: AppHandle) -> Result<(), CommandError> {
    let disconnected_at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(CommandError::internal)?
        .as_millis();
    blocking(&app, move |native| {
        native
            .event_store
            .remove_server_connection(|configuration| {
                json!({
                    "version": 1,
                    "origin": configuration.origin,
                    "instanceId": configuration.instance_id,
                    "outlineId": configuration.outline_id,
                    "disconnectedAtEpochMs": disconnected_at,
                })
                .to_string()
            })
            .map(|_| ())
            .map_err(text)
    })
    .await
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerConnectionInfo {
    pub origin: String,
    pub instance_id: String,
    pub outline_id: String,
}

#[tauri::command]
pub async fn server_connection_info(
    app: AppHandle,
) -> Result<Option<ServerConnectionInfo>, CommandError> {
    blocking(&app, |native| {
        Ok::<_, CommandError>(native
            .event_store
            .server_configuration()
            .map_err(text)?
            .map(|configuration| ServerConnectionInfo {
                origin: configuration.origin,
                instance_id: configuration.instance_id,
                outline_id: configuration.outline_id,
            }))
    })
    .await
}

#[tauri::command]
pub async fn server_agent_configuration(app: AppHandle) -> Result<Value, CommandError> {
    agent_request(
        &app,
        Method::GET,
        "agent-configuration",
        None,
        MAX_AGENT_RESPONSE_BYTES,
    )
    .await
}

#[tauri::command]
pub async fn server_agent_publish_configuration(
    app: AppHandle,
    request: Value,
) -> Result<Value, CommandError> {
    agent_request(
        &app,
        Method::PUT,
        "agent-configuration",
        Some(request),
        MAX_AGENT_RESPONSE_BYTES,
    )
    .await
}

#[tauri::command]
pub async fn server_agent_compute_profile(app: AppHandle) -> Result<Value, CommandError> {
    agent_request(&app, Method::GET, "compute-profile", None, MAX_STATUS_BYTES).await
}

#[tauri::command]
pub async fn server_mcp_inventory(app: AppHandle) -> Result<Value, CommandError> {
    agent_request(&app, Method::GET, "mcp-inventory", None, MAX_AGENT_RESPONSE_BYTES).await
}

#[tauri::command]
pub async fn server_agent_publish_compute_profile(
    app: AppHandle,
    request: Value,
) -> Result<Value, CommandError> {
    agent_request(&app, Method::PUT, "compute-profile", Some(request), MAX_STATUS_BYTES).await
}

#[tauri::command]
pub async fn server_agent_readiness(app: AppHandle) -> Result<Value, CommandError> {
    agent_request(&app, Method::GET, "readiness", None, MAX_STATUS_BYTES).await
}

#[tauri::command]
pub async fn server_outline_search(
    app: AppHandle,
    query: String,
    limit: i64,
) -> Result<Value, CommandError> {
    if query.len() > 500 {
        return Err(CommandError::invalid_argument("search query is too long"));
    }
    let endpoint = {
        let mut encoded = url::form_urlencoded::Serializer::new(String::new());
        encoded.append_pair("query", query.trim());
        encoded.append_pair("limit", &limit.clamp(1, 50).to_string());
        format!("search?{}", encoded.finish())
    };
    agent_request(
        &app,
        Method::GET,
        &endpoint,
        None,
        MAX_AGENT_RESPONSE_BYTES,
    ).await
}

#[tauri::command]
pub async fn server_agent_automation(app: AppHandle) -> Result<Value, CommandError> {
    agent_request(
        &app,
        Method::GET,
        "agent-automation",
        None,
        MAX_AGENT_RESPONSE_BYTES,
    )
    .await
}

#[tauri::command]
pub async fn server_agent_publish_automation(
    app: AppHandle,
    request: Value,
) -> Result<Value, CommandError> {
    agent_request(
        &app,
        Method::PUT,
        "agent-automation",
        Some(request),
        MAX_AGENT_RESPONSE_BYTES,
    )
    .await
}

#[tauri::command]
pub async fn server_agent_enroll_api_key(
    app: AppHandle,
    provider_requests: State<'_, ProviderRequests>,
    request: Value,
    request_id: Option<String>,
) -> Result<Value, CommandError> {
    let operation = agent_request(
        &app,
        Method::POST,
        "agent-credentials/api-key",
        Some(request),
        MAX_STATUS_BYTES,
    );
    let Some(id) = request_id else {
        return operation.await;
    };
    validate_agent_id(&id)?;
    let receiver = provider_requests.register(&id)?;
    let _guard = ProviderRequestGuard(&provider_requests, id);
    tokio::select! {
        biased;
        _ = receiver => Err(CommandError::new(ErrorCode::Cancelled, "Provider connection cancelled.")),
        result = operation => result,
    }
}

#[tauri::command]
pub fn server_agent_cancel_provider_connection(
    provider_requests: State<'_, ProviderRequests>,
    request_id: String,
) -> Result<(), CommandError> {
    validate_agent_id(&request_id)?;
    provider_requests.cancel(request_id);
    Ok(())
}

#[cfg(test)]
mod provider_connection_tests {
    use super::{ProviderRequestGuard, ProviderRequests};

    #[test]
    fn cancels_before_registration_and_while_pending() {
        let requests = ProviderRequests::default();
        requests.cancel("provider-cancel-before".to_string());
        assert!(requests.register("provider-cancel-before").is_err());
        let mut receiver = requests.register("provider-cancel-during").unwrap();
        assert!(requests.register("provider-cancel-during").is_err());
        requests.cancel("provider-cancel-during".to_string());
        assert!(receiver.try_recv().is_ok());
    }

    #[test]
    fn removes_registry_entries_when_the_request_finishes() {
        let requests = ProviderRequests::default();
        let _receiver = requests.register("provider-finished").unwrap();
        drop(ProviderRequestGuard(&requests, "provider-finished".to_string()));
        assert!(requests.register("provider-finished").is_ok());
    }

    #[test]
    fn refusals_carry_cancelled_and_busy_codes_with_the_existing_text() {
        use crate::errors::ErrorCode;
        let requests = ProviderRequests::default();
        requests.cancel("provider-cancelled".to_string());
        let cancelled = requests.register("provider-cancelled").unwrap_err();
        assert_eq!(cancelled.code, ErrorCode::Cancelled);
        assert_eq!(cancelled.message, "Provider connection cancelled.");

        let _receiver = requests.register("provider-busy").unwrap();
        let busy = requests.register("provider-busy").unwrap_err();
        assert_eq!(busy.code, ErrorCode::Busy);
        assert_eq!(busy.message, "provider connection is already busy");

        let invalid = super::validate_agent_id("bad id").unwrap_err();
        assert_eq!(invalid.code, ErrorCode::InvalidArgument);
        assert_eq!(invalid.message, "invalid agent identifier");
    }

    #[test]
    fn separate_registries_do_not_share_requests() {
        let first = ProviderRequests::default();
        let second = ProviderRequests::default();
        let _receiver = first.register("provider-shared-id").unwrap();
        assert!(second.register("provider-shared-id").is_ok());
    }
}

#[tauri::command]
pub async fn server_agent_import_credential(
    app: AppHandle,
    request: Value,
) -> Result<Value, CommandError> {
    agent_request(
        &app,
        Method::POST,
        "agent-credentials/import",
        Some(request),
        MAX_STATUS_BYTES,
    )
    .await
}

#[tauri::command]
pub async fn server_agent_start_device_authorization(
    app: AppHandle,
) -> Result<Value, CommandError> {
    agent_request(
        &app,
        Method::POST,
        "agent-credentials/chatgpt/device",
        Some(json!({})),
        MAX_STATUS_BYTES,
    )
    .await
}

#[tauri::command]
pub async fn server_agent_poll_device_authorization(
    app: AppHandle,
    authorization_id: String,
) -> Result<Value, CommandError> {
    validate_agent_id(&authorization_id)?;
    agent_request(
        &app,
        Method::GET,
        &format!("agent-device-authorizations/{authorization_id}"),
        None,
        MAX_STATUS_BYTES,
    )
    .await
}

#[tauri::command]
pub async fn server_agent_credential(
    app: AppHandle,
    credential_id: String,
) -> Result<Value, CommandError> {
    validate_agent_id(&credential_id)?;
    agent_request(
        &app,
        Method::GET,
        &format!("agent-credentials/{credential_id}"),
        None,
        MAX_STATUS_BYTES,
    )
    .await
}

#[tauri::command]
pub async fn server_agent_credentials(app: AppHandle) -> Result<Value, CommandError> {
    agent_request(&app, Method::GET, "agent-credentials", None, MAX_STATUS_BYTES).await
}

#[tauri::command]
pub async fn server_agent_disconnect_credential(
    app: AppHandle,
    credential_id: String,
) -> Result<Value, CommandError> {
    validate_agent_id(&credential_id)?;
    agent_request(
        &app,
        Method::DELETE,
        &format!("agent-credentials/{credential_id}"),
        None,
        MAX_STATUS_BYTES,
    )
    .await
}

#[tauri::command]
pub async fn server_agent_invoke(
    app: AppHandle,
    request: Value,
    idempotency_key: String,
) -> Result<Value, CommandError> {
    if idempotency_key.trim().is_empty() || idempotency_key.len() > 255 {
        return Err(CommandError::invalid_argument("invalid idempotency key"));
    }
    connected(&app)
        .await?
        .outline_request_with_idempotency(
            Method::POST,
            "agent-runs",
            Some(request),
            MAX_AGENT_RESPONSE_BYTES,
            Some(&idempotency_key),
        )
        .await
        .map_err(text)
}

#[tauri::command]
pub async fn server_agent_runs(
    app: AppHandle,
    cursor: Option<String>,
    limit: i64,
    status: Option<String>,
) -> Result<Value, CommandError> {
    if cursor.as_ref().is_some_and(|value| value.len() > 512) {
        return Err(CommandError::invalid_argument("invalid run cursor"));
    }
    if status.as_ref().is_some_and(|value| {
        value.len() > 32
            || !value
                .bytes()
                .all(|byte| byte.is_ascii_lowercase() || byte == b'_')
    }) {
        return Err(CommandError::invalid_argument("invalid run status"));
    }
    let endpoint = {
        let mut query = url::form_urlencoded::Serializer::new(String::new());
        query.append_pair("limit", &limit.clamp(1, 100).to_string());
        if let Some(value) = cursor {
            query.append_pair("cursor", &value);
        }
        if let Some(value) = status {
            query.append_pair("status", &value);
        }
        format!("agent-runs?{}", query.finish())
    };
    agent_request(
        &app,
        Method::GET,
        &endpoint,
        None,
        MAX_AGENT_RESPONSE_BYTES,
    )
    .await
}

#[tauri::command]
pub async fn server_agent_run(
    app: AppHandle,
    run_id: String,
) -> Result<Value, CommandError> {
    validate_agent_id(&run_id)?;
    agent_request(
        &app,
        Method::GET,
        &format!("agent-runs/{run_id}"),
        None,
        MAX_AGENT_RESPONSE_BYTES,
    )
    .await
}

#[tauri::command]
pub async fn server_agent_activity(
    app: AppHandle,
    run_id: String,
    after_sequence: i64,
    limit: i64,
) -> Result<Value, CommandError> {
    validate_agent_id(&run_id)?;
    agent_request(
        &app,
        Method::GET,
        &format!(
            "agent-runs/{run_id}/activity?afterSequence={}&limit={}",
            after_sequence.max(0),
            limit.clamp(1, 200)
        ),
        None,
        MAX_AGENT_RESPONSE_BYTES,
    )
    .await
}

#[tauri::command]
pub async fn server_agent_cancel(
    app: AppHandle,
    run_id: String,
) -> Result<Value, CommandError> {
    validate_agent_id(&run_id)?;
    agent_request(
        &app,
        Method::POST,
        &format!("agent-runs/{run_id}/cancel"),
        Some(json!({})),
        MAX_STATUS_BYTES,
    )
    .await
}

/// Delete the outline's finished calls and their stored transcripts on the server.
#[tauri::command]
pub async fn server_agent_clear_history(app: AppHandle) -> Result<Value, CommandError> {
    agent_request(
        &app,
        Method::POST,
        "agent-runs/clear-history",
        Some(json!({})),
        MAX_STATUS_BYTES,
    )
    .await
}

#[tauri::command]
pub async fn server_agent_retry(
    app: AppHandle,
    run_id: String,
) -> Result<Value, CommandError> {
    validate_agent_id(&run_id)?;
    agent_request(
        &app,
        Method::POST,
        &format!("agent-runs/{run_id}/retry"),
        Some(json!({})),
        MAX_STATUS_BYTES,
    )
    .await
}

#[tauri::command]
pub async fn server_agent_place(
    app: AppHandle,
    run_id: String,
    target_node_id: String,
) -> Result<Value, CommandError> {
    validate_agent_id(&run_id)?;
    validate_agent_id(&target_node_id)?;
    agent_request(
        &app,
        Method::POST,
        &format!("agent-runs/{run_id}/place"),
        Some(json!({ "targetNodeId": target_node_id })),
        MAX_AGENT_RESPONSE_BYTES,
    ).await
}

fn validate_agent_id(value: &str) -> Result<(), CommandError> {
    if value.is_empty()
        || value.len() > 128
        || !value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-' | b'.' | b':'))
    {
        Err(CommandError::invalid_argument("invalid agent identifier"))
    } else {
        Ok(())
    }
}


/// Kept for callers that expect the command error text.
pub fn interpret_response(status: u16, value: Value) -> Result<Value, String> {
    crate::server_client::interpret_response(status, value).map_err(|error| error.to_string())
}
