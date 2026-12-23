use forage_lib::persistence::{
    AgentRunRecord, CheckpointRecord, EventRecord, EventStore, StorageMode,
};
use serde_json::json;
use rusqlite::Connection;
use uuid::Uuid;

fn event(id: &str, base_revision: i64) -> EventRecord {
    EventRecord {
        id: id.to_string(),
        outline_id: "outline-1".to_string(),
        base_revision,
        server_revision: None,
        envelope: json!({ "id": id, "baseRevision": base_revision }),
        status: "pending".to_string(),
        superseded_by: None,
        created_at: "2026-08-30T12:00:00.000Z".to_string(),
    }
}

#[test]
fn appends_reads_and_acknowledges_events_transactionally() {
    let store = EventStore::open_in_memory().expect("open event store");
    store.append(&event("event-1", 0)).expect("append first");
    store.append(&event("event-2", 0)).expect("append second");

    let pending = store
        .pending_events("outline-1", 100)
        .expect("pending events");
    assert_eq!(
        pending
            .iter()
            .map(|event| event.id.as_str())
            .collect::<Vec<_>>(),
        ["event-1", "event-2"]
    );

    store
        .acknowledge_batch("outline-1", &[("event-1", 1), ("event-2", 2)])
        .expect("acknowledge batch");
    assert!(store
        .pending_events("outline-1", 100)
        .expect("pending after ack")
        .is_empty());
    assert_eq!(
        store
            .sync_state("outline-1")
            .expect("sync state")
            .last_acked_revision,
        2
    );
}

#[test]
fn duplicate_append_and_interrupted_acknowledgement_are_idempotent() {
    let store = EventStore::open_in_memory().expect("open event store");
    store.append(&event("event-1", 0)).expect("append");
    store.append(&event("event-1", 0)).expect("retry append");
    store
        .acknowledge_batch("outline-1", &[("event-1", 1)])
        .expect("first ack");
    store
        .acknowledge_batch("outline-1", &[("event-1", 1)])
        .expect("retry ack");

    assert_eq!(
        store
            .events_after_sequence("outline-1", 0)
            .expect("events")
            .len(),
        1
    );
    assert_eq!(
        store
            .sync_state("outline-1")
            .expect("sync state")
            .last_acked_revision,
        1
    );
}

#[test]
fn keeps_superseded_pending_events_for_recovery_but_excludes_them_from_outbox() {
    let store = EventStore::open_in_memory().expect("open event store");
    store.append(&event("event-old", 0)).expect("append old");
    store.append(&event("event-new", 1)).expect("append new");
    store
        .supersede("event-old", "event-new")
        .expect("supersede");

    let pending = store.pending_events("outline-1", 100).expect("pending");
    assert_eq!(
        pending
            .iter()
            .map(|event| event.id.as_str())
            .collect::<Vec<_>>(),
        ["event-new"]
    );
    assert_eq!(
        store
            .event("event-old")
            .expect("read old")
            .unwrap()
            .superseded_by
            .as_deref(),
        Some("event-new")
    );
}

#[test]
fn commits_an_accepted_rebase_as_one_local_transaction() {
    let store = EventStore::open_in_memory().expect("open event store");
    store
        .append(&event("event-old", 0))
        .expect("append original");
    let mut pulled = event("event-remote", 0);
    pulled.status = "accepted".to_string();
    pulled.server_revision = Some(1);
    let replacement = event("event-new", 1);

    store
        .commit_rebase(
            "outline-1",
            &[pulled],
            &[("event-old".to_string(), replacement)],
            1,
            &[("event-new", 2)],
        )
        .expect("commit rebase");

    assert_eq!(
        store
            .event("event-old")
            .expect("old event")
            .unwrap()
            .superseded_by
            .as_deref(),
        Some("event-new")
    );
    assert!(store
        .pending_events("outline-1", 100)
        .expect("pending")
        .is_empty());
    let state = store.sync_state("outline-1").expect("sync state");
    assert_eq!(state.last_pulled_revision, 1);
    assert_eq!(state.last_acked_revision, 2);
}

#[test]
fn stores_rebased_events_as_pending_until_the_server_acknowledges_them() {
    let store = EventStore::open_in_memory().expect("open event store");
    store.append(&event("event-sent", 0)).expect("append sent");
    store.append(&event("event-old", 0)).expect("append original");
    let mut pulled = event("event-remote", 1);
    pulled.status = "accepted".to_string();
    pulled.server_revision = Some(2);

    store
        .commit_rebase(
            "outline-1",
            &[pulled],
            &[("event-old".to_string(), event("event-new", 2))],
            2,
            &[("event-sent", 1)],
        )
        .expect("commit rebase");

    let pending = store.pending_events("outline-1", 100).expect("pending");
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0].record.id, "event-new");
    let sent = store.event("event-sent").expect("sent event").unwrap();
    assert_eq!(sent.status, "accepted");
    assert_eq!(sent.server_revision, Some(1));

    store.acknowledge_batch("outline-1", &[("event-new", 3)]).expect("acknowledge");
    assert!(store.pending_events("outline-1", 100).expect("pending").is_empty());
}

#[test]
fn rolls_back_every_local_rebase_write_when_one_event_conflicts() {
    let store = EventStore::open_in_memory().expect("open event store");
    store
        .append(&event("event-old", 0))
        .expect("append original");
    let mut pulled = event("event-remote", 0);
    pulled.status = "accepted".to_string();
    pulled.server_revision = Some(1);
    let mut conflicting_replacement = event("event-old", 1);
    conflicting_replacement.envelope = json!({ "id": "event-old", "changed": true });

    assert!(store
        .commit_rebase(
            "outline-1",
            &[pulled],
            &[("event-old".to_string(), conflicting_replacement)],
            1,
            &[("event-old", 2)],
        )
        .is_err());

    assert!(store
        .event("event-remote")
        .expect("remote lookup")
        .is_none());
    assert_eq!(
        store
            .event("event-old")
            .expect("old event")
            .unwrap()
            .superseded_by,
        None
    );
    assert_eq!(
        store
            .sync_state("outline-1")
            .expect("sync state")
            .last_pulled_revision,
        0
    );
}

#[test]
fn skips_a_corrupted_newest_checkpoint_and_uses_the_latest_verified_compatible_one() {
    let store = EventStore::open_in_memory().expect("open event store");
    let valid = CheckpointRecord {
        id: "checkpoint-1".to_string(),
        outline_id: "outline-1".to_string(),
        document_version: 1,
        schema_epoch: 1,
        local_sequence: 1,
        server_revision: 1,
        state_json: "{\"doc\":1}".to_string(),
        integrity_hash: EventStore::checkpoint_hash("{\"doc\":1}"),
        created_at: "2026-08-30T12:00:00.000Z".to_string(),
    };
    let mut corrupt = valid.clone();
    corrupt.id = "checkpoint-2".to_string();
    corrupt.local_sequence = 2;
    corrupt.state_json = "{\"doc\":2}".to_string();
    store.save_checkpoint(&valid).expect("valid checkpoint");
    store.save_checkpoint(&corrupt).expect("corrupt checkpoint");

    let selected = store
        .latest_compatible_checkpoint("outline-1", 1, 1)
        .expect("select checkpoint")
        .expect("checkpoint exists");
    assert_eq!(selected.id, "checkpoint-1");
}

