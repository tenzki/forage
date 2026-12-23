# ADR-0027: Coded Errors at Every Boundary

- **Status:** Accepted
- **Date:** 2026-11-11

## Context

Native commands returned `Result<_, String>` and the server mapped errors route by route. The desktop decided what to do by matching message text (`includes('authentication_required')`, a regex over "already been seeded"). A reworded message silently changed behaviour, and one condition could surface with different shapes depending on the path it took.

## Decision

Each boundary has one error shape, and callers branch on a code, never on text.

- **Server.** `DomainError { code, httpStatus, retryable, recoveryAction }` in `apps/server/src/errors.ts`, mapped once in Fastify's `setErrorHandler`. PostgreSQL `40P01`, `40001` and `23505` map to `deadlock_detected`, `serialization_failure` and `unique_violation`.
- **Shared union.** `SERVER_ERROR_CODES` in `packages/protocol/src/errors.ts` is imported by server and desktop.
- **Native.** Every Tauri command fails with `CommandError { code, message, serverCode? }` (`apps/desktop/src-tauri/src/errors.rs`). A relayed server refusal has code `server_rejected` and carries the server's code in `serverCode`. HTTP 401 and 426 are `authentication_required` and `upgrade_required`.
- **Desktop.** `apps/desktop/src/native/invoke.ts` is the only caller of Tauri's `invoke`. It converts a rejection to `NativeCommandError`. Code uses `hasErrorCode(error, code)` or `nativeError(error)`.

`message` is kept unchanged and is for display only.

## Consequences

### Positive

- Rewording a message cannot change behaviour.
- A new condition gets a code in one place; status, retry and recovery follow from the definition table.
- Tests reject with coded errors, so they exercise the same branch the application takes.

### Negative

- A desktop older than this change still matches text. Messages are therefore unchanged in this release.
- Two conditions that shared the generic `conflict` code now have their own: `configuration_not_published` and `outline_already_seeded`. Both stay HTTP 409.
- A missing provider credential is now `409 conflict` instead of `401 authentication_required`, because the desktop reads 401 as its own device token being invalid.

### Risks and Mitigations

- **Risk:** An unlisted text match still exists.
  **Mitigation:** The three known sites were converted and their tests now use codes; `nativeError` has no text fallback, so a missed site fails visibly as `unknown`.
