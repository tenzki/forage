# Optional Server Backend

Forage works in local mode without an account or network connection. Local mode stores immutable events, checkpoints, synchronization metadata, and asset-cache metadata in SQLite under the platform application-data directory. It is single-device; iCloud is not used.

Server mode synchronizes the same event stream with a self-hosted Node.js server. PostgreSQL is authoritative, while each desktop keeps a readable offline cache and durable pending outbox. The initial implementation supports one owner, multiple device credentials, scoped API tokens, one or more outlines in the schema, and polling rather than real-time presence. It does not support registration, sharing, teams, or concurrent collaborative cursors.

## Start a development server

After `pnpm install`, the normal development command starts PostgreSQL, applies the schema idempotently, and then runs the API and Tauri desktop app concurrently through Turborepo:

```bash
pnpm dev
```

On a fresh development database, bootstrap the only owner once before connecting the desktop. This command also starts PostgreSQL and applies migrations. It prints the owner ID plus initial API and device tokens exactly once; store them immediately.

```bash
pnpm server:bootstrap
```

Bootstrapping creates **no outline**. A blank server holds an owner and credentials and nothing else. The first desktop to connect claims the server and seeds it with that device's own outline, so your existing local notes become the server's content rather than being parked behind an empty stub. Until a device has seeded it, every outline, note-capture, and agent request is refused with a `conflict` explaining that the outline has not been seeded.

Focused commands are available when the full stack is unnecessary:

```bash
pnpm dev:desktop # Tauri only, using local SQLite storage
pnpm dev:server  # PostgreSQL, migrations, and API only
pnpm dev:down    # stop compose infrastructure
```

The development API listens at `http://127.0.0.1:3210`. Production invocations of `@forage/server` still require explicit `DATABASE_URL`, `FORAGE_INSTANCE_ID`, and `FORAGE_ASSET_DIR`; development defaults exist only in the root orchestration scripts.

## Run an isolated self-hosted server

Use [`compose.server.yaml`](../compose.server.yaml) for a long-running personal server whose database and port are independent from the development stack. It creates the `forage-server` Compose project, listens for PostgreSQL only on loopback port `55438`, and stores its data in a dedicated named volume. The existing `compose.yaml`, `pnpm dev`, and `pnpm dev:down` commands continue to manage only development infrastructure.

Run the server from a dedicated checkout so dependency installation and source updates do not disturb active development. The repository does not yet produce a standalone server artifact, so the Node process currently runs from that checkout with `tsx`. Install it with the locked dependency graph:

```bash
pnpm install --frozen-lockfile
```

Copy the tracked environment template outside the checkout, generate its two secrets using the commands in its comments, and restrict access to it. The template uses the reserved, non-deliverable `owner@forage.invalid` address because owner email is currently internal metadata rather than authentication or a delivery address.

```bash
mkdir -p "$HOME/.config/forage-server" "$HOME/.local/share/forage-server/assets"
cp .env.server.example "$HOME/.config/forage-server/server.env"
chmod 600 "$HOME/.config/forage-server/server.env"
```

Start the dedicated PostgreSQL instance from the server checkout:

```bash
podman compose \
  --env-file "$HOME/.config/forage-server/server.env" \
  --file compose.server.yaml \
  up -d --wait
```

Load the same environment into the shell, apply migrations, and bootstrap the one owner. Bootstrapping prints the initial API and device tokens exactly once, so store them before closing the terminal.

```bash
set -a
. "$HOME/.config/forage-server/server.env"
set +a

pnpm --filter @forage/server db:migrate
pnpm --filter @forage/server bootstrap
pnpm --filter @forage/server start
```

The API listens at `http://127.0.0.1:3220` with the template defaults. Confirm both process and database health before connecting the desktop:

```bash
curl --fail http://127.0.0.1:3220/health/live
curl --fail http://127.0.0.1:3220/health/ready
```

Use `http://127.0.0.1:3220` and the bootstrap device token in Settings → Connection. For unattended use on macOS, run `./ops/macos/server/install.zsh` or follow the repository's [`launchd` service template guide](../ops/macos/server/README.md). They belong to the optional server deployment and are not part of the desktop application bundle. Leave the API bound to loopback; access from another machine requires an HTTPS reverse proxy because the desktop accepts plain HTTP only for loopback origins.

Stop both the API service and its dedicated PostgreSQL container without stopping the shared Podman machine or deleting server data:

```bash
./ops/macos/server/stop-server.zsh
```