#[test]
fn upcasts_a_legacy_zero_sequence_reset_checkpoint_to_its_event_barrier() {
    let store = EventStore::open_in_memory().expect("open event store");
    let mut first = event("event-1", 0);
    first.created_at = "2026-08-30T12:00:00.000Z".to_string();
    let mut second = event("event-2", 0);
    second.created_at = "2026-08-30T12:01:00.000Z".to_string();
    let mut after_reset = event("event-3", 0);
    after_reset.created_at = "2026-08-30T12:03:00.000Z".to_string();
    after_reset.envelope = json!({
        "type": "document.steps_applied",
        "payload": {
            "beforeHash": EventStore::checkpoint_hash("{\"type\":\"doc\"}")
        }
    });
    store.append(&first).expect("append first");
    store.append(&second).expect("append second");
    store.append(&after_reset).expect("append after reset");

    let old = CheckpointRecord {
        id: "checkpoint-old".to_string(),
        outline_id: "outline-1".to_string(),
        document_version: 1,
        schema_epoch: 1,
        local_sequence: 2,
        server_revision: 0,
        state_json: "{\"doc\":\"old\"}".to_string(),
        integrity_hash: EventStore::checkpoint_hash("{\"doc\":\"old\"}"),
        created_at: "2026-08-30T12:01:30.000Z".to_string(),
    };
    let reset = CheckpointRecord {
        id: "checkpoint-reset".to_string(),
        local_sequence: 0,
        state_json: "{\"doc\":{\"type\":\"doc\"},\"trash\":[],\"shortcuts\":[],\"schemaEpoch\":1}"
            .to_string(),
        integrity_hash: EventStore::checkpoint_hash(
            "{\"doc\":{\"type\":\"doc\"},\"trash\":[],\"shortcuts\":[],\"schemaEpoch\":1}",
        ),
        created_at: "2026-08-30T12:02:00.000Z".to_string(),
        ..old.clone()
    };
    store.save_checkpoint(&old).expect("old checkpoint");
    store
        .save_checkpoint(&reset)
        .expect("legacy reset checkpoint");

    let selected = store
        .latest_compatible_checkpoint("outline-1", 1, 1)
        .expect("select checkpoint")
        .expect("checkpoint exists");

    assert_eq!(selected.id, "checkpoint-reset");
    assert_eq!(selected.local_sequence, 2);
    assert_eq!(
        store
            .events_after_sequence("outline-1", selected.local_sequence)
            .expect("events after reset")
            .iter()
            .map(|stored| stored.id.as_str())
            .collect::<Vec<_>>(),
        ["event-3"]
    );
}

#[test]
fn does_not_infer_a_legacy_reset_barrier_without_a_matching_next_document_event() {
    let store = EventStore::open_in_memory().expect("open event store");
    let mut before_reset = event("event-before", 0);
    before_reset.created_at = "2026-08-30T12:00:00.000Z".to_string();
    let mut ambiguous = event("event-ambiguous", 0);
    ambiguous.created_at = "2026-08-30T12:03:00.000Z".to_string();
    ambiguous.envelope = json!({ "type": "shortcut.created", "payload": {} });
    store.append(&before_reset).expect("append before reset");
    store.append(&ambiguous).expect("append ambiguous event");

    let old = CheckpointRecord {
        id: "checkpoint-old".to_string(),
        outline_id: "outline-1".to_string(),
        document_version: 1,
        schema_epoch: 1,
        local_sequence: 1,
        server_revision: 0,
        state_json: "{\"doc\":\"old\"}".to_string(),
        integrity_hash: EventStore::checkpoint_hash("{\"doc\":\"old\"}"),
        created_at: "2026-08-30T12:01:00.000Z".to_string(),
    };
    let reset_state =
        "{\"doc\":{\"type\":\"doc\"},\"trash\":[],\"shortcuts\":[],\"schemaEpoch\":1}";
    let reset = CheckpointRecord {
        id: "checkpoint-reset".to_string(),
        local_sequence: 0,
        state_json: reset_state.to_string(),
        integrity_hash: EventStore::checkpoint_hash(reset_state),
        created_at: "2026-08-30T12:02:00.000Z".to_string(),
        ..old.clone()
    };
    store.save_checkpoint(&old).expect("old checkpoint");
    store.save_checkpoint(&reset).expect("reset checkpoint");

    let selected = store
        .latest_compatible_checkpoint("outline-1", 1, 1)
        .expect("select checkpoint")
        .expect("checkpoint exists");

    assert_eq!(selected.id, "checkpoint-old");
    assert_eq!(selected.local_sequence, 1);
}

#[test]
fn does_not_fall_back_to_an_older_reset_when_the_newest_reset_is_ambiguous() {
    let store = EventStore::open_in_memory().expect("open event store");
    let mut before_reset = event("event-before", 0);
    before_reset.created_at = "2026-08-30T12:00:00.000Z".to_string();
    let mut after_first_reset = event("event-after-first-reset", 0);
    after_first_reset.created_at = "2026-08-30T12:03:00.000Z".to_string();
    after_first_reset.envelope = json!({
        "type": "document.steps_applied",
        "payload": {
            "beforeHash": EventStore::checkpoint_hash("{\"reset\":1,\"type\":\"doc\"}")
        }
    });
    store.append(&before_reset).expect("append before reset");
    store
        .append(&after_first_reset)
        .expect("append after first reset");

    let old = CheckpointRecord {
        id: "checkpoint-old".to_string(),
        outline_id: "outline-1".to_string(),
        document_version: 1,
        schema_epoch: 1,
        local_sequence: 1,
        server_revision: 0,
        state_json: "{\"doc\":\"old\"}".to_string(),
        integrity_hash: EventStore::checkpoint_hash("{\"doc\":\"old\"}"),
        created_at: "2026-08-30T12:01:00.000Z".to_string(),
    };
    let first_state =
        "{\"doc\":{\"type\":\"doc\",\"reset\":1},\"trash\":[],\"shortcuts\":[],\"schemaEpoch\":1}";
    let first_reset = CheckpointRecord {
        id: "checkpoint-reset-1".to_string(),
        local_sequence: 0,
        state_json: first_state.to_string(),
        integrity_hash: EventStore::checkpoint_hash(first_state),
        created_at: "2026-08-30T12:02:00.000Z".to_string(),
        ..old.clone()
    };
    let newest_state =
        "{\"doc\":{\"type\":\"doc\",\"reset\":2},\"trash\":[],\"shortcuts\":[],\"schemaEpoch\":1}";
    let newest_reset = CheckpointRecord {
        id: "checkpoint-reset-2".to_string(),
        state_json: newest_state.to_string(),
        integrity_hash: EventStore::checkpoint_hash(newest_state),
        created_at: "2026-08-30T12:04:00.000Z".to_string(),
        ..first_reset.clone()
    };
    store.save_checkpoint(&old).expect("old checkpoint");
    store.save_checkpoint(&first_reset).expect("first reset");
    store.save_checkpoint(&newest_reset).expect("newest reset");

    let selected = store
        .latest_compatible_checkpoint("outline-1", 1, 1)
        .expect("select checkpoint")
        .expect("checkpoint exists");

    assert_eq!(selected.id, "checkpoint-old");
    assert_eq!(selected.local_sequence, 1);
}

