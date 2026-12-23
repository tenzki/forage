# Forage Architecture

This document describes the current implemented architecture. ADRs retain the history and rationale behind individual decisions; this page is the canonical map of the system as it exists now.

## System map

```mermaid
flowchart LR
    UI[React and TipTap UI] --> APP[Desktop application services]
    APP --> DOC[ProseMirror document]
    APP --> DOMAIN[Shared document, domain, protocol, and agent contracts]
    APP --> IPC[Bounded Tauri commands]
    IPC --> SQLITE[(Local SQLite event store)]
    IPC --> ASSETS[(Local content-addressed assets)]
    IPC --> VAULT[Local credential storage in SQLite]
    IPC --> TRANSPORT[Origin-pinned server transport]
    IPC --> STREAM[Origin-pinned outline stream client]
    APP --> SIDECAR[Local Node.js Pi Durable sidecar]
    APP --> EXTMGMT[Credential-free extension management]
    EXTMGMT --> FORAGECFG[(~/.forage configuration and packages)]
    FORAGECFG --> SIDECAR
    SIDECAR --> EXTHOST[Forage-native extension host]
    SIDECAR --> MODELS[User-selected model provider]
    TRANSPORT --> SERVER[Optional Fastify server]
    STREAM --> SERVER
    SERVER --> POSTGRES[(Authoritative PostgreSQL event store)]
    SERVER --> SERVER_ASSETS[(Server content-addressed assets)]
    SERVER --> WORKER[Durable server agent executor]
    CAPTURE[Notes API clients] --> SERVER
```

## Authority and ownership

Forage has one ProseMirror document for the entire outline. While the desktop is running, that document is the authoritative editing model; stable identities live inside its nodes. One document does not require one mounted view: multiple outline panes must present the complete canonical document through independent view adapters, with pane-local selection, zoom, search, navigation, overlays, and scroll. Persisted collapse remains shared. Per-node editors, detached branch documents written back over the outline, and competing persistence or undo authorities remain prohibited. The durable event stream reconstructs the document and its associated trash and shortcut projections without introducing relational rows as a second authoritative outline model.

`App` owns the production `DocumentCoordinator`, one `OutlineSession`, one capture subscriber, and the shared durable undo index. `WorkspaceController` owns ordered, session-local panes and renders one `OutlinerEditor` adapter per outline pane. The coordinator owns a detached TipTap editor with the canonical schema, document admission, and normalization plugins. Each view shares that exact schema while keeping its own editor-bound UI plugins, selection, and DOM. Document append hooks run only at the canonical boundary, and committed steps project into views without recapture or repeated normalization. Shared agent activity and streaming decorations also project; pane navigation and overlays do not.

The coordinator maps inactive selections without focusing or scrolling their views, rebases revision-tagged stale transactions with all metadata preserved, and retains conflicting input for recovery. It retains the last 256 commit mappings; older input requires explicit recovery. Composing views defer projections until their buffered input can be reconciled, including on view teardown. Switching panes ends the shared typing group. Undo/redo and remote updates dispatch through the canonical editor. On macOS the menu bar claims Command+Z before the webview, so the Edit menu's Undo and Redo are application items forwarded as `forage-history-command`; form fields and web pages keep their native history. Accepted skill execution resolves the canonical editor before asynchronous admission and places results by stable node ID, so destroying the originating view cannot destroy the document or cancel the run. Loading another outline replaces the coordinator. The isolated feasibility fixtures remain under `apps/desktop/src/editor/prototypes/`.

The [workspace guide](workspace.md) documents shipped pane controls and provisional bindings. Workspace state lives in `apps/desktop/src/workspace/`, outside document events and portable settings. Each pane has a stable ID, width, typed location, and independent visits with scroll offsets. Open-right inserts directly after its source without replacing later panes; split copies location/scroll into fresh navigation history. At least one outline pane remains. Global navigation targets the active outline or most recently active surviving outline when a web pane is active. Source-addressed links, node menus, date/tag/search events, and owner-bound overlays prevent duplicated actions. Cross-pane dragging is rejected. Deleted locations retain their stable target and show recovery controls; restore resolves the same pane. Settings, Tasks, and Trash hide the strip while retaining outline adapters and workspace state; a newly loaded document gets a fresh Home workspace.

