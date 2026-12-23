import type { FastifyPluginAsync } from 'fastify'
import {
  agentActivityPageSchema, agentActivityQuerySchema, agentInvocationIntentSchema, agentRunAdmissionRequestSchema,
  agentRunAdmissionResponseSchema, agentRunCancelResponseSchema, agentRunDetailSchema, agentRunHistoryClearResponseSchema,
  agentRunListQuerySchema, agentRunListResponseSchema, agentRunPlacementRequestSchema, agentRunPlacementResponseSchema,
  agentRunRetryResponseSchema,
} from '@forage/protocol'
import { encodeRunCursor, type AgentRunRecord, type AgentStore } from '../agentStore.js'
import { hiddenResourceError } from '../errors.js'
import type { OutlineSyncStore } from '../repository.js'
import type { AgentAdmissionService } from '../services/agentAdmission.js'
import { access, boundPrincipal } from './auth.js'
import { idempotencyKey, routeIdentifier } from './support.js'

export const agentRunRoutes: FastifyPluginAsync<{
  outline: Pick<OutlineSyncStore, 'placeAgentResult'>
  agentStore: AgentStore
  admission: AgentAdmissionService
}> = async (app, { outline, agentStore, admission }) => {
  const prefix = '/api/v1/outlines/:outlineId/agent-runs'
  const read = { config: access('outline', 'agents:read') }
  const execute = { config: access('outline', 'agents:execute') }

  app.post(prefix, execute, async (request, reply) => {
    const key = idempotencyKey(request.headers['idempotency-key'])
    const parsedIntent = agentInvocationIntentSchema.safeParse(request.body)
    const body = parsedIntent.success ? parsedIntent.data : agentRunAdmissionRequestSchema.parse(request.body)
    const run = await admission.admit(boundPrincipal(request), body, key)
    return reply.code(202).send(agentRunAdmissionResponseSchema.parse({ runId: run.id, status: 'queued', admittedAt: run.admittedAt }))
  })

  app.get(prefix, read, async (request) => {
    const query = agentRunListQuerySchema.parse(request.query)
    const runs = await agentStore.listRuns(boundPrincipal(request).outlineId, query.limit, query.cursor, query.status)
    return agentRunListResponseSchema.parse({
      runs: runs.map(runSummary), nextCursor: runs.length === query.limit ? encodeRunCursor(runs.at(-1)!) : null,
    })
  })

  app.post(`${prefix}/clear-history`, execute, async (request) => {
    const deletedRuns = await agentStore.clearFinishedHistory(boundPrincipal(request).outlineId)
    return agentRunHistoryClearResponseSchema.parse({ deletedRuns })
  })

  app.get(`${prefix}/:runId`, read, async (request) => {
    const run = await agentStore.getRun(boundPrincipal(request).outlineId, routeIdentifier(request.params, 'runId'))
    if (!run) throw hiddenResourceError()
    return agentRunDetailSchema.parse(runDetail(run))
  })

  app.get(`${prefix}/:runId/activity`, read, async (request) => {
    const runId = routeIdentifier(request.params, 'runId')
    const query = agentActivityQuerySchema.parse(request.query)
    // The store scopes the read by outline, so a run from another outline is simply unavailable.
    const page = await agentStore.activity(boundPrincipal(request).outlineId, runId, query.afterSequence, query.limit)
    return agentActivityPageSchema.parse({
      ...page, nextCursor: page.events.length === query.limit ? String(page.events.at(-1)!.sequence) : null,
    })
  })

  app.post(`${prefix}/:runId/cancel`, execute, async (request) => {
    const run = await agentStore.requestCancellation(boundPrincipal(request).outlineId, routeIdentifier(request.params, 'runId'), new Date())
    return agentRunCancelResponseSchema.parse({ runId: run.id, status: run.status })
  })

  app.post(`${prefix}/:runId/retry`, execute, async (request) => {
    const runId = routeIdentifier(request.params, 'runId')
    const retry = await admission.retry(boundPrincipal(request), runId)
    return agentRunRetryResponseSchema.parse({ runId: retry.id, retryOfRunId: runId, status: 'queued' })
  })

  app.post(`${prefix}/:runId/place`, execute, async (request) => {
    const runId = routeIdentifier(request.params, 'runId')
    const body = agentRunPlacementRequestSchema.parse(request.body)
    const result = await outline.placeAgentResult(boundPrincipal(request), runId, body.targetNodeId)
    return agentRunPlacementResponseSchema.parse({ runId, status: 'completed', result })
  })
}

function runSummary(run: AgentRunRecord) {
  return {
    id: run.id, outlineId: run.outlineId, trigger: run.trigger, status: run.status,
    skillId: run.skillId, policyId: run.policyId, configurationRevision: run.configurationRevision, attemptCount: run.attemptCount,
    admittedAt: run.admittedAt, updatedAt: run.updatedAt, retryOfRunId: run.retryOfRunId,
    callId: run.callId, turn: run.callTurn,
    sourceNodeId: run.trigger === 'manual' ? run.input.source.nodeId ?? null : null,
    prompt: run.trigger === 'manual' ? run.input.prompt : null,
  }
}

function runDetail(run: AgentRunRecord) {
  return {
    ...runSummary(run),
    error: run.errorCode ? publicRunError(run.errorCode) : null,
    result: run.result,
    placementError: run.placementError,
    answer: run.answer,
  }
}

function publicRunError(code: string) {
  const allowed = new Set([
    'authentication_required', 'dependency_unavailable', 'provider_rate_limited', 'timeout', 'unsupported_tool',
    'invalid_input', 'invalid_output', 'target_unavailable', 'attempts_exhausted', 'lease_lost', 'conversation_unavailable',
  ])
  const publicCode = allowed.has(code) ? code : 'dependency_unavailable'
  return { code: publicCode, message: publicCode.replaceAll('_', ' '), retryable: ['dependency_unavailable', 'provider_rate_limited', 'timeout', 'lease_lost'].includes(publicCode) }
}