#[test]
fn persists_explicit_local_or_server_mode() {
    let store = EventStore::open_in_memory().expect("open event store");
    assert_eq!(
        store.storage_mode().expect("default mode"),
        StorageMode::Local
    );
    store
        .set_storage_mode(StorageMode::Server)
        .expect("set mode");
    assert_eq!(
        store.storage_mode().expect("server mode"),
        StorageMode::Server
    );
}

#[test]
fn creates_stable_local_identity_values_once() {
    let store = EventStore::open_in_memory().expect("open event store");
    let first = store
        .get_or_create_identity("device_id", "device")
        .expect("first identity");
    let second = store
        .get_or_create_identity("device_id", "device")
        .expect("second identity");
    assert_eq!(first, second);
    assert!(first.starts_with("device_"));
}

fn agent_run(id: &str, status: &str) -> AgentRunRecord {
    AgentRunRecord {
        id: id.to_string(),
        outline_id: "outline-1".to_string(),
        snapshot: json!({ "version": 1, "runId": id, "credentialRef": "local-openai" }),
        status: status.to_string(),
        attempt_count: 0,
        result_identity: None,
        result: None,
        retry_of_run_id: None,
        cancel_requested_at: None,
        error_code: None,
        created_at: "2026-08-31T10:00:00.000Z".to_string(),
        updated_at: "2026-08-31T10:00:00.000Z".to_string(),
    }
}

#[test]
fn persists_local_agent_runs_ordered_activity_and_one_terminal_result() {
    let store = EventStore::open_in_memory().expect("open event store");
    store
        .admit_agent_run(&agent_run("run-1", "queued"))
        .expect("admit run");
    store
        .begin_agent_attempt("run-1", "2026-08-31T10:00:01.000Z")
        .expect("begin attempt");
    let first = store
        .append_agent_activity(
            "run-1",
            &json!({ "kind": "status", "label": "Running" }),
            "2026-08-31T10:00:01.000Z",
        )
        .expect("first activity");
    let second = store
        .append_agent_activity(
            "run-1",
            &json!({ "kind": "output", "label": "Ready" }),
            "2026-08-31T10:00:02.000Z",
        )
        .expect("second activity");
    assert_eq!((first, second), (1, 2));

    store
        .settle_agent_run(
            "run-1",
            "completed",
            Some("result-run-1"),
            Some(&json!({ "version": 1, "nodes": [{ "type": "text", "text": "Done" }], "sources": [] })),
            None,
            "2026-08-31T10:00:03.000Z",
        )
        .expect("settle run");

    let loaded = store
        .agent_run("run-1")
        .expect("load run")
        .expect("run exists");
    assert_eq!(loaded.status, "completed");
    assert_eq!(loaded.attempt_count, 1);
    assert_eq!(loaded.result_identity.as_deref(), Some("result-run-1"));
    let activity = store
        .agent_activity_after("run-1", 0, 100)
        .expect("activity");
    assert_eq!(
        activity
            .iter()
            .map(|event| event.sequence)
            .collect::<Vec<_>>(),
        [1, 2]
    );

    let duplicate = store.settle_agent_run(
        "run-1",
        "completed",
        Some("different-result"),
        Some(&json!({ "version": 1, "nodes": [{ "type": "text", "text": "Duplicate" }], "sources": [] })),
        None,
        "2026-08-31T10:00:04.000Z",
    );
    assert!(duplicate.is_err());
}

#[test]
fn retains_unplaced_local_results_until_explicit_placement() {
    let store = EventStore::open_in_memory().expect("open event store");
    store
        .admit_agent_run(&agent_run("run-unplaced", "queued"))
        .expect("admit run");
    store
        .begin_agent_attempt("run-unplaced", "2026-09-20T10:00:01.000Z")
        .expect("begin attempt");
    let result = json!({
        "version": 2,
        "nodes": [{ "type": "text", "segments": [{ "type": "text", "text": "Retained" }] }],
        "sources": []
    });
    store
        .settle_agent_run(
            "run-unplaced",
            "completed_unplaced",
            Some("result:run-unplaced"),
            Some(&result),
            None,
            "2026-09-20T10:00:02.000Z",
        )
        .expect("retain result");

    let retained = store.agent_run("run-unplaced").unwrap().unwrap();
    assert_eq!(retained.status, "completed_unplaced");
    assert_eq!(retained.result.as_ref(), Some(&result));
    assert_eq!(store.clear_agent_runs("outline-1").unwrap(), 0);
    assert!(store.agent_run("run-unplaced").unwrap().is_some());

    store
        .place_agent_run_result("run-unplaced", "2026-09-20T10:00:03.000Z")
        .expect("place result");
    store
        .place_agent_run_result("run-unplaced", "2026-09-20T10:00:04.000Z")
        .expect("idempotent placement");
    assert_eq!(
        store.agent_run("run-unplaced").unwrap().unwrap().status,
        "completed"
    );
    assert_eq!(store.clear_agent_runs("outline-1").unwrap(), 1);
}

#[test]
fn migrates_existing_local_run_history_for_unplaced_results() {
    let path = std::env::temp_dir().join(format!("forage-agent-runs-{}.sqlite3", Uuid::new_v4()));
    let connection = Connection::open(&path).expect("open legacy database");
    connection
        .execute_batch(
            "CREATE TABLE local_agent_runs (
                id TEXT PRIMARY KEY NOT NULL,
                outline_id TEXT NOT NULL,
                snapshot_json TEXT NOT NULL,
                status TEXT NOT NULL CHECK (status IN (
                    'queued', 'running', 'retry_wait', 'completed', 'failed', 'cancelled', 'interrupted'
                )),
                attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
                result_identity TEXT UNIQUE,
                result_json TEXT,
                retry_of_run_id TEXT REFERENCES local_agent_runs(id),
                cancel_requested_at TEXT,
                error_code TEXT,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                CHECK ((result_identity IS NULL) = (result_json IS NULL))
            );
            INSERT INTO local_agent_runs
                (id,outline_id,snapshot_json,status,attempt_count,created_at,updated_at)
            VALUES
                ('legacy-run','outline-1','{}','completed',1,
                 '2026-09-19T10:00:00.000Z','2026-09-19T10:00:01.000Z');",
        )
        .expect("create legacy run table");
    drop(connection);

    let store = EventStore::open(&path).expect("migrate event store");
    assert_eq!(store.agent_run("legacy-run").unwrap().unwrap().status, "completed");
    store
        .admit_agent_run(&agent_run("new-run", "queued"))
        .expect("admit after migration");
    store
        .begin_agent_attempt("new-run", "2026-09-20T10:00:01.000Z")
        .expect("begin new run");
    store
        .settle_agent_run(
            "new-run",
            "completed_unplaced",
            Some("result:new-run"),
            Some(&json!({ "version": 2, "nodes": [{ "type": "text", "segments": [{ "type": "text", "text": "Saved" }] }], "sources": [] })),
            None,
            "2026-09-20T10:00:02.000Z",
        )
        .expect("retain after migration");
    drop(store);
    for suffix in ["", "-wal", "-shm"] {
        let _ = std::fs::remove_file(format!("{}{}", path.display(), suffix));
    }
}