Bullet indexes are cached by immutable document identity and view decorations by the current document/UI pair. The workspace checks column intersections on insertion, reveal, scrolling, and resize; only wholly offscreen outline columns skip layout/painting with `content-visibility: hidden`. Visible columns render explicitly, avoiding WebKit's automatic culling of a source pane after opening another pane. Full-document adapters continue receiving every canonical update. The detached authority keeps shared UI state without rendering pane controls.

The horizontal shell has independent vertical scrollers, a 360px default minimum (one pane fits a narrower viewport), adjacent pointer/keyboard resizing, explicit focus reveal, 48px headers with overflow actions, and independent 56px sidebar rails. `workspace/paneCommands.json` supplies menu/help/tooltip and TypeScript/Rust bindings. The App dispatcher respects form/menu/modal/IME input ownership, protects the final outline on Close, and consumes handled keys before editor shortcuts. The macOS event monitor forwards one source-addressed command from the native responder tree; Page input checks run in native WebKit without granting remote pages an application bridge. Native/main focus changes use trusted bounded commands. Web panes remain mounted across focus and application-view changes. Each owns Reader requests, mode, history, errors, snapshots and an opaque native `PageLease`; live navigation updates its workspace location so Split copies the current page and original source. Clip/Summarize resolve the canonical document and original stable source, with explicit unavailable-destination feedback after deletion.

`page/peek.rs` maintains the main window's native resource registry with unique labels, addressed events, navigation generations and monotonic presentation sequences. Unknown/closed IDs fail without touching another resource. macOS places each full-width WKWebView inside a clipping NSView showing only the pane/strip intersection, preserving responsive layout in partially visible panes. A shared invalidation scheduler coalesces scroll, resize, native scale notifications, layout transitions and overlay changes. Offscreen panes and secondary views hide native surfaces while retaining browsing identity. Menus cover only the panes they overlap, while modal dialogs cover the whole window. For a covered pane, `pagePresentation.ts` lets a decoded snapshot paint before hiding WebKit and keeps that image through native restoration. If capture fails, the menu takes priority. Closing releases the view, listener and snapshot URLs. Remote pages remain outside the trusted main-webview command guard and local-only plugin capabilities, with HTTP(S) navigation validation and external mail/browser escape. Unsupported native clipping and viewer failures offer scoped Reader/browser recovery.

Responsibilities are divided by capability:

| Boundary | Owns |
| --- | --- |
| React/TypeScript desktop | Editor behavior, application orchestration, event capture, deterministic projection, synchronization policy, agent context and tool policy, and UI state |
| Shared TypeScript packages | ProseMirror schema and operations, event envelopes and reduction, protocol validation, rebase behavior, agent configuration, run inputs, activity, and structured-result contracts |
| Tauri/Rust boundary | SQLite durability, checkpoints and outbox state, local content-addressed asset bytes, local credential storage, and origin-pinned authenticated server transport |
| Local Node.js sidecar | Pi Durable execution checkpoints and per-call conversations, local model/tool execution, the private native-extension adapter, streaming lifecycle events, structured output, cancellation, and process cleanup |
| Forage extension host | Manifest-only inventory, device-local configuration/package lifecycle, trust and revision checks, native tool/hook loading, and bounded extension execution outside the webview |
| Optional server | Authentication, global event sequencing, authoritative server-mode projection, Notes API, asset transfer, agent configuration, and durable agent work |
| PostgreSQL | Authoritative server-mode events, revisions, projections, credentials, automation policy, durable agent queues, leases, activity, and result identity |

## Storage modes

