//! The coded error every command will fail with.
//!
//! Typed store, asset, transport and server errors map to codes here and
//! nowhere else. `message` is the same text commands return today, for people
//! to read; callers branch on `code` (and `server_code` for relayed server
//! conditions), never on the message.
//!
//! Every `#[tauri::command]` returns `Result<_, CommandError>`, so a failed
//! invoke rejects with `{ code, message, serverCode? }`.

use crate::assets::AssetError;
use crate::persistence::StoreError;
use crate::server_client::ServerError;
use crate::server_transport::TransportError;
use serde::Serialize;

/// Stable identifiers for native command failures. Serialized in snake case.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ErrorCode {
    // Local event store.
    /// SQLite or its lock failed; nothing about the request was wrong.
    StorageFailed,
    EventIdConflict,
    CredentialMissing,
    /// A stored storage mode or server configuration could not be read.
    StoredConfigurationInvalid,
    AgentRunConflict,
    AgentRunStateInvalid,
    /// The database was written by a newer build.
    UnsupportedSchema,

    // Local asset store.
    AssetEmpty,
    AssetTooLarge,
    AssetUnsupportedMedia,
    AssetMediaTypeMismatch,
    AssetIdInvalid,
    AssetUnavailable,
    AssetHashMismatch,
    AssetStorageFailed,

    // Pinned server transport.
    ServerOriginInvalid,
    ServerOriginInsecure,
    ServerOriginChanged,
    ServerInstanceChanged,

    // Server exchange.
    /// The server answered 401.
    AuthenticationRequired,
    /// The server answered 426 or reports versions this build cannot use.
    UpgradeRequired,
    ServerNotConfigured,
    ServerUnavailable,
    ServerResponseTooLarge,
    /// The response was cut short, was not JSON, or lacked a required member.
    ServerResponseInvalid,
    /// The server returned an error; its own code is in `server_code`.
    ServerRejected,

    // Raised by commands themselves.
    /// An argument failed validation before any work was done.
    InvalidArgument,
    /// The operation was cancelled by the user.
    Cancelled,
    /// The same operation is already running, or too many are.
    Busy,
    /// The addressed native resource is closed, unknown or not ready.
    ResourceUnavailable,
    /// Stored state changed underneath the operation; start it again.
    Conflict,
    /// The user has to sign in again before this can proceed.
    SignInRequired,
    /// Anything without a more specific code.
    Internal,
}

/// What a failed command resolves to.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandError {
    pub code: ErrorCode,
    pub message: String,
    /// The error code the server reported, when this relays a server error.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub server_code: Option<String>,
}

impl CommandError {
    pub fn new(code: ErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            server_code: None,
        }
    }

    pub fn invalid_argument(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::InvalidArgument, message)
    }

    pub fn internal(error: impl std::fmt::Display) -> Self {
        Self::new(ErrorCode::Internal, error.to_string())
    }
}

/// The message alone, so a command that still returns text keeps its wording.
impl std::fmt::Display for CommandError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(&self.message)
    }
}

impl std::error::Error for CommandError {}

/// For Rust callers that only want the text, such as the example apps.
impl From<CommandError> for String {
    fn from(error: CommandError) -> Self {
        error.message
    }
}

/// Text raised inside background work whose caller only relays it.
impl From<String> for CommandError {
    fn from(message: String) -> Self {
        Self::internal(message)
    }
}

/// Stored JSON that no longer parses, or a value that cannot be encoded.
impl From<serde_json::Error> for CommandError {
    fn from(error: serde_json::Error) -> Self {
        Self::internal(error)
    }
}