#[test]
fn cancellation_retry_and_startup_interruption_preserve_history() {
    let store = EventStore::open_in_memory().expect("open event store");
    store
        .admit_agent_run(&agent_run("queued", "queued"))
        .expect("queued");
    store
        .admit_agent_run(&agent_run("running", "queued"))
        .expect("running");
    store
        .begin_agent_attempt("running", "2026-08-31T10:00:01.000Z")
        .expect("begin running");
    store
        .cancel_agent_run("queued", "2026-08-31T10:00:02.000Z")
        .expect("cancel queued");
    assert_eq!(
        store.agent_run("queued").unwrap().unwrap().status,
        "cancelled"
    );

    let interrupted = store
        .interrupt_unfinished_agent_runs("2026-08-31T10:00:03.000Z")
        .expect("interrupt unfinished");
    assert_eq!(interrupted, 1);
    assert_eq!(
        store.agent_run("running").unwrap().unwrap().status,
        "interrupted"
    );

    let mut retry = agent_run("retry", "queued");
    retry.retry_of_run_id = Some("running".to_string());
    store
        .retry_agent_run("running", &retry)
        .expect("retry terminal run");
    assert_eq!(
        store
            .agent_run("retry")
            .unwrap()
            .unwrap()
            .retry_of_run_id
            .as_deref(),
        Some("running")
    );
    assert_eq!(
        store.agent_run("running").unwrap().unwrap().status,
        "interrupted"
    );
}

#[test]
fn returns_recent_agent_runs_with_activity_and_clears_them_per_outline() {
    let store = EventStore::open_in_memory().expect("open event store");
    let mut older = agent_run("run-old", "queued");
    older.created_at = "2026-08-31T09:00:00.000Z".to_string();
    store.admit_agent_run(&older).expect("admit older run");
    store
        .admit_agent_run(&agent_run("run-new", "queued"))
        .expect("admit newer run");
    let mut other_outline = agent_run("run-other", "queued");
    other_outline.outline_id = "outline-2".to_string();
    store
        .admit_agent_run(&other_outline)
        .expect("admit other outline run");
    store
        .append_agent_activity(
            "run-new",
            &json!({ "id": "thinking-1", "sequence": 1, "kind": "thinking", "label": "Thinking" }),
            "2026-08-31T10:00:01.000Z",
        )
        .expect("append activity");

    let history = store
        .recent_agent_runs("outline-1", 10)
        .expect("recent runs");
    assert_eq!(
        history
            .iter()
            .map(|entry| entry.run.id.as_str())
            .collect::<Vec<_>>(),
        vec!["run-new", "run-old"]
    );
    assert_eq!(history[0].activity.len(), 1);
    assert_eq!(history[0].activity[0].event["label"], json!("Thinking"));
    assert!(history[1].activity.is_empty());

    // Active work survives clearing activity; settled runs can be forgotten.
    assert_eq!(store.clear_agent_runs("outline-1").unwrap(), 0);
    for run_id in ["run-old", "run-new"] {
        store.begin_agent_attempt(run_id, "2026-08-31T10:00:02.000Z").unwrap();
        store.settle_agent_run(run_id, "completed", None, None, None, "2026-08-31T10:00:03.000Z").unwrap();
    }
    let removed = store.clear_agent_runs("outline-1").expect("clear runs");
    assert_eq!(removed, 2);
    assert!(store
        .recent_agent_runs("outline-1", 10)
        .expect("recent runs after clear")
        .is_empty());
    assert!(store.agent_run("run-other").expect("other run").is_some());
    assert!(store
        .agent_activity_after("run-new", 0, 100)
        .expect("activity after clear")
        .is_empty());
}

#[test]
fn mark_seeded_settles_pending_events_and_writes_the_genesis_checkpoint() {
    let store = EventStore::open_in_memory().expect("open event store");
    store.append(&event("event-1", 0)).expect("append first");
    store.append(&event("event-2", 0)).expect("append second");

    let checkpoint = CheckpointRecord {
        id: "checkpoint-seed".to_string(),
        outline_id: "outline-1".to_string(),
        document_version: 1,
        schema_epoch: 1,
        local_sequence: 2,
        server_revision: 0,
        state_json: "{\"doc\":1}".to_string(),
        integrity_hash: EventStore::checkpoint_hash("{\"doc\":1}"),
        created_at: "2026-09-12T12:00:00.000Z".to_string(),
    };
    store
        .mark_seeded("outline-1", &checkpoint)
        .expect("mark seeded");

    assert!(store
        .pending_events("outline-1", 100)
        .expect("pending after seed")
        .is_empty());
    let stored = store
        .latest_compatible_checkpoint("outline-1", 1, 1)
        .expect("load checkpoint")
        .expect("checkpoint exists");
    assert_eq!(stored.server_revision, 0);
    assert_eq!(stored.id, "checkpoint-seed");
}

#[test]
fn mark_seeded_leaves_another_outline_outbox_untouched() {
    let store = EventStore::open_in_memory().expect("open event store");
    store.append(&event("event-1", 0)).expect("append");
    let mut other = event("event-other", 0);
    other.outline_id = "outline-2".to_string();
    store.append(&other).expect("append other outline");

    let checkpoint = CheckpointRecord {
        id: "checkpoint-seed".to_string(),
        outline_id: "outline-1".to_string(),
        document_version: 1,
        schema_epoch: 1,
        local_sequence: 0,
        server_revision: 0,
        state_json: "{\"doc\":1}".to_string(),
        integrity_hash: EventStore::checkpoint_hash("{\"doc\":1}"),
        created_at: "2026-09-12T12:00:00.000Z".to_string(),
    };
    store
        .mark_seeded("outline-1", &checkpoint)
        .expect("mark seeded");

    assert_eq!(
        store
            .pending_events("outline-2", 100)
            .expect("other outline pending")
            .len(),
        1
    );
}

#[test]
fn reads_only_the_newest_events_at_or_before_a_sequence() {
    let store = EventStore::open_in_memory().expect("open event store");
    for index in 1..=10 {
        store
            .append(&event(&format!("event-{index}"), 0))
            .expect("append");
    }

    let page = store
        .events_before_sequence("outline-1", 8, 3)
        .expect("read page");
    assert_eq!(
        page.iter().map(|event| event.id.as_str()).collect::<Vec<_>>(),
        ["event-6", "event-7", "event-8"]
    );

    let beginning = store
        .events_before_sequence("outline-1", 2, 50)
        .expect("read beginning");
    assert_eq!(
        beginning
            .iter()
            .map(|event| event.id.as_str())
            .collect::<Vec<_>>(),
        ["event-1", "event-2"]
    );
    assert!(store
        .events_before_sequence("outline-1", 0, 10)
        .expect("read empty")
        .is_empty());
}