Stop or start only this database with the explicit server Compose file:

```bash
podman compose \
  --env-file "$HOME/.config/forage-server/server.env" \
  --file compose.server.yaml \
  stop
podman compose \
  --env-file "$HOME/.config/forage-server/server.env" \
  --file compose.server.yaml \
  start
```

Before upgrading the checkout, back up PostgreSQL and `FORAGE_ASSET_DIR`, stop the API process, install the new locked dependencies, apply migrations, and restart it. Preserve `FORAGE_INSTANCE_ID` and every encryption key version still needed to decrypt enrolled provider credentials.

Use Settings → Connection to supply the server origin and device token. There is no outline ID to enter: the desktop supplies its own, or joins the one the server already holds. HTTPS is required except for an HTTP loopback origin. The native client records the server instance identity, stores the token in the SQLite credential store (ADR-0014), rejects redirects, and will not send it to another origin.

The wizard's **Copy** step performs the seed. It replays this device's local events to a document state, uploads every referenced image, sends the result as the server's revision-0 checkpoint, and publishes portable agent configuration: agents, skills, custom tools, and enabled tools. Model and credential choices are not portable configuration; each environment keeps its own compute profile. Provisioning steps and the last confirmed configuration mirror are persisted locally, so an interrupted setup resumes instead of relying on an agent run to repair it.

Server compute is an explicit trust choice. The wizard can enroll an API key, connect ChatGPT directly on the server, or skip compute and keep outline synchronization active. Pressing **Run** never publishes configuration and never copies or migrates a credential. Older embedded configuration is upcast by forward migration: portable definitions become version 2 and a complete prior model/credential binding becomes the server compute profile without returning secret material.

A device connecting to a server that **already** holds an outline cannot seed it. The native client asks `GET /api/v1/outlines` (`sync`) which outline its token opens and connects to that one. The wizard says so and offers to adopt the server outline, which downloads it with its images before the device switches, replaces the device's agents, skills and tool settings, and leaves that device's local outline behind, reachable again only by disconnecting. Local outlines are never merged.

## Token management

Create an API token and capture the displayed secret; only its SHA-256 hash is stored:

```bash
pnpm server:tokens -- create \
    --kind api --name apple-shortcuts --scope notes:create
```

Optional flags are `--outline OUTLINE_ID` and `--expires 2027-01-01T00:00:00Z`. `--kind device` creates a token for another desktop, with the same scopes as the bootstrap device token; add `--scope sync` for outline synchronization alone. List non-secret metadata or revoke a token with:

```bash
pnpm server:tokens -- list
pnpm server:tokens -- revoke TOKEN_ID
```

## Add a note from another application

`POST /api/v1/notes` accepts plain text only. `Idempotency-Key` is optional and scoped to the token. When supplied, repeating the same key and input returns the original note, while reusing it with different input returns `409`. Without the header, each request creates a new note.

```bash
curl --request POST https://notes.example.com/api/v1/notes \
  --header "Authorization: Bearer $FORAGE_NOTES_TOKEN" \
  --header "Idempotency-Key: capture-20260830-001" \
  --header "Content-Type: application/json" \
  --data '{"text":"Captured from another app","source":{"application":"Apple Shortcuts"}}'
```

With no `parentId`, the server resolves the current canonical Inbox role for every request. A supplied parent must be an existing non-deleted stable note ID. HTML, ProseMirror JSON, nested children, and asset data are rejected. A successful response is `201 Created` and contains `noteId`, `eventId`, authoritative `revision`, resolved `parentId`, origin, and timestamp. Optional source provenance remains in the immutable event.

The response remains synchronous and backward compatible when agent automation is enabled, and the capture never waits for a model. The capture is one database transaction that makes no outbound call:

- A capture that matches a policy with fixed skills admits its background runs in that transaction, so the note and its runs are committed together or not at all.
- A capture that matches a policy which delegates skill selection to a dispatcher model inserts one row in `capture_classifications` in that transaction and returns. No run exists yet.

The agent worker claims classification jobs with the same lease pattern as runs (`FOR UPDATE SKIP LOCKED`, a lease of `FORAGE_AGENT_LEASE_SECONDS`, expired leases reclaimed). It resolves the dispatcher agent's credential, calls the model with a 15-second deadline outside any outline lock, and then, in one transaction, admits the selected runs and marks the job `completed`. Runs are admitted on the existing `(outline_id, trigger_identity)` key, and the identity uses the policy revision the capture matched, so a job that is retried after admitting some of its runs still ends with exactly one run per selected skill. A job survives a restart because it is only ever a database row.

