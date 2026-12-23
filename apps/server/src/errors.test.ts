// @vitest-environment node
import { describe, expect, expectTypeOf, it } from 'vitest'
import { z } from 'zod'
import { SERVER_ERROR_CODES, protocolErrorSchema, type ServerErrorCode } from '@forage/protocol'
import { ProviderConnectionError } from '@forage/agent-contracts'
import {
  AgentStoreError, CredentialServiceError, DomainError, ERROR_DEFINITIONS, RepositoryError, errorResponse, toDomainError,
  type DomainErrorCode,
} from './errors'

function postgresError(code: string): Error {
  return Object.assign(new Error(`database condition ${code}`), { name: 'DatabaseError', severity: 'ERROR', code })
}

describe('server error model', () => {
  it('uses the protocol package union as its only set of codes', () => {
    expectTypeOf<DomainErrorCode>().toEqualTypeOf<ServerErrorCode>()
    expectTypeOf<DomainError['code']>().toEqualTypeOf<ServerErrorCode>()
    expect(Object.keys(ERROR_DEFINITIONS).sort()).toEqual([...SERVER_ERROR_CODES].sort())
  })

  it.each(SERVER_ERROR_CODES)('defines %s once and produces a response the protocol accepts', (code) => {
    const response = errorResponse(new DomainError(code, 'Something happened.'))
    expect(response.status).toBe(ERROR_DEFINITIONS[code].httpStatus)
    expect(response.status).toBeGreaterThanOrEqual(400)
    expect(protocolErrorSchema.parse(response.body).error).toMatchObject({ code, retryable: ERROR_DEFINITIONS[code].retryable })
  })

  const cases: Array<[string, unknown, { status: number; code: ServerErrorCode; retryable: boolean; recoveryAction?: string }]> = [
    ['invalid token', new RepositoryError('authentication_required', 'x'), { status: 401, code: 'authentication_required', retryable: false }],
    ['hidden resource', new RepositoryError('authorization_denied', 'x'), { status: 403, code: 'authorization_denied', retryable: false }],
    ['unsupported version', new RepositoryError('upgrade_required', 'x'), { status: 426, code: 'upgrade_required', retryable: false }],
    ['conflict', new RepositoryError('conflict', 'x'), { status: 409, code: 'conflict', retryable: false }],
    ['idempotency conflict', new RepositoryError('idempotency_conflict', 'x'), { status: 409, code: 'idempotency_conflict', retryable: false }],
    ['outline behind', new RepositoryError('outline_not_synchronized', 'x', 'synchronize_outline'), { status: 409, code: 'outline_not_synchronized', retryable: true, recoveryAction: 'synchronize_outline' }],
    ['trashed target', new RepositoryError('target_trashed', 'x', 'restore_or_choose_another'), { status: 409, code: 'target_trashed', retryable: false, recoveryAction: 'restore_or_choose_another' }],
    ['no compute', new RepositoryError('compute_unavailable', 'x', 'configure_compute'), { status: 422, code: 'compute_unavailable', retryable: false, recoveryAction: 'configure_compute' }],
    ['no configuration', new RepositoryError('configuration_unavailable', 'x'), { status: 422, code: 'configuration_unavailable', retryable: false }],
    ['unsupported capability', new RepositoryError('capability_unavailable', 'x'), { status: 422, code: 'capability_unavailable', retryable: false }],
    ['index rebuilding', new RepositoryError('projection_rebuilding', 'x'), { status: 503, code: 'projection_rebuilding', retryable: true }],
    ['no worker', new RepositoryError('worker_unavailable', 'x', 'start_worker'), { status: 503, code: 'worker_unavailable', retryable: true, recoveryAction: 'start_worker' }],
    ['lease lost', new DomainError('lease_lost', 'x'), { status: 409, code: 'lease_lost', retryable: false }],
    ['run cancelled', new DomainError('run_cancelled', 'x'), { status: 409, code: 'run_cancelled', retryable: false }],
    ['rebase required', new DomainError('rebase_required', 'x'), { status: 409, code: 'rebase_required', retryable: true }],
    ['store: missing run', new AgentStoreError('not_found', 'x'), { status: 403, code: 'authorization_denied', retryable: false }],
    ['store: wrong state', new AgentStoreError('invalid_state', 'x'), { status: 409, code: 'conflict', retryable: false }],
    ['store: lease lost', new AgentStoreError('lease_lost', 'x'), { status: 409, code: 'lease_lost', retryable: false }],
    ['store: busy call', new AgentStoreError('call_busy', 'x'), { status: 409, code: 'call_busy', retryable: true }],
    ['store: transcript gone', new AgentStoreError('conversation_unavailable', 'x'), { status: 409, code: 'conversation_unavailable', retryable: false, recoveryAction: 'run_again' }],
    ['store: transcript too large', new AgentStoreError('conversation_too_large', 'x'), { status: 409, code: 'conversation_too_large', retryable: false, recoveryAction: 'run_again' }],
    ['provider login rejected', new CredentialServiceError('authentication_required', 'x'), { status: 401, code: 'authentication_required', retryable: false }],
    ['provider rejected device flow', new CredentialServiceError('provider_rejected', 'x'), { status: 409, code: 'conflict', retryable: false }],
    // A provider credential that does not exist must not look like the caller's own token being invalid.
    ['missing provider credential', new CredentialServiceError('credential_unavailable', 'x'), { status: 409, code: 'conflict', retryable: false }],
    ['provider rejected key', new ProviderConnectionError('provider_rejected', 'x'), { status: 400, code: 'authentication_required', retryable: false }],
    ['provider timeout', new ProviderConnectionError('timeout', 'x'), { status: 503, code: 'dependency_unavailable', retryable: true }],
    ['invalid body', new z.ZodError([{ code: 'custom', path: ['text'], message: 'Too long.' }]), { status: 400, code: 'invalid_request', retryable: false }],
    ['deadlock (40P01)', postgresError('40P01'), { status: 503, code: 'deadlock_detected', retryable: true }],
    ['serialization failure (40001)', postgresError('40001'), { status: 503, code: 'serialization_failure', retryable: true }],
    ['unique violation (23505)', postgresError('23505'), { status: 409, code: 'unique_violation', retryable: false }],
  ]

  it.each(cases)('maps %s', (_name, error, expected) => {
    const mapped = toDomainError(error)
    expect(mapped).not.toBeNull()
    const response = errorResponse(mapped!)
    expect(response.status).toBe(expected.status)
    expect(response.body.error).toMatchObject({ code: expected.code, retryable: expected.retryable })
    expect(response.body.error.recoveryAction).toBe(expected.recoveryAction)
  })

  it('leaves unknown failures, including other database errors and Node error codes, to the generic handler', () => {
    expect(toDomainError(new Error('boom'))).toBeNull()
    expect(toDomainError(postgresError('42P01'))).toBeNull()
    expect(toDomainError(Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }))).toBeNull()
  })

  it('does not leak database text for a mapped condition', () => {
    const mapped = toDomainError(Object.assign(postgresError('23505'), { message: 'duplicate key value violates unique constraint "credentials_secret_hash_key"' }))
    expect(mapped?.message).not.toContain('credentials_secret_hash_key')
  })
})