#[test]
fn prunes_superseded_checkpoints_and_keeps_the_newest_generation() {
    let store = EventStore::open_in_memory().expect("open event store");
    for index in 1..=(EventStore::CHECKPOINT_RETENTION + 5) {
        let state = format!("{{\"doc\":{index}}}");
        store
            .save_checkpoint(&CheckpointRecord {
                id: format!("checkpoint-{index}"),
                outline_id: "outline-1".to_string(),
                document_version: 1,
                schema_epoch: 1,
                local_sequence: index,
                server_revision: index,
                integrity_hash: EventStore::checkpoint_hash(&state),
                state_json: state,
                created_at: "2026-08-30T12:00:00.000Z".to_string(),
            })
            .expect("save checkpoint");
    }

    let retained = store
        .checkpoint_count("outline-1")
        .expect("count checkpoints");
    assert_eq!(retained, EventStore::CHECKPOINT_RETENTION);
    let selected = store
        .latest_compatible_checkpoint("outline-1", 1, 1)
        .expect("select checkpoint")
        .expect("checkpoint exists");
    assert_eq!(
        selected.id,
        format!("checkpoint-{}", EventStore::CHECKPOINT_RETENTION + 5)
    );
}

#[test]
fn keeps_enough_checkpoint_history_to_survive_a_corrupted_newest_one() {
    let store = EventStore::open_in_memory().expect("open event store");
    for index in 1..=(EventStore::CHECKPOINT_RETENTION + 5) {
        let state = format!("{{\"doc\":{index}}}");
        let newest = index == EventStore::CHECKPOINT_RETENTION + 5;
        store
            .save_checkpoint(&CheckpointRecord {
                id: format!("checkpoint-{index}"),
                outline_id: "outline-1".to_string(),
                document_version: 1,
                schema_epoch: 1,
                local_sequence: index,
                server_revision: index,
                integrity_hash: if newest {
                    EventStore::checkpoint_hash("{\"doc\":0}")
                } else {
                    EventStore::checkpoint_hash(&state)
                },
                state_json: state,
                created_at: "2026-08-30T12:00:00.000Z".to_string(),
            })
            .expect("save checkpoint");
    }

    let selected = store
        .latest_compatible_checkpoint("outline-1", 1, 1)
        .expect("select checkpoint")
        .expect("checkpoint exists");
    assert_eq!(
        selected.id,
        format!("checkpoint-{}", EventStore::CHECKPOINT_RETENTION + 4)
    );
}

#[test]
fn durable_runs_resume_and_placement_settles_with_the_document_event() {
    let store = EventStore::open_in_memory().unwrap();
    let mut run = agent_run("durable-run", "queued");
    run.snapshot["runtime"] = json!("pi-durable");
    store.admit_agent_run(&run).unwrap();
    store.begin_agent_attempt("durable-run", "2026-10-18T10:00:00Z").unwrap();
    store.interrupt_unfinished_agent_runs("2026-10-18T10:00:01Z").unwrap();
    let queued = store.agent_run("durable-run").unwrap().unwrap();
    assert_eq!(queued.status, "queued");
    assert_eq!(queued.error_code.as_deref(), Some("desktop_restarted"));
    assert_eq!(store.begin_agent_attempt("durable-run", "2026-10-18T10:00:02Z").unwrap(), 2);
    let result = json!({ "version": 1, "nodes": [{ "type": "text", "text": "Recovered" }], "sources": [] });
    store.settle_agent_run("durable-run", "completed_unplaced", Some("result:durable-run"), Some(&result), None, "2026-10-18T10:00:03Z").unwrap();
    let mut placed = event("placement-event", 0);
    placed.envelope["type"] = json!("document.steps_applied");
    placed.envelope["changeGroupId"] = json!("agent-result:durable-run");
    store.append(&placed).unwrap();
    assert_eq!(store.agent_run("durable-run").unwrap().unwrap().status, "completed");
    store.append(&placed).unwrap();
    assert_eq!(store.events_after_sequence("outline-1", 0).unwrap().len(), 1);
}

fn schema_version(path: &std::path::Path) -> i64 {
    Connection::open(path)
        .expect("open database")
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .expect("read schema version")
}

fn remove_database(path: &std::path::Path) {
    for suffix in ["", "-wal", "-shm"] {
        let _ = std::fs::remove_file(format!("{}{}", path.display(), suffix));
    }
}

#[test]
fn records_the_schema_version_of_a_fresh_database_and_reopens_without_migrating() {
    let path = std::env::temp_dir().join(format!("forage-schema-fresh-{}.sqlite3", Uuid::new_v4()));
    let store = EventStore::open(&path).expect("create event store");
    store.append(&event("event-1", 0)).expect("append");
    drop(store);
    assert_eq!(schema_version(&path), forage_lib::persistence::SCHEMA_VERSION);

    // A recorded version is trusted: reopening applies nothing and leaves the
    // schema text exactly as it was.
    let connection = Connection::open(&path).expect("open database");
    let before: String = connection
        .query_row(
            "SELECT group_concat(sql, ';') FROM sqlite_master WHERE sql IS NOT NULL",
            [],
            |row| row.get(0),
        )
        .expect("schema");
    drop(connection);
    let store = EventStore::open(&path).expect("reopen event store");
    assert_eq!(store.event("event-1").unwrap().unwrap().id, "event-1");
    drop(store);
    let after: String = Connection::open(&path)
        .expect("open database")
        .query_row(
            "SELECT group_concat(sql, ';') FROM sqlite_master WHERE sql IS NOT NULL",
            [],
            |row| row.get(0),
        )
        .expect("schema");
    assert_eq!(before, after);
    assert_eq!(schema_version(&path), forage_lib::persistence::SCHEMA_VERSION);
    remove_database(&path);
}