Device presentation preferences are separate from document events and portable agent configuration. Settings opens on General and applies theme, outline typography, and system-motion policy through semantic CSS tokens; serialized local persistence retains the latest preference independently of workspace mode. Connection owns provisioning, readiness, and recovery, while Agents retains Inbox rules and shows inherited compute rather than model overrides. General's nested Diagnostics copies only fixed statuses and admitted runtime versions. See [desktop settings](settings.md).

Guided onboarding composes the same provider, extension, and MCP controls around the existing editor and `OutlineSession`. Only a newly created local outline with no preexisting settings is offered setup automatically, after successful hydration. The separate versioned `onboarding.json` store publishes serialized, acknowledged transitions and retains only navigation, skipped steps, and stable references to durable content/configuration. Resume reconciles those references without running commands, signing in, scanning clients, or granting tools. Paused setup requires explicit resumption from General; active setup resumes after restart, and completed/skipped setup stays closed. See [getting started](onboarding.md).

### Local mode

Local mode requires no account or server. SQLite in the platform application-data directory is authoritative for immutable events, checkpoints, persistent history, local agent-run state, and synchronization metadata. Asset bytes live beside it in a verified content-addressed store. Local agent conversations and execution checkpoints are exclusively owned SQLite databases under `pi-agent/agent-sessions/<callId>.sqlite` in the same directory (ADR-0026). Unfinished execution state is durable recovery data; the outline remains in the native event store. Legacy SDK JSONL conversations import when resumed. Local mode is intentionally single-device and does not use iCloud for document synchronization.

### Server mode

In server mode, PostgreSQL is authoritative and assigns the global event revision. The desktop's SQLite database remains a durable offline cache and pending outbox:

1. Local edits are appended to SQLite before they are considered durable.
2. The synchronization engine pulls authoritative remote events and pushes pending local events through the native authenticated transport.
3. Safe ProseMirror changes are rebased; unsafe transformations enter an explicit conflict state rather than overwriting either side silently.
4. Accepted server events and acknowledgements are recorded locally, preserving readable offline state.
5. Referenced assets are signature- and hash-verified independently and transferred through the corresponding content-addressed stores.

Remote changes arrive over a WebSocket rather than by frequent polling. The connection lives in Rust because it carries the server credential and the pinned origin; the frontend receives validated frames as Tauri events. A frame whose range begins exactly at the local cursor is applied through the same validate, project, and persist path as a pull. Anything else - a gap, an unacknowledged local edit, a reconnection - falls back to a normal synchronization, so a dropped frame costs a pull rather than correctness. Whether the stream is currently delivering is published as a single piece of client state, and everything that would otherwise poll reads it: while the stream is live, outline synchronization and agent run observation ask the server nothing and wait only on a slow backstop that catches a socket which died without saying so; while it is down, refused, or absent from an older server, they fall back to intervals short enough to serve as the observation themselves. A reconnection wakes every in-flight run observer at once, because no frame reports what was missed while the socket was gone.

Fan-out runs through PostgreSQL `LISTEN`/`NOTIFY`. The agent worker is a separate process, so a notification inside the API process would never observe work the worker commits. Database triggers publish the outline identifier and revision only; subscribers read the events themselves.

A freshly bootstrapped server holds an owner and credentials but no outline. The first desktop to enrol claims the server and seeds it with that device's own replayed document state, so the operator's existing local notes become the server's content; later devices pull that outline and leave their own local outlines parked. Outlines are never merged (ADR-0015).

The initial server is self-hosted and single-owner. Multiple devices and scoped API clients are supported; teams, shared editing, real-time cursors, and a managed Forage cloud are not part of the current architecture.

Server-mode authority is explicit:

| Concern | Authority | Derived/local state |
| --- | --- | --- |
| Outline content | `outline_projections.state` at `outlines.current_revision` | Desktop replay cache and pending outbox |
| Search | Canonical outline for validation | Rebuildable `note_projections` index |
| Agent behavior | Portable configuration revision | Confirmed desktop mirror |
| Model and credential | Environment-local compute profile | Sanitized metadata only |
| Run execution | Immutable server admission snapshot | Remembered desktop run ID and activity cursor |

