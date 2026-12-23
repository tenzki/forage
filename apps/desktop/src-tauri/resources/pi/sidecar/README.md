# Local agent sidecar

This resource is the privileged local execution adapter launched by the Tauri shell plugin. `index.ts` runs admitted agents (`run.ts` turns each payload into a shared `runPiTurn` call from `@forage/pi-runtime`), `management.ts` handles credential-free extension inventory/configuration/package lifecycle, and `executor.ts` holds source-pinned generic executor admissions for the desktop. Generic executor validation, preparation, and direct execution use `executor-process.ts` with one bounded `executor-worker.ts` child per operation. An agent run uses the same worker entry for extension tools and `run:start`/`run:end` hooks: one warm worker per admitted installation, opened before the run starts and closed when it ends. The build creates self-contained ESM entries under `dist/`, so packaged apps do not depend on pnpm symlinks or a runtime TypeScript loader. Sidecar protocols use bounded, request-correlated JSONL; stdout is reserved for protocol messages and extension console output is redirected to stderr.

The sidecar embeds the pinned Pi Durable runtime as an internal model/tool-loop engine. Pi types, conversations, manifests, discovery, package management, skills, prompts, and extension APIs do not cross the Forage extension boundary. Native entries receive only `@forage/extension-api`; `extension-tools.ts` privately adapts validated tools to the engine and forwards each call to the installation's worker. `executor-worker.ts` and `validation-worker.ts` are the only entries that import extension code.

## Extension process boundaries

- Management starts without model credentials and strips known model/extension-secret environment variables from validation workers.
- Inventory reads `forage.extension.json` only. It never imports disabled or untrusted entries and never installs or updates missing resources.
- Entry validation and generic executor configuration/input preparation run in bounded credential-free child processes. Preparation is trusted code with normal process and network permissions, not a sandbox, but receives no inference credentials or extension secret values.
- Direct generic execution starts no Pi Durable conversation and invokes no unrelated hooks. It receives only the selected source's declared settings and scoped secrets, then validates its complete result against host-admitted references.
- A run receives a local admission snapshot and only declared extension secrets required for that run. The run process holds the model credential and every admitted installation's secrets, so it never imports an extension entry. Each installation is loaded in its own worker, started with an allowlisted environment (`credential-env.ts`) and sent only the secrets its manifest declares; the worker verifies source/configuration revisions before import. Scrubbing model credential variables from the run process's own environment remains as defense in depth.
- Built-in, custom HTTP, and extension tools pass through the same effective allowlist. `emit_outline` remains application-owned.
- Managed revision leases keep active code available across update/removal; release triggers safe cleanup.
- Cancellation propagates through `AbortSignal`; the desktop owns the final grace-period process termination.

Enabled extension code is trusted local code with the sidecar user's OS permissions. The process boundary protects the webview and protocol integrity, but it is not an OS sandbox.

## Development and packaging

Run sidecar checks from the repository root:

```bash
pnpm --filter forage-sidecar typecheck
pnpm --filter forage-sidecar test
pnpm test
```

The Tauri bundle includes the generated `dist` directory, executor workers and shared chunks. At startup, `src/sidecar.rs` registers a local capability for the main webview. Each named Node command takes one fixed script path under the application's resource directory. The five entries are `index`, `management`, `executor`, `mcp-management` and `mcp-oauth`. Missing or redirected files receive no permission. Only the sidecars launch workers.

Run `pnpm test:build` before running individual executor integration suites. They launch the packaged `dist/executor-worker.mjs`. To check the packaged paths, build the native app.

```bash
pnpm --filter @forage/desktop tauri build --debug --no-bundle
```

The sidecar protocol is device-local and is not the public server agent protocol.