#[test]
fn derives_the_version_of_a_database_created_before_version_tracking_once() {
    let path = std::env::temp_dir().join(format!("forage-schema-legacy-{}.sqlite3", Uuid::new_v4()));
    let connection = Connection::open(&path).expect("open legacy database");
    // What a build without tracking left behind: migrations 1 to 3 applied, the
    // run table still without `completed_unplaced`, and no recorded version.
    connection
        .execute_batch(include_str!("../migrations/0001_event_store.sql"))
        .expect("first migration");
    connection
        .execute_batch(
            &include_str!("../migrations/0002_agent_executor.sql")
                .replace("'completed', 'completed_unplaced',", "'completed',"),
        )
        .expect("second migration");
    connection
        .execute_batch(include_str!("../migrations/0003_local_credentials.sql"))
        .expect("third migration");
    connection
        .execute_batch(
            "INSERT INTO local_agent_runs
                (id,outline_id,snapshot_json,status,attempt_count,created_at,updated_at)
             VALUES ('legacy-run','outline-1','{}','completed',1,
                 '2026-09-19T10:00:00.000Z','2026-09-19T10:00:01.000Z');
             INSERT INTO local_credentials(reference, secret, created_at, updated_at)
             VALUES ('local-openai','secret','2026-09-19T10:00:00.000Z','2026-09-19T10:00:00.000Z');",
        )
        .expect("legacy rows");
    drop(connection);
    assert_eq!(schema_version(&path), 0);

    let store = EventStore::open(&path).expect("open legacy event store");
    assert_eq!(store.agent_run("legacy-run").unwrap().unwrap().status, "completed");
    assert_eq!(store.load_credential("local-openai").unwrap(), "secret");
    store
        .admit_agent_run(&agent_run("unplaced", "queued"))
        .expect("admit");
    store
        .begin_agent_attempt("unplaced", "2026-09-20T10:00:01.000Z")
        .expect("begin");
    store
        .settle_agent_run(
            "unplaced",
            "completed_unplaced",
            Some("result:unplaced"),
            Some(&json!({ "version": 2, "nodes": [], "sources": [] })),
            None,
            "2026-09-20T10:00:02.000Z",
        )
        .expect("the migrated table accepts the newer status");
    drop(store);
    assert_eq!(schema_version(&path), forage_lib::persistence::SCHEMA_VERSION);

    let store = EventStore::open(&path).expect("reopen migrated event store");
    assert_eq!(store.agent_run("unplaced").unwrap().unwrap().status, "completed_unplaced");
    drop(store);
    remove_database(&path);
}

#[test]
fn an_untracked_database_already_at_the_latest_shape_is_recorded_as_current() {
    let path = std::env::temp_dir().join(format!("forage-schema-current-{}.sqlite3", Uuid::new_v4()));
    let connection = Connection::open(&path).expect("open database");
    for sql in [
        include_str!("../migrations/0001_event_store.sql"),
        include_str!("../migrations/0002_agent_executor.sql"),
        include_str!("../migrations/0003_local_credentials.sql"),
    ] {
        connection.execute_batch(sql).expect("migration");
    }
    drop(connection);
    assert_eq!(schema_version(&path), 0);
    drop(EventStore::open(&path).expect("open event store"));
    assert_eq!(schema_version(&path), forage_lib::persistence::SCHEMA_VERSION);
    remove_database(&path);
}

#[test]
fn refuses_a_database_from_a_newer_build_and_leaves_it_unchanged() {
    let path = std::env::temp_dir().join(format!("forage-schema-newer-{}.sqlite3", Uuid::new_v4()));
    let store = EventStore::open(&path).expect("create event store");
    store.append(&event("event-1", 0)).expect("append");
    drop(store);
    let newer = forage_lib::persistence::SCHEMA_VERSION + 1;
    let connection = Connection::open(&path).expect("open database");
    connection
        .pragma_update(None, "user_version", newer)
        .expect("mark newer");
    // Something only a newer build would have written.
    connection
        .execute_batch("CREATE TABLE from_a_newer_build (value TEXT)")
        .expect("newer table");
    drop(connection);
    let before = std::fs::read(&path).expect("read database");

    let error = match EventStore::open(&path) {
        Ok(_) => panic!("opened a database from a newer build"),
        Err(error) => error,
    };
    assert!(matches!(
        error,
        forage_lib::persistence::StoreError::UnsupportedSchema { found, supported }
            if found == newer && supported == forage_lib::persistence::SCHEMA_VERSION
    ));
    assert_eq!(std::fs::read(&path).expect("read database"), before);
    assert_eq!(schema_version(&path), newer);
    remove_database(&path);
}

#[test]
fn concurrent_appends_get_gapless_sequences_and_keep_each_writers_order() {
    use std::sync::{Arc, Barrier};

    const WRITERS: usize = 8;
    const EVENTS_PER_WRITER: usize = 40;

    let path = std::env::temp_dir().join(format!("forage-concurrent-{}.sqlite3", Uuid::new_v4()));
    let store = Arc::new(EventStore::open(&path).expect("open event store"));
    let start = Arc::new(Barrier::new(WRITERS));

    // Each writer behaves like the frontend's append queue: it waits for one
    // append to return before issuing the next, while other writers interleave.
    let writers = (0..WRITERS)
        .map(|writer| {
            let store = store.clone();
            let start = start.clone();
            std::thread::spawn(move || {
                start.wait();
                (0..EVENTS_PER_WRITER)
                    .map(|index| {
                        store
                            .append(&event(&format!("writer-{writer}-event-{index:03}"), 0))
                            .expect("append")
                    })
                    .collect::<Vec<i64>>()
            })
        })
        .collect::<Vec<_>>();
    let returned = writers
        .into_iter()
        .map(|writer| writer.join().expect("writer thread"))
        .collect::<Vec<_>>();

    // The sequence an append returns only ever grows for its own writer.
    for sequences in &returned {
        assert!(sequences.windows(2).all(|pair| pair[0] < pair[1]));
    }

    // Together the writers were handed every sequence exactly once, no gaps.
    let mut all = returned.iter().flatten().copied().collect::<Vec<_>>();
    all.sort_unstable();
    let total = (WRITERS * EVENTS_PER_WRITER) as i64;
    assert_eq!(all, (1..=total).collect::<Vec<_>>());

    // Stored order agrees with what each append reported, and within one
    // writer it is the order in which that writer issued its events.
    let stored = store.events_after_sequence("outline-1", 0).expect("stored events");
    assert_eq!(stored.len(), WRITERS * EVENTS_PER_WRITER);
    for (writer, sequences) in returned.iter().enumerate() {
        let prefix = format!("writer-{writer}-event-");
        let own = stored
            .iter()
            .filter(|event| event.id.starts_with(&prefix))
            .collect::<Vec<_>>();
        assert_eq!(
            own.iter().map(|event| event.local_sequence).collect::<Vec<_>>(),
            *sequences
        );
        assert_eq!(
            own.iter().map(|event| event.id.clone()).collect::<Vec<_>>(),
            (0..EVENTS_PER_WRITER)
                .map(|index| format!("{prefix}{index:03}"))
                .collect::<Vec<_>>()
        );
    }
    assert_eq!(
        store.pending_events("outline-1", 1000).expect("outbox").len(),
        WRITERS * EVENTS_PER_WRITER
    );

    drop(store);
    remove_database(&path);
}