The flattened note index never authorizes or validates a write. Its source revision and projector schema are tracked independently, and startup deterministically repairs missing, stale, or incomplete rows from the canonical outline.

## Agent execution

Desktop skill invocation is owned by `apps/desktop/src/agent/skillExecution.ts`. The slash menu selects a skill and passes its ID, prompt, invocation bullet, and active editor to this service. The service owns context previews, tool admission (including MCP), credential resolution, local/backend routing, result placement, and a cancellable run handle. Preview preparation lives in `skillPreview.ts`; neither module depends on a React component. Other editor surfaces can use the same entry point. Backend execution still receives only invocation intent and resolves its own authority.

Local custom HTTP tools retain their stored permission IDs, including legacy UUIDs. Admission uses those original IDs; run snapshots then normalize custom tool definitions, agent references, required tools, and effective tools consistently to valid runtime identifiers, using the same mapping as server configuration publication. The sidecar registers custom tools under their admitted runtime IDs rather than display names. This does not rewrite saved grants, enable disabled tools, or change MCP connection/definition identities. Custom aliases that collide with other known tool sources are rejected before local admission.

The desktop supports two execution locations behind shared run and result contracts:

- Local execution launches the Node.js sidecar, which embeds Pi Durable and uses an explicitly selected Anthropic, OpenRouter, OpenCode Go, or OpenAI API key, or short-lived ChatGPT OAuth credential. Each run receives only the admitted provider credential, explicitly selected outline context, and authorized tools.
- Server execution accepts a small invocation intent and resolves current canonical context, portable configuration, compute, credentials, and capabilities at admission. PostgreSQL-backed workers claim bounded leases and append sanitized activity. The application-level desktop run manager observes multiple runs across popup closure, restart, disconnect, and reconnect.

Both paths return validated structured outline nodes. Server output is persisted before placement and enters the outline as one atomic `agent.result_committed` event. A missing or trashed target produces `completed_unplaced`; the intact stored output can later be placed exactly once under another live node. There is no parallel agent-owned outline, and the editor remains available while runs and synchronization continue.

Connection Settings manages environment-owned accounts and an explicit provider/model/credential default. Local settings contain metadata and references only; API keys remain in native SQLite. Server edits use authenticated native transport and encrypted server credentials. Provider/model resolution is exact, the Pi runtime disables ambient authentication for non-admitted providers, and new admissions snapshot compute without rewriting portable agents or existing runs. Readiness advertises supported providers/models. See [provider connections](provider-connections.md) for validation, account management, and compatibility limits.

### Call conversations

A skill call is a conversation in its execution environment (ADR-0026). Each admitted run maps to a durable submission and a conversation forked from the last successful turn. An unfinished submission resumes its saved generation/tool tasks after restart; failed or cancelled runs stay outside the next reply's context. Local calls use a SQLite database per call, and server calls use PostgreSQL execution journals fenced by worker lease, attempt and execution nonce. Completed server turn entries are still stored atomically with the run's result for admission, retention and upgrade compatibility.

Local startup requeues only snapshots explicitly marked `runtime: 'pi-durable'`. Recovery uses the original admitted context, model and credential reference. It targets the canonical editor by stable IDs. An unavailable destination retains the result. Local outline results are stored before placement, and the final document event and placement status commit in one native SQLite transaction. A recovered completed submission returns its saved result without another model call.

Built-in read tools allow safe replay. Interrupted MCP, custom HTTP and extension tools default to an interrupted outcome rather than automatic replay. Source verification, generated image references and tool-round consumption survive recovery. Credentials and credential-shaped text are redacted before values enter persisted tool results, model partials or checkpoints. Extension lifecycle hooks record intent and completion so recovery cannot silently repeat them.

The agent chooses the outcome of each reply:

