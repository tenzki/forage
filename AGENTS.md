# AGENTS.md

> The project was renamed **ai-chat → Forage** (bundle id `com.forage.app`). Historical references to `ai-chat` in archived phase material and superseded ADR bodies are intentional. See ADR-0010. The current system map is `docs/architecture.md`.

This file provides guidance to coding agents working in this repository.

## Computer Use and browsers

Never use Computer Use tools or request Computer Use permission for this project. Do not work around this restriction with alternate GUI automation. Prefer command-line tools, APIs, and purpose-built connectors, including Pencil for design inspection.

Do not use a browser unless the user explicitly requests browser use. If a task requires native visual or interactive verification that cannot be performed through permitted tools, record it as a pending manual check rather than claiming it passed.

## Commands

```bash
pnpm install             # installs all workspaces + desktop sidecar deps
pnpm dev                 # PostgreSQL + migrations, then API + real Tauri app + website via Turbo
pnpm dev:desktop         # Real local-only Tauri app; no PostgreSQL or API
pnpm dev:server          # PostgreSQL + migrations + API only
pnpm server:bootstrap    # One-time local owner, outline, and credential creation
pnpm server:tokens -- list  # List, create, or revoke server credentials
pnpm dev:down            # Stop local compose infrastructure
pnpm --filter @forage/desktop dev:web  # Browser-only Vite frontend on :1420
pnpm build               # Turbo build/typecheck for desktop and server
pnpm tauri -- build      # Bundle the macOS app
pnpm check               # full gate: typechecks, builds, Vitest with PostgreSQL, cargo test
pnpm check:js            # the same without Rust; fails when PostgreSQL is unreachable
pnpm check:native        # frontend/sidecar builds, native verification types, cargo test
pnpm test                # root Vitest suite (setup: apps/desktop/src/test-setup.ts)
pnpm exec vitest run apps/desktop/src/path/to/file.test.ts  # single test file
pnpm exec vitest run -t "test name"               # single test by name
pnpm --filter @forage/server typecheck             # server typecheck only
```

Prerequisites: Node.js 22.19+ (both the Pi Durable sidecar and server), pnpm 10.32.1 (via Corepack or a direct install), Codex 0.148.0+ (subscription image generation only).
The sidecar builds self-contained Node.js ESM entries as a pnpm workspace package in `apps/desktop/src-tauri/resources/pi/sidecar/`;
`pnpm install` at root handles both the webview and sidecar in one step.

There is no linter. `tsconfig.json` is strict and has `noUnusedLocals`/`noUnusedParameters`, so `tsc` is the gate. `pnpm test` does not typecheck the desktop or server, run Rust tests, or fail when the PostgreSQL suites are skipped; run `pnpm check` before calling a change done.

Anything touching custom native persistence/sync commands or `plugin-store` only works in the Tauri app (`pnpm dev` or `pnpm dev:desktop`), not the browser-only `dev:web` command.

Desktop development builds the sidecar through Turbo's cache. Unchanged sidecar/dependency inputs reuse the bundled outputs; source, configuration, or dependency changes invalidate the cache. Native development still runs Cargo's incremental build check. To force a sidecar rebuild, run `pnpm exec turbo run build --filter=forage-sidecar --force` before starting the desktop.

## Comments

Comment only what the code cannot say: a reason, constraint, workaround, or non-obvious contract. Do not restate names or types, add section dividers, or describe past behavior ("as before", "used to"). When changing code, update or delete the comments it makes wrong.

## Architecture

Tauri v2 desktop shell around a TypeScript/React frontend, with narrow custom Rust commands for SQLite durability, content-addressed assets, local credential storage, and pinned server transport. Shared domain/document/protocol behavior lives in TypeScript packages and the optional Node.js server uses PostgreSQL.

Four things carry the design:

**One TipTap document is the entire outline.** `App` owns `apps/desktop/src/editor/DocumentCoordinator.ts`, one `OutlineSession`, one event capture subscriber, and the durable history authority. `OutlinerEditor.tsx` mounts only a full-document view adapter; text bullets are ProseMirror `listItem`s, generated images are image-only `generatedImageItem`s, and nesting is real document nesting. Durable document events contain forward/inverse ProseMirror steps; undo and redo append compensating events. Normalize document changes and assign stable IDs once at the canonical commit boundary; projections must not recapture events or rerun normalization. Keep selection and transient UI pane-local. Resolve `documentEditor(view)` before asynchronous document work and target stable IDs so pane teardown cannot cancel or retarget accepted work. Do not reintroduce per-node editors, detached branch documents saved over the outline, competing persistence/undo authority, or authoritative per-bullet database rows.

