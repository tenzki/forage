//! Authenticated HTTP transport to the configured Forage server.
//!
//! The client owns no application state. It is built from the stores it is
//! handed and can run against any HTTP endpoint that passes origin pinning,
//! which is what lets the transport, enrollment and asset transfer be tested
//! against a local stub server.

use crate::assets::{AssetError, AssetStore};
use crate::persistence::{EventStore, ServerConfiguration, StoreError};
use crate::server_transport::{PinnedServer, TransportError};
use base64::Engine;
use reqwest::{Method, StatusCode};
use serde_json::{json, Value};
use std::collections::BTreeSet;

pub const MAX_STATUS_BYTES: usize = 64 * 1024;
pub const MAX_EVENT_RESPONSE_BYTES: usize = 2 * 1024 * 1024;
pub const MAX_CHECKPOINT_BYTES: usize = 16 * 1024 * 1024;
pub const MAX_AGENT_RESPONSE_BYTES: usize = 2 * 1024 * 1024;
/// A five-megabyte asset as base64 inside a JSON body.
pub const MAX_ASSET_RESPONSE_BYTES: usize = 8 * 1024 * 1024;

/// Every way a server exchange can fail. `Display` is the text commands have
/// always returned, so adapters can keep their wire strings with `to_string`.
#[derive(Debug, thiserror::Error)]
pub enum ServerError {
    /// The server answered 401.
    #[error("authentication_required")]
    AuthenticationRequired,
    /// The server answered 426, or its status reports versions this build cannot use.
    #[error("upgrade_required")]
    UpgradeRequired,
    #[error("server mode is not configured")]
    NotConfigured,
    /// The request never produced a response.
    #[error("server unavailable: {0}")]
    Unavailable(String),
    /// The response body stopped before it was complete.
    #[error("{0}")]
    Interrupted(String),
    #[error("server response exceeded the allowed size")]
    ResponseTooLarge,
    #[error("server returned invalid JSON")]
    InvalidJson,
    /// A well-formed response that lacks something the protocol requires.
    #[error("{0}")]
    MalformedResponse(&'static str),
    /// The caller's input was rejected before any request was sent.
    #[error("{0}")]
    InvalidRequest(&'static str),
    #[error("downloaded asset hash did not match its identifier")]
    AssetHashMismatch,
    /// An error response from the server, with the code it reported.
    #[error("{}", remote_text(.code, .message.as_deref()))]
    Remote {
        status: u16,
        code: String,
        message: Option<String>,
    },
    #[error(transparent)]
    Transport(#[from] TransportError),
    #[error(transparent)]
    Store(#[from] StoreError),
    #[error(transparent)]
    Asset(#[from] AssetError),
}

fn remote_text(code: &str, message: Option<&str>) -> String {
    match message {
        Some(message) => format!("{code}: {message}"),
        None => code.to_string(),
    }
}

pub type ServerResult<T> = Result<T, ServerError>;

/// A 409 without an `error` member is the rebase signal and passes through as
/// data. Every other non-2xx status is an error carrying the server's code.
pub fn interpret_response(status: u16, value: Value) -> ServerResult<Value> {
    let rebase_signal = status == 409 && value.get("error").is_none();
    if !(200..300).contains(&status) && !rebase_signal {
        return Err(ServerError::Remote {
            status,
            code: value
                .pointer("/error/code")
                .and_then(Value::as_str)
                .unwrap_or("server_error")
                .to_string(),
            message: value
                .pointer("/error/message")
                .and_then(Value::as_str)
                .map(str::to_string),
        });
    }
    Ok(value)
}

/// Every `assetId` value anywhere inside `value`, in a stable order.
pub fn referenced_asset_ids(value: &Value) -> BTreeSet<String> {
    fn visit(value: &Value, result: &mut BTreeSet<String>) {
        match value {
            Value::Array(values) => values.iter().for_each(|value| visit(value, result)),
            Value::Object(values) => {
                for (key, value) in values {
                    if key == "assetId" {
                        if let Some(asset_id) = value.as_str() {
                            result.insert(asset_id.to_string());
                        }
                    } else {
                        visit(value, result);
                    }
                }
            }
            _ => {}
        }
    }
    let mut result = BTreeSet::new();
    visit(value, &mut result);
    result
}

#[allow(clippy::too_many_arguments)]
async fn send_json(
    http: &reqwest::Client,
    server: &PinnedServer,
    bearer_token: Option<&str>,
    method: Method,
    path: &str,
    body: Option<Value>,
    max_response_bytes: usize,
    idempotency_key: Option<&str>,
) -> ServerResult<Value> {
    let url = server.endpoint(path)?;
    let mut request = http.request(method, url);
    if let Some(token) = bearer_token {
        request = request.bearer_auth(token);
    }
    if let Some(key) = idempotency_key {
        request = request.header("Idempotency-Key", key);
    }
    if let Some(value) = body {
        request = request.json(&value);
    }
    let mut response = request
        .send()
        .await
        .map_err(|error| ServerError::Unavailable(error.to_string()))?;
    server.verify_response_url(response.url().as_str())?;
    if response.status() == StatusCode::UNAUTHORIZED {
        return Err(ServerError::AuthenticationRequired);
    }
    if response.status() == StatusCode::UPGRADE_REQUIRED {
        return Err(ServerError::UpgradeRequired);
    }
    let status = response.status();
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|error| ServerError::Interrupted(error.to_string()))?
    {
        if bytes.len() + chunk.len() > max_response_bytes {
            return Err(ServerError::ResponseTooLarge);
        }
        bytes.extend_from_slice(&chunk);
    }
    let value: Value = serde_json::from_slice(&bytes).map_err(|_| ServerError::InvalidJson)?;
    interpret_response(status.as_u16(), value)
}

fn instance_id(status: &Value) -> ServerResult<&str> {
    status
        .get("instanceId")
        .and_then(Value::as_str)
        .ok_or(ServerError::MalformedResponse(
            "server status omitted instanceId",
        ))
}

#[derive(Clone, Debug)]
pub struct ServerClient {
    http: reqwest::Client,
    pinned: PinnedServer,
    token: String,
    outline_id: String,
}

impl ServerClient {
    pub fn new(
        http: reqwest::Client,
        pinned: PinnedServer,
        token: impl Into<String>,
        outline_id: impl Into<String>,
    ) -> Self {
        Self {
            http,
            pinned,
            token: token.into(),
            outline_id: outline_id.into(),
        }
    }

    /// The client for the stored connection, or `NotConfigured`.
    pub fn connect(http: &reqwest::Client, store: &EventStore) -> ServerResult<Self> {
        let configuration = store
            .server_configuration()?
            .ok_or(ServerError::NotConfigured)?;
        let pinned = PinnedServer::parse(&configuration.origin, &configuration.instance_id)?;
        let token = store.load_credential(&configuration.credential_reference)?;
        Ok(Self::new(
            http.clone(),
            pinned,
            token,
            configuration.outline_id,
        ))
    }

    pub fn pinned(&self) -> &PinnedServer {
        &self.pinned
    }

    pub fn token(&self) -> &str {
        &self.token
    }

    pub fn outline_id(&self) -> &str {
        &self.outline_id
    }

    /// Verifies the server, claims this device's outline with `device_token`,
    /// and only then stores the connection in one transaction. Any failure
    /// leaves the store as it was, including a previous connection. On success
    /// the previous connection's credential is gone.
    ///
    /// Storage mode is left alone: it stays local until the outline is seeded,
    /// so a failed seed can be retried.
    pub async fn enroll(
        http: &reqwest::Client,
        store: &EventStore,
        origin: &str,
        device_token: &str,
    ) -> ServerResult<Value> {
        if device_token.trim().is_empty() || device_token.len() > 1_024 {
            return Err(ServerError::InvalidRequest("invalid device token"));
        }
        let provisional = PinnedServer::parse(origin, "pending")?;
        let status = send_json(
            http,
            &provisional,
            None,
            Method::GET,
            "/api/v1/status",
            None,
            MAX_STATUS_BYTES,
            None,
        )
        .await?;
        let instance_id = instance_id(&status)?;
        let api_compatible = status
            .get("apiVersions")
            .and_then(Value::as_array)
            .is_some_and(|versions| versions.iter().any(|version| version.as_i64() == Some(1)));
        let document_compatible =
            status.get("documentSchemaVersion").and_then(Value::as_i64) == Some(1);
        if !api_compatible || !document_compatible {
            return Err(ServerError::UpgradeRequired);
        }
        let pinned = PinnedServer::parse(origin, instance_id)?;
        pinned.verify_instance(instance_id)?;

        // This device's own outline identity becomes the server's outline. A blank server has
        // no checkpoint to probe, so claiming is what proves the token is accepted.
        let outline_id = store.get_or_create_identity("outline_id", "outline")?;
        let mut configuration = ServerConfiguration {
            origin: pinned.origin().as_str().trim_end_matches('/').to_string(),
            instance_id: instance_id.to_string(),
            credential_reference: format!("device_{}", uuid::Uuid::new_v4()),
            outline_id: outline_id.clone(),
        };
        let client = Self::new(http.clone(), pinned, device_token, outline_id);
        let claimed = client
            .request_json(
                Method::POST,
                "/api/v1/outlines",
                Some(json!({ "outlineId": client.outline_id, "name": "Notes" })),
                MAX_STATUS_BYTES,
            )
            .await;
        if let Err(refused) = claimed {
            // The server holds an outline from another device. Connect to that one instead.
            let ServerError::Remote { code, .. } = &refused else {
                return Err(refused);
            };
            if code != "outline_already_seeded" {
                return Err(refused);
            }
            match client.ready_outline().await? {
                Some(outline_id) => configuration.outline_id = outline_id,
                None => return Err(refused),
            }
        }
        store.install_server_connection(&configuration, device_token, None)?;
        Ok(status)
    }

    /// The seeded outline that this token opens. `None` when there is none, or when the
    /// server is too old to say.
    async fn ready_outline(&self) -> ServerResult<Option<String>> {
        let bound = match self
            .request_json(Method::GET, "/api/v1/outlines", None, MAX_STATUS_BYTES)
            .await
        {
            Ok(bound) => bound,
            Err(ServerError::Remote { .. }) => return Ok(None),
            Err(error) => return Err(error),
        };
        if bound.get("state").and_then(Value::as_str) != Some("ready") {
            return Ok(None);
        }
        let outline_id = bound.get("outlineId").and_then(Value::as_str).unwrap_or("");
        // The identifier becomes part of every later request path.
        let safe = !outline_id.is_empty()
            && outline_id.len() <= 128
            && outline_id
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-');
        if !safe {
            return Err(ServerError::MalformedResponse(
                "server returned an invalid outline identifier",
            ));
        }
        Ok(Some(outline_id.to_string()))
    }

    pub async fn request_json(
        &self,
        method: Method,
        path: &str,
        body: Option<Value>,
        max_response_bytes: usize,
    ) -> ServerResult<Value> {
        send_json(
            &self.http,
            &self.pinned,
            Some(&self.token),
            method,
            path,
            body,
            max_response_bytes,
            None,
        )
        .await
    }

    /// A request below this connection's outline, `suffix` being relative to it.
    pub async fn outline_request(
        &self,
        method: Method,
        suffix: &str,
        body: Option<Value>,
        max_response_bytes: usize,
    ) -> ServerResult<Value> {
        self.outline_request_with_idempotency(method, suffix, body, max_response_bytes, None)
            .await
    }

    pub async fn outline_request_with_idempotency(
        &self,
        method: Method,
        suffix: &str,
        body: Option<Value>,
        max_response_bytes: usize,
        idempotency_key: Option<&str>,
    ) -> ServerResult<Value> {
        if suffix.starts_with('/') || suffix.contains("..") {
            return Err(ServerError::InvalidRequest("invalid agent endpoint"));
        }
        send_json(
            &self.http,
            &self.pinned,
            Some(&self.token),
            method,
            &format!("/api/v1/outlines/{}/{}", self.outline_id, suffix),
            body,
            max_response_bytes,
            idempotency_key,
        )
        .await
    }

    /// Checks the pinned instance, then that the server lets this device's token read its outline.
    pub async fn verify_connection(&self) -> ServerResult<()> {
        self.test_connection().await?;
        self.outline_request(
            Method::GET,
            "events?afterRevision=0&limit=1",
            None,
            MAX_EVENT_RESPONSE_BYTES,
        )
        .await?;
        Ok(())
    }

    /// Unauthenticated status, checked against the pinned instance.
    pub async fn test_connection(&self) -> ServerResult<Value> {
        let status = send_json(
            &self.http,
            &self.pinned,
            None,
            Method::GET,
            "/api/v1/status",
            None,
            MAX_STATUS_BYTES,
            None,
        )
        .await?;
        self.pinned.verify_instance(instance_id(&status)?)?;
        Ok(status)
    }

    pub async fn checkpoint(&self) -> ServerResult<Value> {
        self.outline_request(Method::GET, "checkpoint", None, MAX_CHECKPOINT_BYTES)
            .await
    }

    /// The checkpoint, with every asset it references available locally.
    pub async fn checkpoint_with_assets(&self, assets: &AssetStore) -> ServerResult<Value> {
        let response = self.checkpoint().await?;
        self.download_missing_assets(assets, &response).await?;
        Ok(response)
    }

    async fn download_missing_assets(&self, assets: &AssetStore, value: &Value) -> ServerResult<()> {
        for asset_id in referenced_asset_ids(value) {
            if assets.read_verified(&asset_id).is_err() {
                self.download_asset(assets, &asset_id).await?;
            }
        }
        Ok(())
    }

    /// Uploads every asset the document references, then seeds the outline.
    pub async fn seed_outline(
        &self,
        assets: &AssetStore,
        document_state: Value,
    ) -> ServerResult<Value> {
        for asset_id in referenced_asset_ids(&document_state) {
            self.upload_asset(assets, &asset_id).await?;
        }
        self.outline_request(
            Method::PUT,
            "seed",
            Some(json!({ "state": document_state })),
            MAX_CHECKPOINT_BYTES,
        )
        .await
    }

    /// Pulls one page of events and makes every asset they reference available
    /// locally before returning them.
    pub async fn pull_events(
        &self,
        assets: &AssetStore,
        after_revision: i64,
        limit: i64,
    ) -> ServerResult<Value> {
        let response = self
            .outline_request(
                Method::GET,
                &format!(
                    "events?afterRevision={}&limit={}",
                    after_revision.max(0),
                    limit.clamp(1, 100),
                ),
                None,
                MAX_EVENT_RESPONSE_BYTES,
            )
            .await?;
        self.download_missing_assets(assets, response.get("events").unwrap_or(&Value::Null))
            .await?;
        Ok(response)
    }

    /// Uploads every asset the events reference, then pushes the batch.
    pub async fn push_events(
        &self,
        assets: &AssetStore,
        base_revision: i64,
        events: Vec<Value>,
    ) -> ServerResult<Value> {
        if events.is_empty() || events.len() > 100 {
            return Err(ServerError::InvalidRequest(
                "event batch must contain 1 to 100 events",
            ));
        }
        let events = Value::Array(events);
        for asset_id in referenced_asset_ids(&events) {
            self.upload_asset(assets, &asset_id).await?;
        }
        self.outline_request(
            Method::POST,
            "events",
            Some(json!({ "baseRevision": base_revision, "events": events })),
            MAX_EVENT_RESPONSE_BYTES,
        )
        .await
    }

    /// Offers the asset and sends its bytes only when the server lacks them.
    pub async fn upload_asset(&self, assets: &AssetStore, asset_id: &str) -> ServerResult<Value> {
        // Read and verified once; the bytes are only sent when the server asks.
        let (metadata, bytes) = assets.read_with_metadata(asset_id)?;
        let initiation = self
            .request_json(
                Method::POST,
                "/api/v1/assets/initiate",
                Some(json!({
                    "assetId": metadata.asset_id,
                    "mediaType": metadata.media_type,
                    "byteSize": metadata.byte_size,
                })),
                MAX_STATUS_BYTES,
            )
            .await?;
        if initiation.get("status").and_then(Value::as_str) == Some("complete") {
            return Ok(initiation);
        }
        self.request_json(
            Method::POST,
            &format!("/api/v1/assets/{asset_id}/complete"),
            Some(json!({
                "mediaType": metadata.media_type,
                "byteSize": metadata.byte_size,
                "bytesBase64": base64::engine::general_purpose::STANDARD.encode(bytes),
            })),
            MAX_STATUS_BYTES,
        )
        .await
    }

    /// Downloads an asset into the local store. Bytes are stored under the hash
    /// of what actually arrived, so content that does not match `asset_id` is
    /// rejected and never becomes readable under the requested identifier.
    pub async fn download_asset(&self, assets: &AssetStore, asset_id: &str) -> ServerResult<Value> {
        let response = self
            .request_json(
                Method::GET,
                &format!("/api/v1/assets/{asset_id}"),
                None,
                MAX_ASSET_RESPONSE_BYTES,
            )
            .await?;
        let encoded = response
            .get("bytesBase64")
            .and_then(Value::as_str)
            .ok_or(ServerError::MalformedResponse(
                "asset response omitted bytes",
            ))?;
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(encoded)
            .map_err(|_| ServerError::MalformedResponse("asset response contained invalid base64"))?;
        let media_type = response
            .get("mediaType")
            .and_then(Value::as_str)
            .ok_or(ServerError::MalformedResponse(
                "asset response omitted media type",
            ))?;
        let stored = assets.ingest(&bytes, Some(media_type))?;
        if stored.asset_id != asset_id {
            return Err(ServerError::AssetHashMismatch);
        }
        Ok(json!({
            "assetId": stored.asset_id,
            "mediaType": stored.media_type,
            "byteSize": stored.byte_size,
        }))
    }
}
