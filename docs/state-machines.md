# State machines: agent runs and synchronization

Audit date: 2026-12-23, at commit `0515b8c`. Scope: server agent runs and leases, capture classification jobs, local agent runs, outline synchronization and the SQLite outbox. Provisioning and MCP OAuth are not covered.

Evidence levels:

- **Reproduced**: a test drove the real TypeScript code into the state. Storage was an in-memory stand-in that follows `persistence/events.rs` or the server's own `InMemoryAgentStore`. Nothing was run against PostgreSQL, the native SQLite store, or the desktop app.
- **Read**: established from the code only.

## Findings

All findings, S1 to S5 and R1 to R4, were fixed after the audit. Their sections below describe the original behavior; regression tests are in `apps/desktop/src/sync/outboxRebase.test.ts`. R1 and R2 are covered in `serverRunner.test.ts`, `repositoryContract.test.ts` and `postgres.test.ts`, R3 in `serverRunManager.test.ts` and R4 in `repositoryContract.test.ts`.

| # | Impact | Finding | Evidence |
|---|---|---|---|
| S1 | Critical | An edit typed while a sync pulls a remote change disappears and breaks the local outline | Reproduced |
| S2 | Critical | More than 100 pending events plus one remote change breaks the local outline | Reproduced |
| S3 | High | A lost response to a rebased push applies the local edits twice | Reproduced |
| R1 | Medium | One database error while polling stops the agent worker permanently | Reproduced |
| R2 | Medium | An expired attempt can settle the attempt that replaced it | Reproduced |
| R3 | Medium | The desktop polls a deleted server run forever | Reproduced |
| R4 | Low | An exhausted run leaves its last attempt `running` | Read |
| S5 | High | A pending shortcut, Trash purge or image plus a remote change stops synchronization | Reproduced |
| S4 | Low | A second concurrent remote change during a rebase is shown as a conflict | Read |

### S1. Edit typed during a pull

1. `OutlineSession.synchronizeNow` starts and waits on the network. The editor stays editable: `applyRemoteProjection` locks it only while it replaces the document.
2. The user types. The event is hashed against the document without the remote change, and queued behind the sync in `appendQueue`.
3. The sync stores the remote event and replaces the editor document. The typed text disappears.
4. The queued event is stored after the remote event. Its `beforeHash` matches no reachable document.

Every later sync reports `server-unavailable` with `Document integrity mismatch`, and `OutlineSession.open()` throws after a restart. The event stays in the outbox, so its content is recoverable, but nothing does so. No save error is shown. The trigger is ordinary: typing while another device's edit or a server agent result arrives.

Fix: `OutlineSession.carryQueuedEdits` rebases edits still in the queue onto the projection in the same synchronous step that updates the editor. An edit whose text was removed remotely is discarded and reported. Stored remote events are now projected even when a later request fails, which caused the same corruption.

Outlines that were already broken are not repaired.

### S2. More than 100 pending events

`pushPending` rebases only the page of 100 events it was given (`syncEngine.ts`, `sync` and `pushPending`). `commitRebase` then stores the remote events and replacements after event 101, which still expects the document produced by the original event 100. Replay fails as in S1. With exactly 100 pending events the same scenario succeeds.

Fix: `rebaseOutbox` rebases the entire outbox and stores the outcome in one transaction. Only uploads are paged.

### S3. Lost response to a rebased push

Replacement events get new random ids and are pushed before they are stored. If the server commits them and the response is lost, or the app exits before `commitRebase`, the originals are still pending. The next sync pulls the replacements as remote events and rebases the originals on top of them. One inserted `x` became `xx` on the server and the device, with a final state of `up-to-date`.

The server recognises retries by event id, which protects ordinary pushes but not rebased ones.

Fix: replacements are stored as pending events before they are pushed, so a retry sends the same ids. Local events that come back in a pull are treated as acknowledged.

### S5. Shortcut, Trash and asset changes always conflicted

Found while fixing S1 to S4. Any pending event without document steps, other than a new note, ended a rebase with `conflict`. Retrying repeated it, so one unsynced shortcut plus any remote change stopped synchronization permanently.

Fix: events that address their target by id are carried over unchanged. A shortcut that both devices added is listed once.

### R1. Worker loop stops on a database error

`ServerAgentWorker.loop` awaits `tick()` without handling errors. A failed claim query rejects `loopPromise`, which nothing awaits. `start()` then does nothing because `loopPromise` is still set. `serve.ts` installs no `unhandledRejection` handler, so by Node's default the whole server process exits and depends on its supervisor to restart.

