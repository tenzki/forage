# ADR-0028: One Schema and One Transport for Sidecar IPC

- **Status:** Accepted
- **Date:** 2026-11-11

## Context

The desktop talks to five Node.js sidecar entries over JSONL. The run payload was declared separately on each side and decoded with a cast; a malformed run identifier was silently replaced with a generated one. Each of the five clients reimplemented process spawning, line framing and size limits, with different caps and different failure behaviour.

## Decision

- **Schemas.** `packages/protocol/src/sidecar.ts` defines the run payload, the commands the desktop sends, and the events the sidecar emits. Both sides import it as `@forage/protocol/sidecar`, a subpath that does not pull the sync protocol into the sidecar bundle. The base64url envelope is unchanged.
- **Reject, do not repair.** The sidecar rejects a payload or command that does not parse. A rejected `run` command produces a `process_error` so the desktop is not left waiting. Size bounds on instructions, prompt and tool lists still truncate, as before; they are limits, not shape.
- **Unknown events.** The desktop drops an event whose type it does not know and records it through the background error sink. A malformed event of a known type still fails the run.
- **Transport.** `apps/desktop/src/native/sidecarProcess.ts` owns spawn, line framing with a declared character cap, JSON decoding, stderr capture, write and kill. The five clients keep only their protocol: correlation, timeouts and messages.
- **Shared result conversion.** `structuredResultFromOutline` lives in `packages/pi-runtime`. The server uses it for every outline; the sidecar includes its result in `agent_settled` for text-only outlines.
- **Persisted outcomes.** `runPiTurn` parses a recovered outcome with `parsePersistedOutcome` instead of casting it. A corrupted outcome fails recovery with code `corrupt_run_state`.

## Consequences

### Positive

- A field added to the payload is added once and checked on both sides.
- An oversized or malformed line fails the same way for every sidecar.
- A newer sidecar can add an event without breaking an older desktop build.

### Negative

- A desktop that sends a malformed run identifier now gets an error instead of a run with an invented identifier.
- Outlines containing generated images still reach the editor through the `emit_outline` tool result, because only the desktop can turn local image data into assets. The settled result covers text-only outlines.
- The MCP OAuth client still keeps its active authorization in module state.
- The shell permission still accepts any path ending in a known sidecar entry name. Resolving the entry in Rust is not done.