fn store_code(error: &StoreError) -> ErrorCode {
    match error {
        StoreError::Sqlite(_) | StoreError::Poisoned => ErrorCode::StorageFailed,
        StoreError::EventIdConflict(_) => ErrorCode::EventIdConflict,
        StoreError::CredentialMissing => ErrorCode::CredentialMissing,
        StoreError::InvalidStorageMode(_) => ErrorCode::StoredConfigurationInvalid,
        StoreError::AgentRunConflict(_) => ErrorCode::AgentRunConflict,
        StoreError::InvalidAgentRunState(_) => ErrorCode::AgentRunStateInvalid,
        StoreError::UnsupportedSchema { .. } => ErrorCode::UnsupportedSchema,
    }
}

fn asset_code(error: &AssetError) -> ErrorCode {
    match error {
        AssetError::Empty => ErrorCode::AssetEmpty,
        AssetError::TooLarge => ErrorCode::AssetTooLarge,
        AssetError::UnsupportedMedia => ErrorCode::AssetUnsupportedMedia,
        AssetError::MediaTypeMismatch { .. } => ErrorCode::AssetMediaTypeMismatch,
        AssetError::InvalidAssetId => ErrorCode::AssetIdInvalid,
        AssetError::Unavailable => ErrorCode::AssetUnavailable,
        AssetError::HashMismatch => ErrorCode::AssetHashMismatch,
        AssetError::Io(_) => ErrorCode::AssetStorageFailed,
    }
}

fn transport_code(error: &TransportError) -> ErrorCode {
    match error {
        TransportError::InvalidOrigin => ErrorCode::ServerOriginInvalid,
        TransportError::InsecureOrigin => ErrorCode::ServerOriginInsecure,
        TransportError::OriginChanged => ErrorCode::ServerOriginChanged,
        TransportError::InstanceChanged => ErrorCode::ServerInstanceChanged,
    }
}

impl From<StoreError> for CommandError {
    fn from(error: StoreError) -> Self {
        Self::new(store_code(&error), error.to_string())
    }
}

impl From<AssetError> for CommandError {
    fn from(error: AssetError) -> Self {
        Self::new(asset_code(&error), error.to_string())
    }
}

impl From<TransportError> for CommandError {
    fn from(error: TransportError) -> Self {
        Self::new(transport_code(&error), error.to_string())
    }
}