The connection pool had the same effect: a dropped connection emits `error`, which ends the process when nothing listens.

Fix: the loop reports a failed poll and retries after 1 second, doubling up to 30 seconds. `createServerPool` listens for connection errors.

### R2. Lease ownership does not identify the attempt

`renewLease`, `requireLease` and `requireCommitOwnership` compare only the worker id, which is constant for a process. After a pause longer than the lease, such as laptop sleep, the same process can claim attempt 2 while attempt 1 still runs. In the reproduction, attempt 1 then renewed attempt 2's lease and marked the run `failed` while attempt 2 was running.

`postgresDurableStorage.ts` already fences on attempt number and a nonce. The run store does not.

Fix: `ServerAgentWorker` claims every attempt under its own lease owner, and the runner and classifier settle with the owner from the claim. The existing ownership checks therefore identify the attempt.

### R3. Endless polling of a deleted run

`ServerRunManager.poll` treats every error as being offline. If another device clears finished history, a device that remembers the run as `running` polls it every 2 seconds, shows it as running, and resumes after each restart. `completion` never settles.

The server reports a missing run as `authorization_denied`, the same code as a missing permission.

Fix: after that code, the manager lists the outline's runs. If the list is allowed, the run is gone: the manager ends its call, forgets it and rejects `completion`. Otherwise it keeps polling.

### R4. Orphaned attempt rows

In `claimNext`, the statement that fails exhausted runs does not update `agent_run_attempts`, unlike the cancellation sweep directly above it. The result is a `failed` run with a `running` attempt.

Fix: the same statement now closes the attempt as `lease_lost`. Attempts orphaned before the fix keep their status.

### S4. Transient race reported as a conflict

If the server advances again between the rebase pull and the second push, the engine reports `conflict`. Nothing is stored, so the next scheduled sync tries again.

Fix: the engine rebases again, up to five times.

## Server agent run

States: `queued`, `running`, `retry_wait`, `completed`, `completed_unplaced`, `failed`, `cancelled`, `interrupted`. No server code writes `interrupted`.

| From | Trigger | To |
|---|---|---|
| none | admit, once per outline and trigger identity | `queued` |
| `queued`, `retry_wait` | claim when available | `running`, attempt + 1 |
| `queued`, `retry_wait` | cancel | `cancelled` |
| `running` | cancel | `running` with `cancel_requested_at` |
| `running` | result committed, or answer | `completed` |
| `running` | target not live | `completed_unplaced` |
| `running` | retryable failure, attempts left | `retry_wait` |
| `running` | other failure | `failed` |
| `running`, cancel requested | worker settles, or lease expires | `cancelled` |
| `running`, lease expired | claim, attempts left | `running`, attempt + 1 |
| `running`, lease expired | no attempts left | `failed` |
| `completed_unplaced` | owner chooses a destination | `completed` |
| `failed`, `cancelled`, `interrupted` | retry | unchanged; a new run is `queued` |

Invariants:

- Only `running` has a lease owner and expiry.
- At most one attempt is `running`, and only while its run is. **Broken by R4.**
- Only the current attempt may renew or settle a run. Broken by R2 before the fix.
- A run places at most one result. Held by the `agent_run_results` primary key and row lock.
- A call has at most one active turn. Held by the lock on the call's first run.

## Capture classification job

| From | Trigger | To |
|---|---|---|
| none | capture, once per note | `queued` |
| `queued` | claim when available | `running` |
| `running` | runs admitted, in the same transaction | `completed` |
| `running` | retryable failure, attempts left | `queued` |
| `running` | other failure, or expired with no attempts left | `failed` |
| `running`, lease expired | claim, attempts left | `running`, attempt + 1 |

Ownership is checked by lease owner, which is unique for each claim (R2).

## Local agent run

States are the closed enum `AgentRunStatus` in `persistence/agent_runs.rs`.

| From | Trigger | To |
|---|---|---|
| none | admit or retry | `queued` |
| `queued`, `retry_wait` | begin attempt | `running` |
| any active state | settle | `completed`, `completed_unplaced`, `failed`, `cancelled` or `interrupted` |
| any active state | cancel | `cancelled` |
| any active state | app restart, `pi-durable` runtime | `queued` with `desktop_restarted` |
| any active state | app restart, other runtime | `interrupted` |
| `completed_unplaced` | placing event stored, in the same transaction | `completed` |