A job gets `FORAGE_AGENT_MAX_ATTEMPTS` attempts with the run backoff. A provider failure never removes, rolls back or fails the capture: each failure is logged (`Inbox capture classification failed; the capture was kept`), and after the last attempt the job ends as `failed` with `error_code` and `error_detail` recorded and no runs admitted. If automation was disabled or the policy stopped delegating before the job ran, the job completes without admitting anything.

For the system share-sheet workflow, see [Capture to Inbox with Apple Shortcuts](apple-shortcuts-capture.md). It uses this endpoint and requires server mode; Forage does not bundle a native macOS share extension.

## Operations and limitations

- `/health/live` reports process liveness; `/health/ready` verifies PostgreSQL connectivity; `/api/v1/status` advertises protocol compatibility.
- Normal server writes lock the outline row, assign contiguous revisions, update projections atomically, and cannot update or delete accepted events. Every outline writer takes the outline row before the projection row.
- A push is judged inside its write transaction, after the outline lock. Events the server already accepted are recognised first, so a device that resends an accepted batch gets its original acknowledgements (`200`, `status: "accepted"`) even after other writers advanced the outline, and nothing is written. Otherwise a batch built on an older revision gets `409` with `status: "rebase_required"`, `currentRevision` and `pullAfterRevision`. Two devices pushing at the same base revision therefore always produce one acceptance and one rebase response.
- Reading the checkpoint stores it. The server keeps the seed checkpoint (revision 0) and the newest one per outline and deletes the rest.

## Migrations

`pnpm --filter @forage/server db:migrate` records each applied file in `schema_migrations(name, checksum, applied_at)`. It holds a PostgreSQL advisory lock for the whole run, applies only unrecorded files, in order, each in its own transaction, and prints what it applied. Starting twice, or starting two processes together, runs each migration once.

A recorded migration whose file has changed stops the run with an error naming the file; restore the file and add a new migration instead. A recorded migration whose file is missing also stops the run.

The first run against a database created before the ledger existed is a one-time adoption: the migrator inspects the schema read-only, finds the leading run of migrations whose objects are present, records them without executing them, and then applies the rest. If the schema does not correspond to a prefix of the migration list, it stops with an error and changes nothing.

Migration `0010_drop_unused_schema.sql` drops the unused `provisioning_steps` table and the unused `agent_runs.acknowledged_outline_revision` and `agent_runs.resolved_compute` columns. A build older than this change does not read them.

## Errors

Every error response is `{ "error": { "code", "message", "retryable", "recoveryAction"? } }`. Each code is defined once, with its HTTP status, retryability and default recovery action, in `apps/server/src/errors.ts`, and one Fastify error handler produces every response. The codes are the `ServerErrorCode` union exported by `@forage/protocol`; clients should branch on `code` and never on `message`.

Codes added with that union: `lease_lost`, `run_cancelled` and `rebase_required` (409); `configuration_not_published` (409) when no agent configuration has been published; `outline_already_seeded` (409) when a claim or seed is refused because the server already holds a seeded outline; and `deadlock_detected` and `serialization_failure` (503, retryable) and `unique_violation` (409) for PostgreSQL conditions `40P01`, `40001` and `23505`, which previously surfaced as a generic `500 dependency_unavailable`. A request that names a provider credential which does not exist is answered `409 conflict`; `401 authentication_required` is reserved for the caller's own token.

Every route declares the access it requires (public, a scoped token, a bound outline, a seeded outline) in its route configuration, and one `preHandler` enforces it. A route registered without a declaration is refused with `403`, and a test fails the build.

## Server agent executor

Connection Settings can enroll Anthropic, OpenRouter, OpenCode Go, and OpenAI API keys, or connect ChatGPT with device-code OAuth. Readiness advertises the exact supported provider/model catalog. Account inventory and revision-checked compute edits remain server-owned, with no automatic transfer of desktop secrets. Apply migration `0007_model_providers.sql` before enabling the new providers. See [provider connections](provider-connections.md) for validation endpoints, cancellation, and older-server limitations.