- **Answer.** A question is answered in plain text. The answer is stored as the run's result and shown in the activity thread; the outline is unchanged.
- **Revision.** A requested change ends with `emit_outline`. The new result replaces the call's previous agent-written bullets and images under the invocation bullet in one undoable transaction, keeping the user's own bullets, and becomes the call's next version.

Clearing finished activity history removes entire eligible calls and their execution state, while retaining active calls and unplaced results. Local cleanup removes orphan SQLite/WAL/SHM files and legacy JSONL transcripts. Server journals share PostgreSQL's backup and retention lifecycle, are bounded to 32 MiB per call and materialize retained history in memory; settled transcript admission retains its separate 2 MiB budget. Existing SDK conversations import on first use. Missing history fails closed, and conversations cannot move between local and server execution.

### Local extensions

Local extensions use Forage's single current `forage.extension.json` and `@forage/extension-api` contract, not Pi's extension or package APIs. Settings inventory is manifest-only until a user explicitly reviews, trusts, and enables a source. Installation, activation, app-rendered configuration, global tool enablement, and explicit executor selection are distinct gates. The API supports bounded tools, `run:start`/`run:end` hooks, and generic skill executors; feature-specific semantics belong to extensions, and the API exposes no React, Tauri, editor, server, or Pi objects.

Extension-backed skills remain the same user-created slash skills as LLM-backed skills. An extension declares only an execution choice and bounded form; it never installs a command, skill, or executable webview. Forage supplies an immutable, bounded context snapshot and owns reference admission, process lifecycle, durable result retention, and atomic ordinary-outline placement. The extension owns its feature semantics and returns static text/reference nodes. System One follows this boundary in full—including candidate policy, Choice/Score/Noul semantics, Jev transport, filtering, ordering, and formatting—so core has no System One execution type or provider abstraction. Removing an extension leaves its saved ordinary output readable and its skill definition retained as unavailable.

The credential-free management sidecar owns `~/.forage/settings.json`, drop-ins under `~/.forage/extensions/`, and immutable managed revisions under `~/.forage/packages/`. npm and Git are invoked only for explicit preview/install/update checks or updates, with dependency lifecycle scripts disabled. Normal startup, refresh, validation, and invocation use installed local state only.

The desktop sidecar resource bundle also contains independent built sources for Image Generation, Text Stats, and System One. Each source includes its manifest and its own entry/chunks, so source-integrity checks do not reach outside that source. Setup reads static choice metadata without importing code; explicit native preview and registration resolve the bundled source and use the ordinary extension management boundary. Selection and registration do not confer trust, activation, or tool grants.

At local admission, the desktop captures a catalog/configuration/source digest snapshot and explicit tool ownership. The run sidecar verifies it, leases managed revisions for the run, and applies the same effective allowlist to built-in, custom HTTP, and extension tools. Extension tools and run hooks execute in a separate worker process per installation that never holds the model credential. Pi remains a replaceable internal agent-loop adapter behind this native boundary. Enabled extensions are trusted Node.js code with the user's process permissions; the host and process separation are not an OS sandbox. Extension installations, settings, secrets, and snapshots remain device-local, and server execution never falls back to them.

Local image generation is provided by the explicitly enabled Image Generation extension, using its own API key or local Codex login. Core accepts bounded raster tool results and owns their image IDs and normal asset placement; it has no local image-provider adapter. Existing saved images remain readable without the extension. The server retains its separate image capability. See [ADR-0022](ADRs/ADR-0022-image-generation-extension.md).

See [Extensions](extensions.md) for the Settings and development workflow.

## MCP tools

Desktop and backend agents can use arbitrary user-configured MCP servers through the shared `@forage/mcp-host` Node package. It owns stdio/Streamable HTTP connections, bounded discovery and results, cancellation, and cleanup. Current discovered input schemas pass through the shared runtime-tool adapter into Pi. Each tool has an environment-specific permission ID bound to its connection, exact remote name, and command/endpoint, independently of its mutable definition. Existing local legacy IDs are retained on refresh. Discovery never enables tools; approved tools automatically use updated definitions without renewed selection (ADR-0025).