#[test]
fn pages_events_after_a_sequence_in_order_until_a_short_page() {
    let store = EventStore::open_in_memory().expect("open event store");
    for index in 1..=7 {
        store
            .append(&event(&format!("event-{index}"), 0))
            .expect("append");
    }
    let mut other = event("other-outline-event", 0);
    other.outline_id = "outline-2".to_string();
    store.append(&other).expect("append other outline");

    let ids = |events: &[forage_lib::persistence::StoredEvent]| {
        events.iter().map(|event| event.id.clone()).collect::<Vec<_>>()
    };

    // Walk the log the way a caller pages it: from the last sequence seen,
    // stopping at the first page shorter than the limit.
    let mut cursor = 0;
    let mut pages = Vec::new();
    loop {
        let page = store
            .events_after_sequence_page("outline-1", cursor, 3)
            .expect("page");
        assert!(page.len() <= 3);
        assert!(page.windows(2).all(|pair| pair[0].local_sequence < pair[1].local_sequence));
        let short = page.len() < 3;
        if let Some(last) = page.last() {
            cursor = last.local_sequence;
        }
        pages.push(ids(&page));
        if short {
            break;
        }
    }
    assert_eq!(
        pages,
        [
            vec!["event-1", "event-2", "event-3"],
            vec!["event-4", "event-5", "event-6"],
            vec!["event-7"],
        ]
    );

    // Paging returns exactly what the unbounded read returns.
    let all = store.events_after_sequence("outline-1", 0).expect("all events");
    assert_eq!(ids(&all), pages.concat());
    assert_eq!(
        ids(&store.events_after_sequence_page("outline-1", 0, 100).expect("one large page")),
        ids(&all)
    );
    // An exact multiple ends with an empty page, and a zero limit asks for nothing.
    assert_eq!(
        store.events_after_sequence_page("outline-1", 4, 3).expect("exact page").len(),
        3
    );
    assert!(store
        .events_after_sequence_page("outline-1", 7, 3)
        .expect("past the end")
        .is_empty());
    assert!(store
        .events_after_sequence_page("outline-1", 0, 0)
        .expect("zero limit")
        .is_empty());
}

fn has_table(path: &std::path::Path, table: &str) -> bool {
    Connection::open(path)
        .expect("open database")
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1)",
            [table],
            |row| row.get(0),
        )
        .expect("look up table")
}

#[test]
fn a_fresh_database_has_no_asset_cache_table() {
    let path = std::env::temp_dir().join(format!("forage-schema-no-cache-{}.sqlite3", Uuid::new_v4()));
    drop(EventStore::open(&path).expect("create event store"));
    assert_eq!(forage_lib::persistence::SCHEMA_VERSION, 5);
    assert_eq!(schema_version(&path), 5);
    assert!(!has_table(&path, "asset_cache"));
    assert!(has_table(&path, "outline_events"));
    remove_database(&path);
}

#[test]
fn a_version_four_database_loses_the_asset_cache_table_and_keeps_its_data() {
    let path = std::env::temp_dir().join(format!("forage-schema-v4-{}.sqlite3", Uuid::new_v4()));
    let connection = Connection::open(&path).expect("open database");
    for sql in [
        include_str!("../migrations/0001_event_store.sql"),
        include_str!("../migrations/0002_agent_executor.sql"),
        include_str!("../migrations/0003_local_credentials.sql"),
        include_str!("../migrations/0004_completed_unplaced.sql"),
    ] {
        connection.execute_batch(sql).expect("migration");
    }
    connection
        .execute_batch(
            "INSERT INTO asset_cache(asset_id, media_type, byte_size, local_path, verified_at)
             VALUES ('a', 'image/png', 1, '/tmp/a', '2026-09-19T10:00:00.000Z');
             INSERT INTO local_credentials(reference, secret, created_at, updated_at)
             VALUES ('local-openai','secret','2026-09-19T10:00:00.000Z','2026-09-19T10:00:00.000Z');",
        )
        .expect("rows");
    connection.pragma_update(None, "user_version", 4).expect("version four");
    drop(connection);
    assert!(has_table(&path, "asset_cache"));

    let store = EventStore::open(&path).expect("upgrade event store");
    assert_eq!(store.load_credential("local-openai").unwrap(), "secret");
    store.append(&event("event-1", 0)).expect("append after upgrade");
    drop(store);
    assert_eq!(schema_version(&path), 5);
    assert!(!has_table(&path, "asset_cache"));
    remove_database(&path);
}

#[test]
fn a_pre_tracking_database_upgrades_with_or_without_the_asset_cache_table() {
    for keep_asset_cache in [true, false] {
        let path = std::env::temp_dir().join(format!("forage-schema-untracked-{}.sqlite3", Uuid::new_v4()));
        let connection = Connection::open(&path).expect("open database");
        connection
            .execute_batch(include_str!("../migrations/0001_event_store.sql"))
            .expect("first migration");
        connection
            .execute_batch(
                &include_str!("../migrations/0002_agent_executor.sql")
                    .replace("'completed', 'completed_unplaced',", "'completed',"),
            )
            .expect("second migration");
        connection
            .execute_batch(include_str!("../migrations/0003_local_credentials.sql"))
            .expect("third migration");
        connection
            .execute_batch(
                "INSERT INTO local_agent_runs
                    (id,outline_id,snapshot_json,status,attempt_count,created_at,updated_at)
                 VALUES ('legacy-run','outline-1','{}','completed',1,
                     '2026-09-19T10:00:00.000Z','2026-09-19T10:00:01.000Z');",
            )
            .expect("legacy run");
        if !keep_asset_cache {
            connection
                .execute_batch("DROP TABLE asset_cache")
                .expect("remove table");
        }
        drop(connection);
        assert_eq!(schema_version(&path), 0);

        let store = EventStore::open(&path).expect("open pre-tracking database");
        assert_eq!(store.agent_run("legacy-run").unwrap().unwrap().status, "completed");
        drop(store);
        assert_eq!(schema_version(&path), 5, "asset_cache kept: {keep_asset_cache}");
        assert!(!has_table(&path, "asset_cache"));
        // The run table went through the 0004 rebuild on the way.
        let runs: String = Connection::open(&path)
            .expect("open database")
            .query_row(
                "SELECT sql FROM sqlite_master WHERE name = 'local_agent_runs'",
                [],
                |row| row.get(0),
            )
            .expect("run table");
        assert!(runs.contains("'completed_unplaced'"));
        remove_database(&path);
    }
}

fn checkpoint(id: &str, local_sequence: i64, server_revision: i64) -> CheckpointRecord {
    let state = format!("{{\"doc\":\"{id}\"}}");
    CheckpointRecord {
        id: id.to_string(),
        outline_id: "outline-1".to_string(),
        document_version: 1,
        schema_epoch: 1,
        local_sequence,
        server_revision,
        integrity_hash: EventStore::checkpoint_hash(&state),
        state_json: state,
        created_at: "2026-09-12T12:00:00.000Z".to_string(),
    }
}

fn selected_checkpoint(store: &EventStore) -> String {
    store
        .latest_compatible_checkpoint("outline-1", 1, 1)
        .expect("select checkpoint")
        .expect("checkpoint exists")
        .id
}

#[test]
fn mark_seeded_keeps_edits_made_after_the_copied_state() {
    let store = EventStore::open_in_memory().expect("open event store");
    let copied = store.append(&event("event-1", 0)).expect("append copied");
    store.append(&event("event-2", 0)).expect("append during copy");

    store
        .mark_seeded("outline-1", &checkpoint("seed", copied, 0))
        .expect("mark seeded");

    let pending = store.pending_events("outline-1", 100).expect("pending");
    assert_eq!(
        pending.iter().map(|event| event.id.as_str()).collect::<Vec<_>>(),
        ["event-2"]
    );
    let seeded = store
        .latest_compatible_checkpoint("outline-1", 1, 1)
        .expect("select checkpoint")
        .expect("checkpoint exists");
    assert_eq!(seeded.local_sequence, copied);
}

