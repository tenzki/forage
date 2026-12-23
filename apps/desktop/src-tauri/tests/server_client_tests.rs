//! `ServerClient` against a local stub server: no Tauri state, no real network.

use base64::Engine;
use forage_lib::assets::AssetStore;
use forage_lib::persistence::{EventStore, StorageMode, StoreError};
use forage_lib::server_client::{ServerClient, ServerError, MAX_STATUS_BYTES};
use forage_lib::server_transport::PinnedServer;
use reqwest::Method;
use serde_json::{json, Value};
use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

#[derive(Clone, Debug)]
struct Request {
    method: String,
    path: String,
    authorization: Option<String>,
    body: Value,
}

struct Reply {
    status: u16,
    body: String,
}

fn reply(status: u16, body: Value) -> Reply {
    Reply {
        status,
        body: body.to_string(),
    }
}

struct Stub {
    origin: String,
    requests: Arc<Mutex<Vec<Request>>>,
}

impl Stub {
    /// Serves every connection with `respond` and records what was asked.
    fn start(respond: impl Fn(&Request) -> Reply + Send + 'static) -> Self {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind stub server");
        let origin = format!("http://{}", listener.local_addr().expect("stub address"));
        let requests = Arc::new(Mutex::new(Vec::new()));
        let recorded = requests.clone();
        std::thread::spawn(move || {
            for mut stream in listener.incoming().flatten() {
                let Some(request) = read_request(&mut stream) else {
                    continue;
                };
                let answer = respond(&request);
                recorded.lock().unwrap().push(request);
                let _ = stream.write_all(
                    format!(
                        "HTTP/1.1 {} Stub\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        answer.status,
                        answer.body.len(),
                        answer.body
                    )
                    .as_bytes(),
                );
            }
        });
        Self { origin, requests }
    }

    fn requests(&self) -> Vec<Request> {
        self.requests.lock().unwrap().clone()
    }

    fn paths(&self) -> Vec<String> {
        self.requests()
            .iter()
            .map(|request| format!("{} {}", request.method, request.path))
            .collect()
    }

    fn client(&self) -> ServerClient {
        ServerClient::new(
            http(),
            PinnedServer::parse(&self.origin, "instance-1").expect("pinned stub origin"),
            "device-token",
            "outline-1",
        )
    }
}

fn read_request(stream: &mut std::net::TcpStream) -> Option<Request> {
    let mut bytes = Vec::new();
    let mut buffer = [0; 8192];
    let (head_end, content_length) = loop {
        let read = stream.read(&mut buffer).ok()?;
        if read == 0 {
            return None;
        }
        bytes.extend_from_slice(&buffer[..read]);
        if let Some(position) = bytes.windows(4).position(|window| window == b"\r\n\r\n") {
            let head = String::from_utf8_lossy(&bytes[..position]).to_string();
            let length = head
                .lines()
                .filter_map(|line| line.split_once(':'))
                .find(|(name, _)| name.eq_ignore_ascii_case("content-length"))
                .and_then(|(_, value)| value.trim().parse::<usize>().ok())
                .unwrap_or(0);
            break (position + 4, length);
        }
    };
    while bytes.len() < head_end + content_length {
        let read = stream.read(&mut buffer).ok()?;
        if read == 0 {
            return None;
        }
        bytes.extend_from_slice(&buffer[..read]);
    }
    let head = String::from_utf8_lossy(&bytes[..head_end]).to_string();
    let mut request_line = head.lines().next()?.split_whitespace();
    Some(Request {
        method: request_line.next()?.to_string(),
        path: request_line.next()?.to_string(),
        authorization: head
            .lines()
            .filter_map(|line| line.split_once(':'))
            .find(|(name, _)| name.eq_ignore_ascii_case("authorization"))
            .map(|(_, value)| value.trim().to_string()),
        body: serde_json::from_slice(&bytes[head_end..head_end + content_length])
            .unwrap_or(Value::Null),
    })
}

fn http() -> reqwest::Client {
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .expect("http client")
}

struct Scratch(PathBuf);