Desktop Settings owns connection metadata and stores sensitive configuration in the native credential vault. Its Connected/Detected overview has one Add server entry into dedicated URL-first setup, a separate command draft, and collapsed JSON import. Connection opens explicit individual tool/agent selection; Refresh tools preserves existing approvals and disables removed tools without granting new access. Bounded plain-text descriptions expand independently of authorization, and server icons are neutral without remote fetching. MCP Settings and the agent tool picker automatically load the inventory for the persisted execution mode; backend mode hides local discovery and connection mutations while retaining authorized permission publication. A model-credential-free discovery sidecar connects only after the user requests it. Backend operators supply `FORAGE_MCP_CONFIG`, with optional explicit environment substitutions for credentials; an authenticated inventory endpoint exposes metadata to Settings. Runs snapshot their approved identities, reconnect on their execution host, and load current validated definitions for those remote names, with no desktop fallback or synchronized executable configuration. MCP-enabled turns disable automatic retries and backend admission limits them to one attempt to avoid replaying external writes.

See [MCP setup and limits](mcp.md) and [ADR-0023](ADRs/ADR-0023-environment-owned-mcp-clients.md).

In local mode, MCP Settings can discover user-level configurations from Codex, Claude Desktop, Claude Code, Cursor, and VS Code. The management sidecar reads bounded files and returns sanitized candidate metadata without launching configured servers. Import revalidates the source definition and copies the selected configuration into Forage's credential store; it never edits the source client. Explicit tool review and agent selection follow connection. Device configuration discovery does not run in server mode.

### Local MCP authorization

Local HTTP OAuth uses a dedicated bundled `mcp-oauth` worker, not a run sidecar's interactive SDK transport. It performs constrained, pinned-DNS metadata/token requests and a bound one-shot loopback callback. An application broker coordinates native connection-scoped leases and SQLite generation/version compare-and-swap commits. Native credentials/configuration commit together; a failed metadata save invalidates new authorization. Disconnect removes credentials and invalidates late commits. A durable refresh-pending marker prevents ambiguous exchanges from being repeated after failure or restart; successful rotation clears it before access is released. The existing SQLite credential vault adds no keychain/encryption guarantee.

OAuth metadata contains only auth method/status and an opaque interactive-review revision. Interactive reauthentication keeps stable tool IDs but blocks saved grants until explicit access review. The revision also prevents already-admitted runs from switching silently to a newly signed-in account. Runtime MCP transports have a token-only provider with no unauthorized hook and throw on insufficient scope; authorization IPC is consumed privately before activity routing, and refresh credentials never enter run payloads. Backend behavior and credential ownership remain unchanged. See [ADR-0024](ADRs/ADR-0024-local-mcp-oauth.md).

## External capture and assets

The server Notes API accepts bounded plain-text capture commands and deterministically creates semantic `note.created` events under a stable parent, normally Inbox. Optional policies may admit server agent work for webpage, X, or YouTube enrichment without delaying or invalidating the original capture.

Generated raster images are stored outside the event payload as content-addressed bytes. Events and ProseMirror nodes carry verified SHA-256 references, keeping synchronization and replay independent from large binary payloads.

## Boundary contracts

Three rules hold at every seam between the webview, the native layer, the sidecars and the server.

**Errors carry codes.** The server maps every failure through one `DomainError` table; native commands fail with `CommandError { code, message, serverCode? }`; the desktop calls native commands only through `apps/desktop/src/native/invoke.ts` and branches with `hasErrorCode`. Server codes are one union in `packages/protocol/src/errors.ts`. Message text is for display and is never matched (ADR-0027).

**Native startup fixes the sidecar paths.** The local main webview selects one of five named Node commands. Rust resolves the bundled directory and registers fixed script arguments in `src-tauri/src/sidecar.rs`. Missing files and symlink redirects receive no grant. The static shell configuration covers only version probes, stdin and termination. The native command handler separately checks the calling webview before dispatch.

