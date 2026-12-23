import { z } from 'zod'
import type { ServerErrorCode } from '@forage/protocol'
import { ProviderConnectionError } from '@forage/agent-contracts'

export type DomainErrorCode = ServerErrorCode

interface ErrorDefinition {
  httpStatus: number
  retryable: boolean
  recoveryAction?: string
}

/** The one place a server error code gets its HTTP status, retryability and default recovery action. */
export const ERROR_DEFINITIONS: Record<DomainErrorCode, ErrorDefinition> = {
  authentication_required: { httpStatus: 401, retryable: false },
  authorization_denied: { httpStatus: 403, retryable: false },
  upgrade_required: { httpStatus: 426, retryable: false },
  conflict: { httpStatus: 409, retryable: false },
  invalid_request: { httpStatus: 400, retryable: false },
  request_too_large: { httpStatus: 413, retryable: false },
  dependency_unavailable: { httpStatus: 500, retryable: true },
  idempotency_conflict: { httpStatus: 409, retryable: false },
  outline_not_synchronized: { httpStatus: 409, retryable: true },
  source_missing: { httpStatus: 409, retryable: false },
  source_trashed: { httpStatus: 409, retryable: false },
  target_missing: { httpStatus: 409, retryable: false },
  target_trashed: { httpStatus: 409, retryable: false },
  configuration_unavailable: { httpStatus: 422, retryable: false },
  configuration_conflict: { httpStatus: 409, retryable: false },
  compute_unavailable: { httpStatus: 422, retryable: false },
  capability_unavailable: { httpStatus: 422, retryable: false },
  projection_rebuilding: { httpStatus: 503, retryable: true },
  worker_unavailable: { httpStatus: 503, retryable: true },
  conversation_unavailable: { httpStatus: 409, retryable: false, recoveryAction: 'run_again' },
  conversation_too_large: { httpStatus: 409, retryable: false, recoveryAction: 'run_again' },
  call_busy: { httpStatus: 409, retryable: true },
  lease_lost: { httpStatus: 409, retryable: false },
  run_cancelled: { httpStatus: 409, retryable: false },
  rebase_required: { httpStatus: 409, retryable: true },
  deadlock_detected: { httpStatus: 503, retryable: true },
  serialization_failure: { httpStatus: 503, retryable: true },
  unique_violation: { httpStatus: 409, retryable: false },
  configuration_not_published: { httpStatus: 409, retryable: false },
  outline_already_seeded: { httpStatus: 409, retryable: false },
}

export class DomainError extends Error {
  readonly httpStatus: number
  readonly retryable: boolean
  readonly recoveryAction?: string

  constructor(
    public readonly code: DomainErrorCode,
    message: string,
    options: { recoveryAction?: string; httpStatus?: number; retryable?: boolean; cause?: unknown } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'DomainError'
    const definition = ERROR_DEFINITIONS[code]
    this.httpStatus = options.httpStatus ?? definition.httpStatus
    this.retryable = options.retryable ?? definition.retryable
    const recoveryAction = options.recoveryAction ?? definition.recoveryAction
    if (recoveryAction) this.recoveryAction = recoveryAction
  }
}

/** A domain error raised by an outline or token rule. Kept as its own name for existing call sites. */
export class RepositoryError extends DomainError {
  constructor(code: DomainErrorCode, message: string, recoveryAction?: string) {
    super(code, message, recoveryAction ? { recoveryAction } : {})
    this.name = 'RepositoryError'
  }
}

export function hiddenResourceError(): RepositoryError {
  return new RepositoryError('authorization_denied', 'The requested resource is unavailable.')
}

/** Store-level reasons; `toDomainError` gives each its public code. */
export type AgentStoreErrorCode =
  | 'conflict' | 'not_found' | 'lease_lost' | 'invalid_state'
  | 'call_busy' | 'conversation_too_large' | 'conversation_unavailable'

export class AgentStoreError extends Error {
  constructor(public readonly code: AgentStoreErrorCode, message: string) {
    super(message)
    this.name = 'AgentStoreError'
  }
}

export type CredentialServiceErrorCode =
  | 'authentication_required' | 'provider_rejected' | 'authorization_expired' | 'credential_unavailable'

export class CredentialServiceError extends Error {
  constructor(public readonly code: CredentialServiceErrorCode, message: string) {
    super(message)
    this.name = 'CredentialServiceError'
  }
}

const POSTGRES_CONDITIONS: Record<string, { code: DomainErrorCode; message: string }> = {
  '40P01': { code: 'deadlock_detected', message: 'The database detected a deadlock. Retry the request.' },
  '40001': { code: 'serialization_failure', message: 'The database could not serialize the transaction. Retry the request.' },
  '23505': { code: 'unique_violation', message: 'The request conflicts with a record that already exists.' },
}

function postgresCondition(error: unknown): { code: DomainErrorCode; message: string } | undefined {
  if (!error || typeof error !== 'object') return undefined
  const candidate = error as { code?: unknown; severity?: unknown; name?: unknown }
  if (typeof candidate.code !== 'string') return undefined
  // node-postgres reports server errors as DatabaseError with a severity and a five-character SQLSTATE.
  if (candidate.name !== 'DatabaseError' && typeof candidate.severity !== 'string') return undefined
  return POSTGRES_CONDITIONS[candidate.code]
}

const AGENT_STORE_PUBLIC_CODES: Record<AgentStoreErrorCode, DomainErrorCode> = {
  conflict: 'conflict',
  invalid_state: 'conflict',
  not_found: 'authorization_denied',
  lease_lost: 'lease_lost',
  call_busy: 'call_busy',
  conversation_too_large: 'conversation_too_large',
  conversation_unavailable: 'conversation_unavailable',
}

/**
 * Maps every known failure to one `DomainError`. Returns null for failures the server
 * does not recognise, which the caller reports as a generic dependency failure.
 */
export function toDomainError(error: unknown): DomainError | null {
  if (error instanceof DomainError) return error
  if (error instanceof AgentStoreError) {
    return new DomainError(AGENT_STORE_PUBLIC_CODES[error.code], error.message, { cause: error })
  }
  if (error instanceof CredentialServiceError) {
    // Only a rejected provider login is an authentication failure. A provider credential that
    // does not exist must not look like the caller's own token being invalid.
    return error.code === 'authentication_required'
      ? new DomainError('authentication_required', error.message, { cause: error })
      : new DomainError('conflict', error.message, { cause: error })
  }
  if (error instanceof ProviderConnectionError) {
    const rejected = error.code === 'authentication_required' || error.code === 'provider_rejected'
    return new DomainError(rejected ? 'authentication_required' : 'dependency_unavailable', error.message, {
      httpStatus: rejected ? 400 : 503, retryable: !rejected, cause: error,
    })
  }
  if (error instanceof z.ZodError) {
    return new DomainError('invalid_request', error.issues[0]?.message ?? 'Invalid request.', { cause: error })
  }
  const condition = postgresCondition(error)
  if (condition) return new DomainError(condition.code, condition.message, { cause: error })
  return null
}

export interface ErrorResponseBody {
  error: { code: DomainErrorCode; message: string; retryable: boolean; recoveryAction?: string }
}

export function errorResponse(error: DomainError): { status: number; body: ErrorResponseBody } {
  return {
    status: error.httpStatus,
    body: { error: {
      code: error.code, message: error.message, retryable: error.retryable,
      ...(error.recoveryAction ? { recoveryAction: error.recoveryAction } : {}),
    } },
  }
}