#[test]
fn mark_seeded_forgets_the_previous_servers_revisions() {
    let store = EventStore::open_in_memory().expect("open event store");
    store.append(&event("event-1", 0)).expect("append first");
    let copied = store.append(&event("event-2", 0)).expect("append second");
    store
        .acknowledge_batch("outline-1", &[("event-1", 1), ("event-2", 2)])
        .expect("previous server accepts");
    store.record_pulled_revision("outline-1", 2).expect("previous position");

    store
        .mark_seeded("outline-1", &checkpoint("seed", copied, 0))
        .expect("mark seeded");
    let position = store.sync_state("outline-1").expect("sync state");
    assert_eq!((position.last_acked_revision, position.last_pulled_revision), (0, 0));

    // The new server numbers its own events from 1 again.
    store.append(&event("event-3", 0)).expect("append after copy");
    store
        .acknowledge_batch("outline-1", &[("event-3", 1)])
        .expect("new server accepts");
    let mut pulled = event("event-4", 1);
    pulled.server_revision = Some(2);
    pulled.status = "accepted".to_string();
    store.append(&pulled).expect("new server event");
}

#[test]
fn server_mode_replays_from_a_checkpoint_without_unsent_edits() {
    let store = EventStore::open_in_memory().expect("open event store");
    let accepted = store.append(&event("accepted", 0)).expect("append accepted");
    store
        .acknowledge_batch("outline-1", &[("accepted", 1)])
        .expect("accept");
    store
        .save_checkpoint(&checkpoint("aligned", accepted, 1))
        .expect("save aligned");
    for index in 0..(EventStore::CHECKPOINT_RETENTION + 3) {
        let sequence = store
            .append(&event(&format!("offline-{index}"), 1))
            .expect("append offline edit");
        store
            .save_checkpoint(&checkpoint(&format!("local-{index}"), sequence, 1))
            .expect("save local");
    }
    let newest = format!("local-{}", EventStore::CHECKPOINT_RETENTION + 2);
    assert_eq!(selected_checkpoint(&store), newest);

    store.set_storage_mode(StorageMode::Server).expect("server mode");
    assert_eq!(selected_checkpoint(&store), "aligned");
}

#[test]
fn a_checkpoint_containing_a_later_rebased_edit_is_not_replayed() {
    let store = EventStore::open_in_memory().expect("open event store");
    store.save_checkpoint(&checkpoint("aligned", 0, 0)).expect("save aligned");
    let sequence = store.append(&event("original", 0)).expect("append");
    store
        .save_checkpoint(&checkpoint("absorbed", sequence, 0))
        .expect("save absorbed");
    store
        .commit_rebase(
            "outline-1",
            &[],
            &[("original".to_string(), event("replacement", 1))],
            1,
            &[],
        )
        .expect("rebase");
    assert_eq!(selected_checkpoint(&store), "aligned");

    store
        .acknowledge_batch("outline-1", &[("replacement", 2)])
        .expect("accept replacement");
    store
        .save_checkpoint(&checkpoint("after-rebase", sequence + 1, 2))
        .expect("save after rebase");
    store.set_storage_mode(StorageMode::Server).expect("server mode");
    assert_eq!(selected_checkpoint(&store), "after-rebase");
}

#[test]
fn server_mode_does_not_replay_from_before_an_outline_reset() {
    let store = EventStore::open_in_memory().expect("open event store");
    let accepted = store.append(&event("accepted", 0)).expect("append accepted");
    store
        .acknowledge_batch("outline-1", &[("accepted", 1)])
        .expect("accept");
    store
        .save_checkpoint(&checkpoint("aligned", accepted, 1))
        .expect("save aligned");
    let sequence = store.append(&event("offline", 1)).expect("append offline");
    store
        .save_checkpoint(&checkpoint("reset", sequence, 0))
        .expect("save reset");
    store.set_storage_mode(StorageMode::Server).expect("server mode");
    assert_eq!(selected_checkpoint(&store), "reset");
}

#[test]
fn mark_seeded_moves_older_checkpoints_to_the_new_server_history() {
    let store = EventStore::open_in_memory().expect("open event store");
    let copied = store.append(&event("event-1", 0)).expect("append");
    let mut previous = checkpoint("previous", copied, 7);
    previous.created_at = "2026-09-12T13:00:00.000Z".to_string();
    store.save_checkpoint(&previous).expect("save previous");
    store
        .mark_seeded("outline-1", &checkpoint("seed", copied, 0))
        .expect("mark seeded");
    store.set_storage_mode(StorageMode::Server).expect("server mode");
    let selected = store
        .latest_compatible_checkpoint("outline-1", 1, 1)
        .expect("select checkpoint")
        .expect("checkpoint exists");
    assert_eq!(selected.server_revision, 0);
}

#[test]
fn accepting_an_edit_advances_the_checkpoints_that_contain_it() {
    let store = EventStore::open_in_memory().expect("open event store");
    let first = store.append(&event("event-1", 0)).expect("append first");
    let second = store.append(&event("event-2", 0)).expect("append second");
    store.save_checkpoint(&checkpoint("start", 0, 0)).expect("save start");
    store.save_checkpoint(&checkpoint("one", first, 0)).expect("save one");
    store.save_checkpoint(&checkpoint("both", second, 0)).expect("save both");
    store.set_storage_mode(StorageMode::Server).expect("server mode");
    let selected = || {
        let checkpoint = store
            .latest_compatible_checkpoint("outline-1", 1, 1)
            .expect("select checkpoint")
            .expect("checkpoint exists");
        (checkpoint.id, checkpoint.server_revision)
    };
    assert_eq!(selected(), ("start".to_string(), 0));
    store
        .acknowledge_batch("outline-1", &[("event-1", 1)])
        .expect("accept first");
    assert_eq!(selected(), ("one".to_string(), 1));
    store
        .commit_rebase("outline-1", &[], &[], 2, &[("event-2", 2)])
        .expect("accept second");
    assert_eq!(selected(), ("both".to_string(), 2));
}

#[test]
fn remembers_a_copy_until_it_is_settled_or_events_were_accepted_after_it() {
    let store = EventStore::open_in_memory().expect("open event store");
    let copied = store.append(&event("event-1", 0)).expect("append copied");
    let attempt = checkpoint("attempt", copied, 0);
    store.set_seed_attempt(Some(&attempt)).expect("remember");
    store.append(&event("event-2", 0)).expect("append later");
    assert_eq!(store.seed_attempt("outline-1").expect("read"), Some(attempt.clone()));
    assert_eq!(store.seed_attempt("outline-2").expect("read"), None);

    store
        .acknowledge_batch("outline-1", &[("event-2", 1)])
        .expect("another server accepts");
    assert_eq!(store.seed_attempt("outline-1").expect("read"), None);

    store.set_seed_attempt(Some(&checkpoint("newer", copied + 1, 0))).expect("remember newer");
    assert!(store.seed_attempt("outline-1").expect("read").is_some());
    store
        .mark_seeded("outline-1", &checkpoint("newer", copied + 1, 0))
        .expect("settle");
    assert_eq!(store.seed_attempt("outline-1").expect("read"), None);
}