**Sidecar messages are parsed, not cast.** `packages/protocol/src/sidecar.ts` defines the run payload, commands and events for the run sidecar, and both sides import it. Malformed input is rejected; an event type the desktop does not know is dropped and recorded. All five sidecar clients share the `SidecarProcess` transport in `apps/desktop/src/native/sidecarProcess.ts` for spawning, line framing and size limits (ADR-0028).

**Dependency direction is tested.** `apps/desktop/src/importDirection.test.ts` declares the desktop layer order and fails on an upward import or on a `@tauri-apps/*` import outside `apps/desktop/src/native/`. Its two to-fix lists name the remaining exceptions and may only shrink. The isomorphic packages (`document`, `domain`, `protocol`, the contracts package) typecheck themselves without DOM or Node.js types, so a Node.js built-in cannot enter code the webview loads.

Schema changes are tracked on both stores: PostgreSQL records applied migrations and their checksums in `schema_migrations`, and SQLite uses `PRAGMA user_version`. Each applies a migration once and refuses a database it does not understand. Inbox captures that need a dispatcher model are classified by a queued job, not in the request (ADR-0029).

## Governing decisions

- [ADR-0002: Use One ProseMirror Document for the Outline](ADRs/ADR-0002-single-prosemirror-outline.md)
- [ADR-0003: Embed Stable Bullet Identity in Document Nodes](ADRs/ADR-0003-embed-bullet-identity.md)
- [ADR-0006: Generate Agent Output from Explicit Branch-Local Context](ADRs/ADR-0006-branch-local-agent-generation.md)
- [ADR-0007: Expose Only Bounded Declarative Model Tools](ADRs/ADR-0007-bounded-declarative-model-tools.md)
- [ADR-0009: Keep Codex CLI for Subscription Image Generation](ADRs/ADR-0009-keep-codex-cli-for-subscription-images.md)
- [ADR-0011: Retain Tauri and TipTap](ADRs/ADR-0011-retain-tauri-tiptap-over-gpuix.md)
- [ADR-0012: Use an Event Store with an Optional Self-Hosted Server](ADRs/ADR-0012-event-store-and-optional-server.md)
- [ADR-0013: Embed the Pi SDK in a Local Node.js Sidecar](ADRs/ADR-0013-embedded-pi-sdk-sidecar.md)
- [ADR-0016: Use the Canonical Outline for Correctness-Critical Server Operations](ADRs/ADR-0016-canonical-outline-over-note-index.md)
- [ADR-0017: Provision and Mirror Server Agent Configuration](ADRs/ADR-0017-provision-and-mirror-server-agent-configuration.md)
- [ADR-0018: Resolve Models and Credentials Through Environment Compute Profiles](ADRs/ADR-0018-environment-compute-profiles.md)
- [ADR-0019: Admit Server Agents From Invocation Intents](ADRs/ADR-0019-intent-based-server-agent-admission.md)
- [ADR-0020: Keep Agent Runs Concurrent and Commit Results Atomically](ADRs/ADR-0020-concurrent-agents-and-atomic-results.md)
- [ADR-0021: Allow Explicitly Trusted Local Code Through a Forage Extension Contract](ADRs/ADR-0021-trusted-local-forage-extensions.md)
- [ADR-0022: Run the Pi Agent Loop Wherever Agents Execute and Persist Call Conversations There](ADRs/ADR-0022-pi-agent-loop-in-both-environments.md)
- [ADR-0027: Coded Errors at Every Boundary](ADRs/ADR-0027-coded-boundary-errors.md)
- [ADR-0028: One Schema and One Transport for Sidecar IPC](ADRs/ADR-0028-sidecar-ipc-contract.md)
- [ADR-0029: Classify Inbox Captures in a Queued Job](ADRs/ADR-0029-queued-capture-classification.md)

For server setup, security, and operational limits, see [Optional Server Backend](server-backend.md).
