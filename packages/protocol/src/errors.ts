/**
 * Every error code a Forage server response or relayed server failure can carry.
 * The server defines status, retryability and recovery per code; clients branch on
 * the code and never on message text. This file has no runtime dependencies so
 * both the Node.js server and the webview can import it.
 */
export const SERVER_ERROR_CODES = [
  'authentication_required',
  'authorization_denied',
  'upgrade_required',
  'conflict',
  'invalid_request',
  'request_too_large',
  'dependency_unavailable',
  'idempotency_conflict',
  'outline_not_synchronized',
  'source_missing',
  'source_trashed',
  'target_missing',
  'target_trashed',
  'configuration_unavailable',
  'configuration_conflict',
  'compute_unavailable',
  'capability_unavailable',
  'projection_rebuilding',
  'worker_unavailable',
  'conversation_unavailable',
  'conversation_too_large',
  'call_busy',
  'lease_lost',
  'run_cancelled',
  'rebase_required',
  'deadlock_detected',
  'serialization_failure',
  'unique_violation',
  'configuration_not_published',
  'outline_already_seeded',
] as const

export type ServerErrorCode = typeof SERVER_ERROR_CODES[number]

export function isServerErrorCode(value: unknown): value is ServerErrorCode {
  return typeof value === 'string' && (SERVER_ERROR_CODES as readonly string[]).includes(value)
}