impl From<ServerError> for CommandError {
    fn from(error: ServerError) -> Self {
        let message = error.to_string();
        let (code, server_code) = match error {
            ServerError::AuthenticationRequired => (ErrorCode::AuthenticationRequired, None),
            ServerError::UpgradeRequired => (ErrorCode::UpgradeRequired, None),
            ServerError::NotConfigured => (ErrorCode::ServerNotConfigured, None),
            ServerError::Unavailable(_) => (ErrorCode::ServerUnavailable, None),
            ServerError::ResponseTooLarge => (ErrorCode::ServerResponseTooLarge, None),
            ServerError::Interrupted(_)
            | ServerError::InvalidJson
            | ServerError::MalformedResponse(_) => (ErrorCode::ServerResponseInvalid, None),
            ServerError::InvalidRequest(_) => (ErrorCode::InvalidArgument, None),
            // The download arrived intact but is not the asset that was asked for.
            ServerError::AssetHashMismatch => (ErrorCode::AssetHashMismatch, None),
            ServerError::Remote { code, .. } => (ErrorCode::ServerRejected, Some(code)),
            ServerError::Transport(inner) => (transport_code(&inner), None),
            ServerError::Store(inner) => (store_code(&inner), None),
            ServerError::Asset(inner) => (asset_code(&inner), None),
        };
        Self {
            code,
            message,
            server_code,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn code(error: impl Into<CommandError>) -> ErrorCode {
        error.into().code
    }

    #[test]
    fn maps_every_store_error() {
        let sqlite = || StoreError::Sqlite(rusqlite::Error::QueryReturnedNoRows);
        assert_eq!(code(sqlite()), ErrorCode::StorageFailed);
        assert_eq!(code(StoreError::Poisoned), ErrorCode::StorageFailed);
        assert_eq!(
            code(StoreError::EventIdConflict("event-1".into())),
            ErrorCode::EventIdConflict
        );
        assert_eq!(code(StoreError::CredentialMissing), ErrorCode::CredentialMissing);
        assert_eq!(
            code(StoreError::InvalidStorageMode("cloud".into())),
            ErrorCode::StoredConfigurationInvalid
        );
        assert_eq!(
            code(StoreError::AgentRunConflict("run-1".into())),
            ErrorCode::AgentRunConflict
        );
        assert_eq!(
            code(StoreError::InvalidAgentRunState("run-1".into())),
            ErrorCode::AgentRunStateInvalid
        );
        assert_eq!(
            code(StoreError::UnsupportedSchema {
                found: 9,
                supported: 4
            }),
            ErrorCode::UnsupportedSchema
        );
    }

    #[test]
    fn maps_every_asset_error() {
        assert_eq!(code(AssetError::Empty), ErrorCode::AssetEmpty);
        assert_eq!(code(AssetError::TooLarge), ErrorCode::AssetTooLarge);
        assert_eq!(code(AssetError::UnsupportedMedia), ErrorCode::AssetUnsupportedMedia);
        assert_eq!(
            code(AssetError::MediaTypeMismatch {
                declared: "image/png".into(),
                detected: "image/jpeg".into()
            }),
            ErrorCode::AssetMediaTypeMismatch
        );
        assert_eq!(code(AssetError::InvalidAssetId), ErrorCode::AssetIdInvalid);
        assert_eq!(code(AssetError::Unavailable), ErrorCode::AssetUnavailable);
        assert_eq!(code(AssetError::HashMismatch), ErrorCode::AssetHashMismatch);
        assert_eq!(
            code(AssetError::Io(std::io::Error::other("disk"))),
            ErrorCode::AssetStorageFailed
        );
    }

    #[test]
    fn maps_every_transport_error() {
        assert_eq!(code(TransportError::InvalidOrigin), ErrorCode::ServerOriginInvalid);
        assert_eq!(code(TransportError::InsecureOrigin), ErrorCode::ServerOriginInsecure);
        assert_eq!(code(TransportError::OriginChanged), ErrorCode::ServerOriginChanged);
        assert_eq!(
            code(TransportError::InstanceChanged),
            ErrorCode::ServerInstanceChanged
        );
    }

    #[test]
    fn maps_every_server_error() {
        assert_eq!(
            code(ServerError::AuthenticationRequired),
            ErrorCode::AuthenticationRequired
        );
        assert_eq!(code(ServerError::UpgradeRequired), ErrorCode::UpgradeRequired);
        assert_eq!(code(ServerError::NotConfigured), ErrorCode::ServerNotConfigured);
        assert_eq!(
            code(ServerError::Unavailable("refused".into())),
            ErrorCode::ServerUnavailable
        );
        assert_eq!(
            code(ServerError::ResponseTooLarge),
            ErrorCode::ServerResponseTooLarge
        );
        for invalid in [
            ServerError::Interrupted("reset".into()),
            ServerError::InvalidJson,
            ServerError::MalformedResponse("asset response omitted bytes"),
        ] {
            assert_eq!(code(invalid), ErrorCode::ServerResponseInvalid);
        }
        assert_eq!(
            code(ServerError::InvalidRequest("invalid device token")),
            ErrorCode::InvalidArgument
        );
        assert_eq!(code(ServerError::AssetHashMismatch), ErrorCode::AssetHashMismatch);
    }

    #[test]
    fn nested_server_errors_keep_their_own_codes() {
        assert_eq!(
            code(ServerError::Store(StoreError::CredentialMissing)),
            ErrorCode::CredentialMissing
        );
        assert_eq!(
            code(ServerError::Asset(AssetError::Unavailable)),
            ErrorCode::AssetUnavailable
        );
        assert_eq!(
            code(ServerError::Transport(TransportError::InstanceChanged)),
            ErrorCode::ServerInstanceChanged
        );
    }

    #[test]
    fn a_relayed_server_error_carries_the_server_code() {
        let relayed: CommandError = ServerError::Remote {
            status: 409,
            code: "outline_not_synchronized".into(),
            message: Some("Seed the outline first.".into()),
        }
        .into();
        assert_eq!(relayed.code, ErrorCode::ServerRejected);
        assert_eq!(relayed.server_code.as_deref(), Some("outline_not_synchronized"));
        assert_eq!(
            relayed.message,
            "outline_not_synchronized: Seed the outline first."
        );
    }

    #[test]
    fn a_message_that_mentions_a_condition_does_not_become_that_condition() {
        // Text matching would read this as an authentication failure.
        let relayed: CommandError = ServerError::Remote {
            status: 400,
            code: "invalid_request".into(),
            message: Some("authentication_required is not a valid status".into()),
        }
        .into();
        assert_eq!(relayed.code, ErrorCode::ServerRejected);
        assert_eq!(relayed.server_code.as_deref(), Some("invalid_request"));
        assert_ne!(relayed.code, ErrorCode::AuthenticationRequired);

        let unauthorized: CommandError = ServerError::AuthenticationRequired.into();
        assert_eq!(unauthorized.code, ErrorCode::AuthenticationRequired);
        assert_eq!(unauthorized.server_code, None);
    }

    #[test]
    fn serializes_as_code_message_and_optional_server_code() {
        assert_eq!(
            serde_json::to_value(CommandError::from(StoreError::CredentialMissing)).unwrap(),
            json!({ "code": "credential_missing", "message": "stored credential is missing" })
        );
        assert_eq!(
            serde_json::to_value(CommandError::from(ServerError::Remote {
                status: 403,
                code: "authorization_denied".into(),
                message: None,
            }))
            .unwrap(),
            json!({
                "code": "server_rejected",
                "message": "authorization_denied",
                "serverCode": "authorization_denied",
            })
        );
        assert_eq!(
            serde_json::to_value(CommandError::invalid_argument("invalid agent identifier"))
                .unwrap(),
            json!({ "code": "invalid_argument", "message": "invalid agent identifier" })
        );
    }

    #[test]
    fn maps_every_oauth_broker_error_and_keeps_its_text() {
        use crate::mcp_oauth::McpOAuthError;
        for (error, expected) in [
            (McpOAuthError::Invalid("Invalid OAuth URL."), ErrorCode::InvalidArgument),
            (
                McpOAuthError::Busy("OAuth operation is already pending."),
                ErrorCode::Busy,
            ),
            (
                McpOAuthError::Inactive("OAuth operation is no longer active."),
                ErrorCode::ResourceUnavailable,
            ),
            (McpOAuthError::Changed("OAuth credentials changed."), ErrorCode::Conflict),
            (
                McpOAuthError::SignInRequired("MCP: Sign in again to use this server."),
                ErrorCode::SignInRequired,
            ),
            (
                McpOAuthError::Storage("Could not read OAuth credentials."),
                ErrorCode::StorageFailed,
            ),
        ] {
            let text = error.to_string();
            let command = CommandError::from(error);
            assert_eq!(command.code, expected);
            assert_eq!(command.message, text);
            assert_eq!(command.server_code, None);
        }
    }

    #[test]
    fn maps_every_page_error_and_keeps_its_text() {
        use crate::page::peek::PageError;
        for (error, expected, text) in [
            (
                PageError::Unavailable("Page resource is closed or unknown"),
                ErrorCode::ResourceUnavailable,
                "Page resource is closed or unknown",
            ),
            (
                PageError::Invalid("Invalid Page geometry".into()),
                ErrorCode::InvalidArgument,
                "Invalid Page geometry",
            ),
            (
                PageError::Failed("webview refused".into()),
                ErrorCode::Internal,
                "webview refused",
            ),
            (PageError::from("Page snapshot timed out"), ErrorCode::Internal, "Page snapshot timed out"),
        ] {
            let command = CommandError::from(error);
            assert_eq!(command.code, expected);
            assert_eq!(command.message, text);
        }
    }

    #[test]
    fn untyped_failures_are_internal_and_keep_their_text() {
        let parse = serde_json::from_str::<serde_json::Value>("{").unwrap_err();
        let text = parse.to_string();
        let command = CommandError::from(parse);
        assert_eq!((command.code, command.message), (ErrorCode::Internal, text));
        assert_eq!(
            CommandError::from("worker stopped".to_string()),
            CommandError::new(ErrorCode::Internal, "worker stopped")
        );
        assert_eq!(String::from(CommandError::invalid_argument("bad id")), "bad id");
    }

    #[test]
    fn every_code_serializes_as_its_snake_case_name() {
        for (code, name) in [
            (ErrorCode::StorageFailed, "storage_failed"),
            (ErrorCode::EventIdConflict, "event_id_conflict"),
            (ErrorCode::CredentialMissing, "credential_missing"),
            (ErrorCode::StoredConfigurationInvalid, "stored_configuration_invalid"),
            (ErrorCode::AgentRunConflict, "agent_run_conflict"),
            (ErrorCode::AgentRunStateInvalid, "agent_run_state_invalid"),
            (ErrorCode::UnsupportedSchema, "unsupported_schema"),
            (ErrorCode::AssetEmpty, "asset_empty"),
            (ErrorCode::AssetTooLarge, "asset_too_large"),
            (ErrorCode::AssetUnsupportedMedia, "asset_unsupported_media"),
            (ErrorCode::AssetMediaTypeMismatch, "asset_media_type_mismatch"),
            (ErrorCode::AssetIdInvalid, "asset_id_invalid"),
            (ErrorCode::AssetUnavailable, "asset_unavailable"),
            (ErrorCode::AssetHashMismatch, "asset_hash_mismatch"),
            (ErrorCode::AssetStorageFailed, "asset_storage_failed"),
            (ErrorCode::ServerOriginInvalid, "server_origin_invalid"),
            (ErrorCode::ServerOriginInsecure, "server_origin_insecure"),
            (ErrorCode::ServerOriginChanged, "server_origin_changed"),
            (ErrorCode::ServerInstanceChanged, "server_instance_changed"),
            (ErrorCode::AuthenticationRequired, "authentication_required"),
            (ErrorCode::UpgradeRequired, "upgrade_required"),
            (ErrorCode::ServerNotConfigured, "server_not_configured"),
            (ErrorCode::ServerUnavailable, "server_unavailable"),
            (ErrorCode::ServerResponseTooLarge, "server_response_too_large"),
            (ErrorCode::ServerResponseInvalid, "server_response_invalid"),
            (ErrorCode::ServerRejected, "server_rejected"),
            (ErrorCode::InvalidArgument, "invalid_argument"),
            (ErrorCode::Cancelled, "cancelled"),
            (ErrorCode::Busy, "busy"),
            (ErrorCode::ResourceUnavailable, "resource_unavailable"),
            (ErrorCode::Conflict, "conflict"),
            (ErrorCode::SignInRequired, "sign_in_required"),
            (ErrorCode::Internal, "internal"),
        ] {
            assert_eq!(serde_json::to_value(code).unwrap(), json!(name));
        }
    }

    #[test]
    fn display_is_the_message_commands_return_today() {
        for (error, text) in [
            (
                CommandError::from(StoreError::CredentialMissing),
                "stored credential is missing",
            ),
            (
                CommandError::from(ServerError::AuthenticationRequired),
                "authentication_required",
            ),
            (
                CommandError::from(ServerError::UpgradeRequired),
                "upgrade_required",
            ),
            (
                CommandError::from(AssetError::Unavailable),
                "asset bytes are unavailable locally",
            ),
        ] {
            assert_eq!(error.to_string(), text);
        }
    }
}