**Bullet identity comes from a ProseMirror plugin, not from the store.** `apps/desktop/src/editor/extensions.ts` `BulletAttributes` adds `nodeId`/`nodeType` global attributes to `listItem` and assigns a UUID to any listItem lacking one (or holding a duplicate) via `appendTransaction`, so ids land in the same history step as the edit that created them. `nodeType: 'ai'` marks agent-written bullets (styled via `data-node-type` in `apps/desktop/src/style.css`).

**Persistence is an SQLite event store in application data.** `apps/desktop/src-tauri/src/persistence/` owns immediate transactional append, checkpoints, the pending outbox, acknowledgements, explicit local/server mode, and local credentials (ADR-0014; the OS keychain is not used). Local mode is single-device. In server mode, PostgreSQL is authoritative and SQLite remains the offline cache/outbox. iCloud persistence and legacy migration were removed; see ADR-0012.

**Generated images are content-addressed assets.** Documents store `assetId` plus alt text, never data URLs or paths. Rust verifies and caches local bytes. Server mode uploads/downloads through authenticated native commands; the server verifies signature, size, hash, ownership, and completion before accepting a referencing event.

**Agent work runs in a Node.js Pi Durable sidecar.** `apps/desktop/src/agent/piSidecarClient.ts` spawns `node` running the bundled output of `apps/desktop/src-tauri/resources/pi/sidecar/index.ts` with Pi Durable (`@earendil-works/pi-durable`) embedded directly. `apps/desktop/src-tauri/resources/pi/sidecar/run.ts` runs each payload through the shared `runPiTurn`; `apps/desktop/src-tauri/resources/pi/sidecar/tools.ts` registers the local tools (`web_search`, `web_fetch`, `search_outline`, custom HTTP); `packages/pi-runtime` holds what the sidecar and server share: `emit_outline`, prompt composition, tool policy and limits, final-response handling, model runtime authentication, durable conversation/checkpoint storage and `runPiTurn`; local `generate_image` and both provider adapters live in `extensions/image-generation`. The generic extension adapter validates raster results and supplies opaque IDs to the shared `emit_outline` (ADR-0022). Secrets loaded from the SQLite credential store are passed through the child environment, never process arguments. `plugin-store` retains only settings and non-secret credential metadata. Communication is JSONL over stdin/stdout using the same event vocabulary the frontend already expects.

The obsolete CLI/RPC client and bridge have been removed. The Durable sidecar has no `pi` CLI dependency and requires Node.js 22.19+. See ADR-0026 for checkpoint ownership, replay policy, legacy import and atomic local placement.

Workspace pane order, widths, locations, visit history, and scroll offsets are session-local UI state in `apps/desktop/src/workspace/`; they must not enter document events or portable settings. Address navigation and contextual events with `sourcePaneId` (use `editorPaneId(view)`), and route global actions to the active or last-active surviving outline pane. Keep unavailable stable targets until explicit navigation or restoration. Closing an inactive pane must preserve focus, and the final outline pane cannot close. Use `workspace/paneCommands.json` for bindings across menus, help, DOM dispatch, and native forwarding; do not add a second shortcut table. Native Page shortcut messages retain their source pane, and document/programmatic updates must not reveal or focus panes. Web panes own opaque `PageLease` resources in the main window’s native registry; address every native command/event by resource ID and reject closed IDs. Preserve full Page layout inside its native clip, coalesce geometry invalidations, and hide surfaces for overlays/secondary views without unmounting pane state. Clip/Summarize keep the original stable source and resolve the canonical editor.

### Agent flow

`SlashMenu` (`apps/desktop/src/components/Agent/SlashMenu.tsx`) opens only when the current bullet's text *starts* with `/` — this is deliberate (no false positives on mid-sentence slashes). Picking a skill completes `/skill ` so the user can type a prompt and add stable internal links with `[[`. On Enter the menu hands the skill ID, prompt, invocation bullet and editor to `skillExecution.execute` (`apps/desktop/src/agent/skillExecution.ts`), the one entry point for slash commands and conversation replies. It returns a cancellable run handle and:

