//! Construction of the native state every host of the command boundary needs:
//! the application itself and the self-verifying example apps.

use crate::commands::NativeState;
use std::path::Path;
use tauri::{Manager, Runtime};

pub type BootstrapResult<T> = Result<T, Box<dyn std::error::Error>>;

/// Opens the stores under `app_data`, creating the directory when needed, and
/// removes agent session files left without a run.
pub fn native_state(app_data: &Path) -> BootstrapResult<NativeState> {
    std::fs::create_dir_all(app_data)?;
    let event_store = crate::persistence::EventStore::open(app_data.join("outline-events.sqlite3"))?;
    let asset_store = crate::assets::AssetStore::new(app_data.join("assets"))?;
    // Nothing runs yet, so every session file without a run row is an orphan.
    let agent_sessions_dir = crate::agent_sessions::directory(app_data);
    if let Err(error) = crate::agent_sessions::prune_orphaned(&event_store, &agent_sessions_dir) {
        eprintln!("failed to prune agent session files: {error}");
    }
    let http_client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(std::time::Duration::from_secs(5))
        .timeout(std::time::Duration::from_secs(20))
        .user_agent("Forage/0.1.0")
        .build()?;
    Ok(NativeState {
        event_store,
        asset_store,
        agent_sessions_dir,
        http_client,
    })
}

/// Manages every state the registered commands resolve. A host that uses
/// `invoke_handler` calls this once before the first command can arrive; a
/// command whose state was never managed fails at invocation.
pub fn manage_native_state<R: Runtime, M: Manager<R>>(
    manager: &M,
    app_data: &Path,
) -> BootstrapResult<()> {
    manager.add_capability(crate::sidecar::capability(&manager.path().resource_dir()?)?)?;
    manager.manage(native_state(app_data)?);
    manager.manage(crate::server_stream::ServerStreamState::default());
    manager.manage(crate::sync_commands::ProviderRequests::default());
    manager.manage(crate::mcp_oauth::McpOAuthState::default());
    manager.manage(crate::page::peek::PageRegistry::default());
    crate::page::shortcuts::WorkspaceShortcuts::of(manager);
    Ok(())
}
