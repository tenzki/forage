//! Only the main webview may select a sidecar. The shell plugin supplies its
//! fixed script argument from the native resource directory at startup.
use serde_json::{json, Value};
use std::path::Path;
use tauri::ipc::CapabilityBuilder;

const ENTRIES: [&str; 5] = [
    "index",
    "management",
    "executor",
    "mcp-management",
    "mcp-oauth",
];

fn commands(resources: &Path) -> std::io::Result<Vec<Value>> {
    let root = resources.canonicalize()?;
    let dist = root.join("resources/pi/sidecar/dist");
    let mut commands = Vec::new();
    for entry in ENTRIES {
        let script = dist.join(format!("{entry}.mjs"));
        // A missing or redirected entry must not grant a different file access.
        // The local editor can still start if the sidecar bundle is incomplete.
        if !script.is_file() || script.canonicalize()? != script {
            eprintln!("Unavailable bundled sidecar: {entry}");
            continue;
        }
        let path = script.to_str().ok_or_else(|| {
            std::io::Error::new(std::io::ErrorKind::InvalidData, "Invalid sidecar path")
        })?;
        commands.push(json!({
            "name": format!("node-sidecar-{entry}"),
            "cmd": "node",
            "sidecar": false,
            "args": [path]
        }));
    }
    Ok(commands)
}

pub fn capability(resources: &Path) -> std::io::Result<CapabilityBuilder> {
    Ok(CapabilityBuilder::new("bundled-sidecars")
        .webview("main")
        .permission_scoped("shell:allow-spawn", commands(resources)?, vec![]))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tauri::ipc::RuntimeCapability;

    #[test]
    fn only_main_can_spawn_fixed_bundled_entries() {
        let root = std::env::temp_dir().join(format!("Forage resources {}", uuid::Uuid::new_v4()));
        let dist = root.join("resources/pi/sidecar/dist");
        fs::create_dir_all(&dist).unwrap();
        for entry in ENTRIES.into_iter().chain(["executor-worker", "other"]) {
            fs::write(dist.join(format!("{entry}.mjs")), "").unwrap();
        }
        let allowed = commands(&root).unwrap();
        assert_eq!(allowed.len(), 5);
        for (entry, command) in ENTRIES.iter().zip(allowed) {
            assert_eq!(command["name"], format!("node-sidecar-{entry}"));
            assert_eq!(
                command["args"],
                json!([dist.canonicalize().unwrap().join(format!("{entry}.mjs"))])
            );
        }
        let tauri::utils::acl::capability::CapabilityFile::Capability(scope) =
            capability(&root).unwrap().build()
        else {
            panic!("expected a single capability")
        };
        assert_eq!(scope.webviews, ["main"]);
        assert!(scope.windows.is_empty() && scope.remote.is_none() && scope.local);
        assert!(crate::trusted_webview("main"));
        assert!(!crate::trusted_webview("page-1"));
        fs::remove_file(dist.join("index.mjs")).unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(dist.join("other.mjs"), dist.join("index.mjs")).unwrap();
        assert_eq!(commands(&root).unwrap().len(), 4);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn static_shell_access_only_probes_versions() {
        let default: Value =
            serde_json::from_str(include_str!("../capabilities/default.json")).unwrap();
        assert_eq!(default["webviews"], json!(["main"]));
        assert!(default.get("windows").is_none());
        // Tauri 2.10 numbers scoped permissions from one for each capability
        // load. Static and dynamic scope one must both belong to shell.
        let scopes = default["permissions"].as_array().unwrap();
        let shell = scopes.iter().find(|p| p.get("allow").is_some()).unwrap();
        assert_eq!(shell["identifier"], "shell:allow-spawn");
        let probes = shell["allow"].as_array().unwrap();
        assert_eq!(probes.len(), 2);
        for probe in probes {
            assert_eq!(probe["args"], json!(["--version"]));
        }
        assert_eq!(
            scopes
                .iter()
                .filter(|p| p["identifier"] == "shell:allow-spawn")
                .count(),
            1
        );
    }
}