impl Scratch {
    fn new() -> Self {
        let path =
            std::env::temp_dir().join(format!("forage-server-client-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&path).expect("scratch directory");
        Self(path)
    }

    fn database(&self) -> PathBuf {
        self.0.join("events.sqlite3")
    }

    fn store(&self) -> EventStore {
        EventStore::open(self.database()).expect("event store")
    }

    fn assets(&self, name: &str) -> AssetStore {
        AssetStore::new(self.0.join(name)).expect("asset store")
    }

    /// Every stored credential reference, read straight from the database so a
    /// leftover row cannot hide behind the store's own lookups.
    fn credential_references(&self) -> Vec<String> {
        let connection = rusqlite::Connection::open(self.database()).expect("open database");
        let mut statement = connection
            .prepare("SELECT reference FROM local_credentials ORDER BY reference")
            .expect("prepare");
        let rows = statement
            .query_map([], |row| row.get::<_, String>(0))
            .expect("query");
        rows.collect::<Result<Vec<_>, _>>().expect("references")
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn png(marker: u8) -> Vec<u8> {
    let mut bytes = vec![137, 80, 78, 71, 13, 10, 26, 10];
    bytes.extend_from_slice(&[marker; 32]);
    bytes
}

fn compatible_status() -> Value {
    json!({ "instanceId": "instance-1", "apiVersions": [1], "documentSchemaVersion": 1 })
}

fn enrolling_stub(outline_reply: impl Fn() -> Reply + Send + 'static) -> Stub {
    Stub::start(move |request| match request.path.as_str() {
        "/api/v1/status" => reply(200, compatible_status()),
        "/api/v1/outlines" => outline_reply(),
        _ => reply(404, json!({ "error": { "code": "not_found" } })),
    })
}

#[tokio::test]
async fn enrollment_claims_the_outline_then_stores_the_connection() {
    let scratch = Scratch::new();
    let store = scratch.store();
    let stub = enrolling_stub(|| reply(201, json!({ "status": "created" })));

    let status = ServerClient::enroll(&http(), &store, &stub.origin, "device-token")
        .await
        .expect("enroll");
    assert_eq!(status, compatible_status());

    let requests = stub.requests();
    assert_eq!(stub.paths(), ["GET /api/v1/status", "POST /api/v1/outlines"]);
    assert_eq!(requests[0].authorization, None);
    assert_eq!(requests[1].authorization.as_deref(), Some("Bearer device-token"));
    let outline_id = store.get_or_create_identity("outline_id", "outline").unwrap();
    assert_eq!(
        requests[1].body,
        json!({ "outlineId": outline_id, "name": "Notes" })
    );

    let configuration = store.server_configuration().unwrap().expect("configuration");
    assert_eq!(configuration.origin, stub.origin);
    assert_eq!(configuration.instance_id, "instance-1");
    assert_eq!(configuration.outline_id, outline_id);
    assert_eq!(
        store.load_credential(&configuration.credential_reference).unwrap(),
        "device-token"
    );
    assert_eq!(
        scratch.credential_references(),
        [configuration.credential_reference.clone()]
    );
    // Enrollment alone does not switch modes: that waits for a seeded outline.
    assert_eq!(store.storage_mode().unwrap(), StorageMode::Local);

    let connected = ServerClient::connect(&http(), &store).expect("connect");
    assert_eq!(connected.token(), "device-token");
    assert_eq!(connected.outline_id(), outline_id);
}

#[tokio::test]
async fn failed_enrollment_leaves_no_credential_or_configuration() {
    for (status, body) in [
        (500, json!({ "error": { "code": "internal", "message": "boom" } })),
        (401, json!({ "error": { "code": "authentication_required" } })),
    ] {
        let scratch = Scratch::new();
        let store = scratch.store();
        let stub = enrolling_stub(move || reply(status, body.clone()));

        let error = ServerClient::enroll(&http(), &store, &stub.origin, "device-token")
            .await
            .expect_err("enrollment must fail");
        if status == 401 {
            assert!(matches!(error, ServerError::AuthenticationRequired));
        } else {
            assert_eq!(error.to_string(), "internal: boom");
        }
        assert_eq!(stub.paths(), ["GET /api/v1/status", "POST /api/v1/outlines"]);
        assert!(store.server_configuration().unwrap().is_none());
        assert!(scratch.credential_references().is_empty());
        assert!(matches!(
            ServerClient::connect(&http(), &store),
            Err(ServerError::NotConfigured)
        ));
    }
}

#[tokio::test]
async fn enrollment_stops_before_claiming_when_the_server_is_incompatible() {
    let scratch = Scratch::new();
    let store = scratch.store();
    let stub = Stub::start(|_| {
        reply(
            200,
            json!({ "instanceId": "instance-1", "apiVersions": [2], "documentSchemaVersion": 1 }),
        )
    });
    let error = ServerClient::enroll(&http(), &store, &stub.origin, "device-token")
        .await
        .expect_err("incompatible server");
    assert!(matches!(error, ServerError::UpgradeRequired));
    assert_eq!(error.to_string(), "upgrade_required");
    assert_eq!(stub.paths(), ["GET /api/v1/status"]);
    assert!(scratch.credential_references().is_empty());

    let invalid = ServerClient::enroll(&http(), &store, &stub.origin, "  ")
        .await
        .expect_err("blank token");
    assert_eq!(invalid.to_string(), "invalid device token");
    assert_eq!(stub.paths().len(), 1, "a rejected token sends nothing");
}

#[tokio::test]
async fn reconnecting_replaces_the_previous_credential() {
    let scratch = Scratch::new();
    let store = scratch.store();
    let stub = enrolling_stub(|| reply(201, json!({})));

    ServerClient::enroll(&http(), &store, &stub.origin, "first-token")
        .await
        .expect("first enrollment");
    let first = store.server_configuration().unwrap().unwrap();
    ServerClient::enroll(&http(), &store, &stub.origin, "second-token")
        .await
        .expect("second enrollment");
    let second = store.server_configuration().unwrap().unwrap();

    assert_ne!(first.credential_reference, second.credential_reference);
    assert_eq!(
        scratch.credential_references(),
        [second.credential_reference.clone()]
    );
    assert!(matches!(
        store.load_credential(&first.credential_reference),
        Err(StoreError::CredentialMissing)
    ));
    assert_eq!(
        store.load_credential(&second.credential_reference).unwrap(),
        "second-token"
    );
}

#[tokio::test]
async fn a_failed_reconnect_keeps_the_working_connection() {
    let scratch = Scratch::new();
    let store = scratch.store();
    let accepting = enrolling_stub(|| reply(201, json!({})));
    ServerClient::enroll(&http(), &store, &accepting.origin, "first-token")
        .await
        .expect("first enrollment");
    let first = store.server_configuration().unwrap().unwrap();

    let refusing = enrolling_stub(|| reply(403, json!({ "error": { "code": "authorization_denied" } })));
    let error = ServerClient::enroll(&http(), &store, &refusing.origin, "second-token")
        .await
        .expect_err("refused enrollment");
    assert_eq!(error.to_string(), "authorization_denied");

    assert_eq!(store.server_configuration().unwrap().unwrap(), first);
    assert_eq!(
        scratch.credential_references(),
        [first.credential_reference.clone()]
    );
    assert_eq!(
        store.load_credential(&first.credential_reference).unwrap(),
        "first-token"
    );
}

#[tokio::test]
async fn uploads_bytes_only_when_the_server_lacks_the_asset() {
    let scratch = Scratch::new();
    let assets = scratch.assets("assets");
    let bytes = png(1);
    let metadata = assets.ingest(&bytes, Some("image/png")).expect("ingest");

    let missing = Stub::start(|request| {
        if request.path == "/api/v1/assets/initiate" {
            reply(200, json!({ "status": "pending" }))
        } else {
            reply(200, json!({ "status": "complete" }))
        }
    });
    let uploaded = missing
        .client()
        .upload_asset(&assets, &metadata.asset_id)
        .await
        .expect("upload");
    assert_eq!(uploaded, json!({ "status": "complete" }));
    let requests = missing.requests();
    assert_eq!(
        missing.paths(),
        [
            "POST /api/v1/assets/initiate".to_string(),
            format!("POST /api/v1/assets/{}/complete", metadata.asset_id),
        ]
    );
    assert_eq!(
        requests[0].body,
        json!({ "assetId": metadata.asset_id, "mediaType": "image/png", "byteSize": bytes.len() })
    );
    assert_eq!(requests[1].authorization.as_deref(), Some("Bearer device-token"));
    assert_eq!(requests[1].body["mediaType"], "image/png");
    assert_eq!(requests[1].body["byteSize"], bytes.len());
    assert_eq!(
        base64::engine::general_purpose::STANDARD
            .decode(requests[1].body["bytesBase64"].as_str().unwrap())
            .unwrap(),
        bytes
    );

    let present = Stub::start(|_| reply(200, json!({ "status": "complete" })));
    present
        .client()
        .upload_asset(&assets, &metadata.asset_id)
        .await
        .expect("already present");
    assert_eq!(present.paths(), ["POST /api/v1/assets/initiate"]);
}

#[tokio::test]
async fn an_asset_missing_locally_is_not_offered_to_the_server() {
    let scratch = Scratch::new();
    let assets = scratch.assets("assets");
    let elsewhere = scratch.assets("elsewhere");
    let absent = elsewhere.ingest(&png(9), None).expect("ingest").asset_id;
    let stub = Stub::start(|_| reply(200, json!({ "status": "complete" })));

    let error = stub
        .client()
        .upload_asset(&assets, &absent)
        .await
        .expect_err("nothing to upload");
    assert_eq!(error.to_string(), "asset bytes are unavailable locally");
    assert!(stub.paths().is_empty());
}

#[tokio::test]
async fn downloads_an_asset_and_rejects_bytes_with_the_wrong_hash() {
    let scratch = Scratch::new();
    let source = scratch.assets("source");
    let wanted = source.ingest(&png(1), None).expect("ingest wanted");
    let other = png(2);
    let other_id = source.ingest(&other, None).expect("ingest other").asset_id;

    let honest_bytes = png(1);
    let honest = Stub::start(move |_| {
        reply(
            200,
            json!({
                "mediaType": "image/png",
                "bytesBase64": base64::engine::general_purpose::STANDARD.encode(&honest_bytes),
            }),
        )
    });
    let assets = scratch.assets("assets");
    let stored = honest
        .client()
        .download_asset(&assets, &wanted.asset_id)
        .await
        .expect("download");
    assert_eq!(
        stored,
        json!({ "assetId": wanted.asset_id, "mediaType": "image/png", "byteSize": png(1).len() })
    );
    assert_eq!(
        honest.paths(),
        [format!("GET /api/v1/assets/{}", wanted.asset_id)]
    );
    assert_eq!(assets.read_verified(&wanted.asset_id).unwrap(), png(1));

    let lying = Stub::start(move |_| {
        reply(
            200,
            json!({
                "mediaType": "image/png",
                "bytesBase64": base64::engine::general_purpose::STANDARD.encode(&other),
            }),
        )
    });
    let assets = scratch.assets("mismatch");
    let error = lying
        .client()
        .download_asset(&assets, &wanted.asset_id)
        .await
        .expect_err("mismatched bytes");
    assert!(matches!(error, ServerError::AssetHashMismatch));
    assert_eq!(
        error.to_string(),
        "downloaded asset hash did not match its identifier"
    );
    // The bytes exist only under their own hash, never under the requested one.
    assert!(assets.read_verified(&wanted.asset_id).is_err());
    assert!(assets.read_verified(&other_id).is_ok());
}

#[tokio::test]
async fn pulling_events_fetches_only_the_assets_missing_locally() {
    let scratch = Scratch::new();
    let assets = scratch.assets("assets");
    let present = assets.ingest(&png(1), None).expect("ingest").asset_id;
    let missing_bytes = png(2);
    let missing = scratch
        .assets("elsewhere")
        .ingest(&missing_bytes, None)
        .expect("ingest")
        .asset_id;
    let events = json!({
        "events": [
            { "payload": { "assetId": present } },
            { "payload": { "nested": [{ "assetId": missing }] } },
        ],
        "currentRevision": 2,
    });
    let served = events.clone();
    let stub = Stub::start(move |request| {
        if request.path.starts_with("/api/v1/assets/") {
            reply(
                200,
                json!({
                    "mediaType": "image/png",
                    "bytesBase64": base64::engine::general_purpose::STANDARD.encode(&missing_bytes),
                }),
            )
        } else {
            reply(200, served.clone())
        }
    });

    let pulled = stub
        .client()
        .pull_events(&assets, -5, 5_000)
        .await
        .expect("pull");
    assert_eq!(pulled, events);
    assert_eq!(
        stub.paths(),
        [
            "GET /api/v1/outlines/outline-1/events?afterRevision=0&limit=100".to_string(),
            format!("GET /api/v1/assets/{missing}"),
        ]
    );
    assert!(assets.read_verified(&missing).is_ok());
}

#[tokio::test]
async fn refuses_a_response_larger_than_the_allowed_size() {
    let oversized = "x".repeat(MAX_STATUS_BYTES + 1);
    let stub = Stub::start(move |_| reply(200, json!({ "instanceId": "instance-1", "padding": oversized })));
    let error = stub
        .client()
        .test_connection()
        .await
        .expect_err("oversized response");
    assert!(matches!(error, ServerError::ResponseTooLarge));
    assert_eq!(error.to_string(), "server response exceeded the allowed size");

    // The same body is fine where the caller allows more.
    let value = stub
        .client()
        .request_json(Method::GET, "/api/v1/status", None, MAX_STATUS_BYTES * 2)
        .await
        .expect("within the larger cap");
    assert_eq!(value["instanceId"], "instance-1");
}

#[tokio::test]
async fn maps_unauthorized_and_upgrade_statuses_whatever_the_body_says() {
    let stub = Stub::start(|request| match request.path.as_str() {
        "/api/v1/outlines/outline-1/checkpoint" => {
            reply(401, json!({ "error": { "code": "token_revoked", "message": "revoked" } }))
        }
        "/api/v1/outlines/outline-1/readiness" => reply(426, json!({})),
        "/api/v1/outlines/outline-1/forbidden" => reply(
            403,
            json!({ "error": { "code": "authorization_denied", "message": "authentication_required" } }),
        ),
        "/api/v1/outlines/outline-1/events" => {
            reply(409, json!({ "status": "rebase_required", "currentRevision": 7 }))
        }
        "/api/v1/outlines/outline-1/plain" => Reply {
            status: 200,
            body: "not json".to_string(),
        },
        _ => reply(500, json!({})),
    });
    let client = stub.client();
    let get = |suffix: &'static str| {
        let client = client.clone();
        async move {
            client
                .outline_request(Method::GET, suffix, None, MAX_STATUS_BYTES)
                .await
        }
    };

    let unauthorized = client.checkpoint().await.expect_err("401");
    assert!(matches!(unauthorized, ServerError::AuthenticationRequired));
    assert_eq!(unauthorized.to_string(), "authentication_required");

    let upgrade = get("readiness").await.expect_err("426");
    assert!(matches!(upgrade, ServerError::UpgradeRequired));
    assert_eq!(upgrade.to_string(), "upgrade_required");

    // A message that merely contains those words is still an ordinary error
    // carrying the server's own code.
    let forbidden = get("forbidden").await.expect_err("403");
    assert!(matches!(
        &forbidden,
        ServerError::Remote { status: 403, code, .. } if code == "authorization_denied"
    ));
    assert_eq!(forbidden.to_string(), "authorization_denied: authentication_required");

    assert_eq!(
        get("events").await.expect("rebase signal"),
        json!({ "status": "rebase_required", "currentRevision": 7 })
    );
    assert!(matches!(
        get("plain").await.expect_err("not json"),
        ServerError::InvalidJson
    ));
    let unknown = get("missing").await.expect_err("500");
    assert!(matches!(
        &unknown,
        ServerError::Remote { status: 500, code, message: None } if code == "server_error"
    ));

    let escaping = get("../other").await.expect_err("escaping suffix");
    assert_eq!(escaping.to_string(), "invalid agent endpoint");
}

#[tokio::test]
async fn an_unreachable_server_is_reported_as_unavailable() {
    // Bind then drop, so the port is very likely closed.
    let origin = {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        format!("http://{}", listener.local_addr().expect("address"))
    };
    let client = ServerClient::new(
        http(),
        PinnedServer::parse(&origin, "instance-1").expect("pinned"),
        "device-token",
        "outline-1",
    );
    let error = client.checkpoint().await.expect_err("nothing listens");
    assert!(matches!(error, ServerError::Unavailable(_)));
    assert!(error.to_string().starts_with("server unavailable: "));
}

#[tokio::test]
async fn a_changed_server_instance_fails_the_connection_test() {
    let stub = Stub::start(|_| reply(200, json!({ "instanceId": "instance-2" })));
    let error = stub.client().test_connection().await.expect_err("changed");
    assert_eq!(
        error.to_string(),
        "the configured URL now identifies a different server instance"
    );
}

#[test]
fn disconnecting_removes_credential_configuration_and_server_mode_together() {
    let scratch = Scratch::new();
    let store = scratch.store();
    let configuration = forage_lib::persistence::ServerConfiguration {
        origin: "https://notes.example".to_string(),
        instance_id: "instance-1".to_string(),
        credential_reference: "device_one".to_string(),
        outline_id: "outline-1".to_string(),
    };
    store
        .install_server_connection(&configuration, "device-token", Some(StorageMode::Server))
        .expect("install");
    store.store_credential("local-openai", "model-key").expect("unrelated credential");
    assert_eq!(store.storage_mode().unwrap(), StorageMode::Server);
    assert_eq!(store.server_configuration().unwrap(), Some(configuration.clone()));

    let removed = store
        .remove_server_connection(|previous| format!("remembered {}", previous.origin))
        .expect("remove");
    assert_eq!(removed, Some(configuration));
    assert_eq!(store.storage_mode().unwrap(), StorageMode::Local);
    assert!(store.server_configuration().unwrap().is_none());
    assert_eq!(scratch.credential_references(), ["local-openai"]);
    assert_eq!(
        store
            .app_configuration_value(forage_lib::persistence::REMEMBERED_SERVER_IDENTITY_KEY)
            .unwrap()
            .as_deref(),
        Some("remembered https://notes.example")
    );

    // Disconnecting again changes nothing and does not overwrite the memory.
    let again = store
        .remove_server_connection(|_| unreachable!("no connection to describe"))
        .expect("remove again");
    assert_eq!(again, None);
    assert_eq!(
        store
            .app_configuration_value(forage_lib::persistence::REMEMBERED_SERVER_IDENTITY_KEY)
            .unwrap()
            .as_deref(),
        Some("remembered https://notes.example")
    );
}

#[test]
fn installing_a_connection_writes_nothing_when_one_statement_fails() {
    let scratch = Scratch::new();
    let store = scratch.store();
    let first = forage_lib::persistence::ServerConfiguration {
        origin: "https://notes.example".to_string(),
        instance_id: "instance-1".to_string(),
        credential_reference: "device_one".to_string(),
        outline_id: "outline-1".to_string(),
    };
    store
        .install_server_connection(&first, "first-token", Some(StorageMode::Server))
        .expect("install");

    // Make the configuration write fail after the credential statements ran.
    let connection = rusqlite::Connection::open(scratch.database()).expect("open database");
    connection
        .execute_batch(
            "CREATE TRIGGER refuse_server_configuration BEFORE UPDATE ON app_configuration
             WHEN NEW.key = 'server_configuration'
             BEGIN SELECT RAISE(ABORT, 'refused'); END;",
        )
        .expect("trigger");
    drop(connection);

    let second = forage_lib::persistence::ServerConfiguration {
        credential_reference: "device_two".to_string(),
        ..first.clone()
    };
    assert!(store
        .install_server_connection(&second, "second-token", Some(StorageMode::Local))
        .is_err());

    assert_eq!(store.server_configuration().unwrap(), Some(first));
    assert_eq!(scratch.credential_references(), ["device_one"]);
    assert_eq!(store.load_credential("device_one").unwrap(), "first-token");
    assert_eq!(store.storage_mode().unwrap(), StorageMode::Server);
}

fn occupied_stub(bound: impl Fn() -> Reply + Send + 'static) -> Stub {
    Stub::start(move |request| match (request.method.as_str(), request.path.as_str()) {
        ("GET", "/api/v1/status") => reply(200, compatible_status()),
        ("POST", "/api/v1/outlines") => reply(
            409,
            json!({ "error": { "code": "outline_already_seeded", "message": "This server already holds an outline." } }),
        ),
        ("GET", "/api/v1/outlines") => bound(),
        _ => reply(404, json!({ "error": { "code": "not_found" } })),
    })
}

#[tokio::test]
async fn enrollment_joins_the_outline_that_the_server_already_holds() {
    let scratch = Scratch::new();
    let store = scratch.store();
    let stub = occupied_stub(|| reply(200, json!({ "outlineId": "outline_first-device", "state": "ready" })));
    ServerClient::enroll(&http(), &store, &stub.origin, "device-token")
        .await
        .expect("join");
    let configuration = store.server_configuration().unwrap().expect("configuration");
    assert_eq!(configuration.outline_id, "outline_first-device");
    assert_ne!(
        store.get_or_create_identity("outline_id", "outline").unwrap(),
        "outline_first-device"
    );
    assert_eq!(store.storage_mode().unwrap(), StorageMode::Local);
}

#[tokio::test]
async fn enrollment_reports_the_refusal_when_there_is_no_outline_to_join() {
    for (status, body, expected) in [
        (404, json!({ "error": { "code": "not_found" } }), "outline_already_seeded"),
        (200, json!({ "outlineId": "outline-1", "state": "seeding" }), "outline_already_seeded"),
        (200, json!({ "outlineId": "../assets", "state": "ready" }), "invalid outline identifier"),
    ] {
        let scratch = Scratch::new();
        let store = scratch.store();
        let stub = occupied_stub(move || reply(status, body.clone()));
        let error = ServerClient::enroll(&http(), &store, &stub.origin, "device-token")
            .await
            .expect_err("nothing to join");
        assert!(error.to_string().contains(expected), "{error}");
        assert!(store.server_configuration().unwrap().is_none());
        assert!(scratch.credential_references().is_empty());
    }
}

#[tokio::test]
async fn a_checkpoint_can_bring_the_assets_it_references() {
    use base64::Engine;
    let scratch = Scratch::new();
    let assets = scratch.assets("local");
    let bytes = png(9);
    let asset_id = scratch.assets("remote").ingest(&bytes, Some("image/png")).unwrap().asset_id;
    let checkpoint = json!({ "checkpoint": { "state": { "doc": { "attrs": { "assetId": asset_id } } } } });
    let encoded = base64::engine::general_purpose::STANDARD.encode(&bytes);
    let answer = checkpoint.clone();
    let stub = Stub::start(move |request| {
        if request.path.starts_with("/api/v1/assets/") {
            reply(200, json!({ "bytesBase64": encoded, "mediaType": "image/png" }))
        } else {
            reply(200, answer.clone())
        }
    });
    let received = stub.client().checkpoint_with_assets(&assets).await.expect("checkpoint");
    assert_eq!(received, checkpoint);
    assert_eq!(assets.read_verified(&asset_id).unwrap(), bytes);
}

#[tokio::test]
async fn verifying_a_connection_uses_the_device_token() {
    let answering = |status: u16, body: Value| {
        Stub::start(move |request| {
            if request.path == "/api/v1/status" {
                reply(200, compatible_status())
            } else {
                reply(status, body.clone())
            }
        })
    };
    let accepting = answering(
        200,
        json!({ "events": [], "currentRevision": 0, "nextAfterRevision": null }),
    );
    accepting.client().verify_connection().await.expect("accepted token");
    let requests = accepting.requests();
    assert_eq!(
        accepting.paths(),
        [
            "GET /api/v1/status",
            "GET /api/v1/outlines/outline-1/events?afterRevision=0&limit=1",
        ]
    );
    assert_eq!(requests[1].authorization.as_deref(), Some("Bearer device-token"));

    let revoked = answering(401, json!({ "error": { "code": "authentication_required" } }));
    // The public status alone still succeeds, so it proves nothing about the token.
    revoked.client().test_connection().await.expect("public status");
    let error = revoked.client().verify_connection().await.expect_err("revoked token");
    assert!(matches!(error, ServerError::AuthenticationRequired));
}