Settlement accepts only terminal states, and only `completed` and `completed_unplaced` may carry a result. No invalid transition was found.

## Synchronization

Engine states: `local-only`, `offline`, `connecting`, `syncing`, `up-to-date`, `conflict`, `authentication-required`, `upgrade-required`, `server-unavailable`. Every sync builds a new engine, so all of them are left by the next attempt.

| From | Trigger | To |
|---|---|---|
| any | local mode | `local-only` |
| any | contiguous streamed batch, empty outbox | `syncing`, then `up-to-date` |
| any | full sync starts | `connecting` |
| `connecting` | compatible server | `syncing` |
| `connecting` | incompatible server | `upgrade-required` |
| `syncing` | outbox pushed, or remote events pulled | `up-to-date` |
| `syncing` | edits overlap | `conflict` |
| any | error | `authentication-required`, `upgrade-required` or `server-unavailable` |

`server-unavailable` also covers a local event log that cannot be replayed.

Outbox event states:

| From | Trigger | To |
|---|---|---|
| none | local edit | pending |
| none | pulled event | accepted |
| pending | server acknowledges, or outline seeded | accepted |
| pending | rebase committed | superseded by a pending replacement |

Invariants:

- Replaying retained events in local sequence order always succeeds. Broken by S1 and S2 before the fix.
- Each local edit takes effect once. Broken by S3 before the fix.
- Appends and syncs run one at a time. Held by `appendQueue`. Edits waiting in it are rebased when a projection replaces their document.
- A streamed batch applies only when it follows the local revision and the outbox is empty. Held.

## Server provisioning

"Reproduced" means the real session, sync engine, adoption code and in-memory server repository ran against a SQLite outbox that repeats the native store's rules. The fixed native rules also have tests in `event_store_tests.rs`. The HTTP layer and desktop app were not run.

| # | Impact | Finding | Status |
|---|---|---|---|
| P1 | High | An edit made while the outline was copied to the server was lost | Fixed |
| P2 | High | Reconnecting to the same server stopped synchronization permanently, even without edits | Fixed, with the limits below |
| P3 | High | A second device could not connect | Fixed |
| P4 | Medium | After moving to a new server, agent runs were refused until it passed the old revision | Fixed |
| P5 | Medium | If the response to the copy was lost and the outline then changed, the device could not synchronize | Fixed |
| P6 | Low | "Server connection verified" did not check the device token | Fixed |
| P7 | High | After moving to a new server, its revisions collided with those stored from the old one | Fixed |
| P8 | Medium | The checkpoint saved by the copy failed native verification and was ignored | Fixed |

Invariants:

- `mark_seeded` settles exactly the events that the copied state contains. Later edits stay in the outbox. Broken by P1 before the fix.
- Stored revisions belong to one server history. `mark_seeded` clears event revisions, and resets checkpoints and the stored position. Broken by P4 and P7 before the fix.
- A checkpoint's revision covers every accepted event it contains. Accepting an event advances the checkpoints that contain it. Broken by P2 before the fix.
- Server mode replays from the newest checkpoint without unsent edits. Local mode keeps that checkpoint however old it gets. Broken by P2 before the fix.
- A checkpoint that contains an edit rebased later is never replayed while another exists.
- A stored checkpoint's hash covers its stored text, not the server's canonical form. Broken by P8 before the fix.

Limits of the P2 fix:

- A device that went offline with an earlier build may have no checkpoint without unsent edits. If the server also changed, synchronization stops with a conflict, and the edits stay on the device.
- A device that disconnected and reopened with an earlier build, without unsent edits, may still hold a checkpoint with an old revision, and then still fails to synchronize.

### Copying and joining

| From | Trigger | To |
|---|---|---|
| local | claim accepted | enrolled with this device's outline |
| local | claim refused, and the token's outline is seeded | enrolled with the server's outline |
| local | claim refused otherwise | local |
| enrolled, own outline | copy starts | copy stored as the seed attempt, then sent |
| seed attempt stored | no answer | unchanged; the next copy sends the same content |
| seed attempt stored | server refuses it | forgotten; current content is sent unless the server holds other content |
| seed attempt stored | server accepts it | settled up to the attempt; later edits stay in the outbox |
| enrolled, server's outline | outline and images stored on this device | server mode after restart |

- A seed attempt is used only while every later event is still in the outbox.
- A device switches to server mode only after it holds the server's outline. Opening server mode without one fails and stores nothing.