Server mode executes both manual slash commands and eligible Inbox automation on the authoritative server. It never falls back to the desktop executor during an outage. PostgreSQL is the durable queue; no Redis service is required. Runs use bounded leases, `FOR UPDATE SKIP LOCKED` claims, append-only activity, limited retry attempts, durable cancellation, and exactly one result identity. A run whose effective tools include an MCP tool gets exactly one attempt whatever `FORAGE_AGENT_MAX_ATTEMPTS` says, because MCP calls can have external side effects and are not replay-safe. A worker that loses its lease while committing leaves the run to its new owner instead of recording a retryable failure. Manual admission receives only an invocation ID, source ID, skill ID, prompt, and acknowledged outline revision; the server resolves everything else lazily and snapshots it immutably.

Validated structured output is stored before placement. Successful placement adds the complete generated subtree in one `agent.result_committed` event at the latest outline revision. If its stable target is missing or trashed, the run becomes `completed_unplaced` and the output remains available for one later placement under a searched live destination. Closing the popup, closing Forage, or disconnecting does not cancel server work; remembered run cursors resume on reconnect.

The desktop Settings view publishes a distinct skill for YouTube, X, and general webpage captures and lets the owner order those policies explicitly. An optional dispatcher policy must name a published dispatcher agent and a bounded set of allowed skill IDs. Its model call receives untrusted capture data, has no tools, and can only return a validated subset of that allowlist.

Every server process runs the executor; there is no API-only mode. Apply migrations before starting a process. Configure the executor with environment variables:

```text
FORAGE_AGENT_ENCRYPTION_KEY=1:<base64-encoded-32-byte-key>
FORAGE_AGENT_WORKER_CONCURRENCY=2
FORAGE_AGENT_POLL_MS=1000
FORAGE_AGENT_LEASE_SECONDS=60
FORAGE_AGENT_MAX_ATTEMPTS=3
FORAGE_AGENT_MAX_BACKOFF_SECONDS=300
FORAGE_AGENT_CONVERSATION_MAX_BYTES=2097152
FORAGE_AGENT_CONVERSATION_MAX_AGE_DAYS=90
```

Runs execute on the shared Pi agent loop (`packages/pi-runtime`, ADR-0022), which needs Node.js 22.19 or newer; `src/main.ts` exits with a clear message on an older Node before loading anything else. The previous `legacy` agent loop has been removed and `FORAGE_AGENT_ENGINE` is no longer a setting: startup fails with a clear message when it is set to `legacy` (or to anything other than `pi`), so unset it.