1. resolves context with `resolveAgentContext` (`agent/context.ts`): the full ancestor path plus the invocation's complete parent branch, excluding the invocation subtree and unrelated higher-level sibling branches, then explicitly linked branches in reference appearance order,
2. blocks missing references or context over the fixed 100-node/40,000-character safety budget before inserting output, and shows the error on the invocation bullet,
3. routes the run: extension skills go through `prepareExtensionSkillInvocation` and the extension executor; in server mode `serverRunManager` submits intent only and the server resolves its own context and authority; otherwise `LocalAgentExecutor` runs `createPiLocalRunner` against the Durable sidecar over JSONL IPC,
4. for local runs, inserts an empty `nodeType: 'ai'` child with `insertAiChildUnder` and streams fallback text into it with `writeAiText` (`agent/insertIntoEditor.ts`),
5. commits the terminal structured result with `commitStructuredAgentResultInto` (or `commitExtensionSkillResult` for extension skills) as one undoable change; generated images become separate `generatedImageItem` outline nodes rather than content appended to text `listItem`s,
6. on cancellation or failure removes the generated branch with `removeAiList` and reports the error through the observers passed by the caller.

`skillExecution.ts` is only the composition root that reads the stores. The dispatcher is `agent/skillExecutionService.ts`, and each route is a store-free strategy with injected dependencies (`extensionSkillStrategy.ts`, `serverSkillStrategy.ts`, `localSkillStrategy.ts`) that reports through one `runActivityEmitter`. Runs requested from outside the slash menu go through `agent/SkillRunController.ts`. In the sidecar, extension tools and run hooks execute in a separate worker process per installation that never holds the model credential.

The earlier in-webview agent loop and `runSkillIntoEditor` were removed; do not reintroduce a second execution path.

Agents and slash-command skills are typed definitions in `apps/desktop/src/agent/definitions.ts`, persisted by `apps/desktop/src/store/settingsStore.ts`, and configurable in Settings. An agent controls instructions, model override, and a tool allowlist; a skill controls its slash label, workflow instructions, and assigned agent. Context selection is not skill-configurable: command placement supplies the ancestor path and local parent branch, while structured stable-ID links are the only external-context mechanism. `apps/desktop/src/agent/context.ts` resolves and bounds both sections, while `apps/desktop/src/editor/contextPreview.ts` highlights local, referenced, excluded invocation, and error states ephemerally. The sidecar exposes only globally enabled tools that the selected agent also allows. The explicitly enabled Image Generation extension owns its API key or file-based local Codex login independently of Forage model credentials. In subscription mode, its `generate_image` tool starts an isolated ephemeral Codex app-server with externally managed ChatGPT tokens, external tools disabled, and read-only sandboxing, so GPT Image 2 usage counts against Codex limits. In API-key mode it calls the billed OpenAI Images API directly. Development therefore requires Node.js 22.19+ and `codex` on `PATH` (for subscription image generation only).

### Persistence and server checks

`cargo test` under `apps/desktop/src-tauri/` covers SQLite, native origin pinning, and local assets. Server unit/API tests run with the root Vitest suite. PostgreSQL contract tests require `podman compose up -d postgres` and access to `127.0.0.1:55437`. They run only when `TEST_DATABASE_URL` is set (root `.env` is loaded by `vitest.config.ts`), and they `TRUNCATE` every table before each test, so it must point at `forage_contract_test` rather than the development database `forage_test`. `postgres.test.ts` refuses to run when the two URLs match.

## Planning workflow (GSD)

`.planning/` holds project direction and historical GSD workflow material. `PROJECT.md` and `ROADMAP.md` describe the current product, boundaries, and workstreams. Per-phase plans under `.planning/phases/` are historical execution records and may describe architectures that were later superseded.

Read `docs/architecture.md`, `PROJECT.md`, and `ROADMAP.md` before large changes. Requirement codes retained in older plans and code comments (`AGNT-01`, `EDIT-04`, `INFR-03`, …) map to `REQUIREMENTS.md`; they do not override the current ADR chain.