A manual run starts a call: the run's ID is the call ID and the run is turn 1. A reply sends the same invocation intent with `conversation: { callId, turn }`, the reply text as `prompt`, and a new `invocationId`; the server resolves fresh context plus the invocation's current subtree. A reply either answers inline (stored as the run's `answer`, never placed) or revises the outline with an `agent.result_committed` version 2 event whose `replaces` removes the previous version's generated roots that are still under the invocation, in the same event and undo unit. Each settled turn stores the Pi session entries it appended in `agent_call_turns`, in the transaction that records the run's outcome, with credential values and credential-shaped text redacted; a retried or lease-recovered attempt resumes from the last stored turn through a temporary session file that is deleted afterwards. Admission refuses a reply with `call_busy` while any run of the call is unfinished, `conflict` when that turn already exists, `conversation_too_large` once the call's stored transcript exceeds `FORAGE_AGENT_CONVERSATION_MAX_BYTES`, and `conversation_unavailable` when the call has no stored transcript. Inbox automation runs are not calls. Run views report `callId`, `turn` and `answer`, and a manual run's `sourceNodeId` and `prompt`, so every bound desktop shows a call's turns in one thread in its activity panel, including replies sent from another device, and can reply to it. The desktop offers no reply box for Inbox automation runs.

`POST /api/v1/outlines/:outlineId/agent-runs/clear-history` (`agents:execute`), which the desktop's activity panel calls from **Clear** in server mode, deletes finished runs with their activity, outputs, results and transcripts; a call is kept while any of its runs is unfinished or holds a retained unplaced result. Every process also deletes the transcripts of finished calls whose latest turn is older than `FORAGE_AGENT_CONVERSATION_MAX_AGE_DAYS`, hourly; replies to those calls are then refused with `conversation_unavailable`.

`FORAGE_AGENT_ENCRYPTION_KEY` is required — a process refuses to start without it, because it always claims and executes queued runs. It is an authenticated-encryption master key and must be supplied outside PostgreSQL. Back it up separately from the database: losing every configured key version makes enrolled credentials unrecoverable. To rotate, put the new key first in `FORAGE_AGENT_ENCRYPTION_KEY` and retain comma-separated old versions in `FORAGE_AGENT_PREVIOUS_ENCRYPTION_KEYS` until credentials have been re-enrolled or rewritten. Never reuse the key as an API token or commit it to source control.

ChatGPT device authorization needs no configuration: `FORAGE_OAUTH_CLIENT_ID` defaults to the same public Codex client the desktop uses for local sign-in. The flow is OpenAI's own, not RFC 8628 — starting it returns a `device_auth_id`/`user_code` pair, polling that pair returns a one-time authorization code, and only a separate form-encoded PKCE exchange returns tokens. Each endpoint has an OpenAI default and can be overridden with `FORAGE_OAUTH_DEVICE_URL`, `FORAGE_OAUTH_DEVICE_TOKEN_URL`, `FORAGE_OAUTH_TOKEN_URL`, `FORAGE_OAUTH_VERIFICATION_URL`, and `FORAGE_OAUTH_REDIRECT_URI`. Because the provider states no deadline, `FORAGE_OAUTH_TIMEOUT_SECONDS` bounds how long an authorization stays pending. Separately, every request the server sends to an OAuth endpoint or a provider validation endpoint carries a 15-second deadline, so a token endpoint that never answers fails the refresh and releases the credential row lock it was holding. The browser flow is explicit because desktop OAuth files and refresh tokens are never uploaded automatically. The server encrypts access and rotating refresh tokens, refreshes under a row lock, and marks revoked credentials `authentication_required`. An OpenAI API key can be enrolled instead. Enrollment responses, run snapshots, events, and logs expose only credential references and sanitized metadata.

Server image generation currently uses the enrolled OpenAI API key with `gpt-image-2`. Generated raster bytes are signature-checked, size-bounded, written to the configured content-addressed asset store, and exposed to the model only as an opaque SHA-256 asset reference. ChatGPT OAuth is not reused for the billed Images API; a skill that requires server image generation must use an OpenAI API-key credential.

YouTube transcription uses the replaceable Supadata adapter when both variables are configured:

```text
FORAGE_SUPADATA_API_URL=https://api.supadata.ai/v1
FORAGE_SUPADATA_API_KEY=<deployment-secret>
```

The adapter supports immediate and asynchronous transcripts, cancellation, deadlines, language metadata, and a 100,000-character limit. Forage does not scrape captions or download audio. Public webpage and X readers resolve and reject private, loopback, link-local, and special-use destinations; redirects are revalidated. All fetched material is labelled untrusted before it enters the model.

Settings → Connection shows connection, canonical outline sync, portable configuration, compute, worker, and search-index readiness independently. Synchronization can remain ready while compute needs attention. Configuration reconnect uses a confirmed local mirror and compare-and-swap: local-only changes publish, server-only changes apply locally, and divergent changes require an explicit **Use local** or **Use server** choice. Policies are disabled unless explicitly enabled. Manual server runs require `agents:execute`; run/configuration reads require `agents:read`; publishing and credential management require `agents:manage`. The initial device credential receives these scopes. A `notes:create` capture token cannot inspect runs, configuration, or credentials.

To recover from failure, first disable Inbox policies to stop new automatic admission, then stop workers gracefully. Queued work and sanitized history remain in PostgreSQL. Expired leases become claimable after restart; exhausted runs remain failed and can be retried deliberately from current configuration. A retry belongs to the owner of the run it retries, and while a retry of a run is unfinished, asking again returns that retry rather than admitting another. Disconnecting a credential makes future resolution fail safely. Never delete run/result rows to retry work, because their identities protect against duplicate outline output.

Activity records are bounded operational history, not model transcripts: raw reasoning, fetched bodies, and provider errors are not retained there. Call transcripts in `agent_call_turns` do hold the model conversation, including fetched material, and are bounded by the per-call size and age limits above. Operators should define a retention policy appropriate to their deployment while preserving `agent_run_results` and the small provenance attached to outline events.
- PNG, JPEG, and WebP assets are limited to 5 MiB and verified independently by signature, size, and SHA-256 hash. There is intentionally no asset garbage collector yet, so referenced content is retained conservatively.
- Conflict recovery preserves the local events involved and reports a conflict instead of silently choosing one document. The initial UI exposes synchronization state but does not yet provide a side-by-side merge editor.
- Production durability is not claimed. Backup and restore requirements are tracked in [backing-up-pq.md](backing-up-pq.md).
