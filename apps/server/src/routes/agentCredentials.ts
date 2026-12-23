import type { FastifyPluginAsync } from 'fastify'
import { apiKeyEnrollmentRequestSchema, credentialImportRequestSchema } from '@forage/protocol'
import type { ComputeReadiness } from '../services/computeReadiness.js'
import { access, boundPrincipal } from './auth.js'
import { requestAbortSignal, routeIdentifier } from './support.js'

export const agentCredentialRoutes: FastifyPluginAsync<{ compute: ComputeReadiness }> = async (app, { compute }) => {
  const prefix = '/api/v1/outlines/:outlineId'
  const read = { config: access('outline', 'agents:read') }
  const manage = { config: access('outline', 'agents:manage') }

  app.post(`${prefix}/agent-credentials/api-key`, manage, async (request, reply) => {
    const principal = boundPrincipal(request)
    const body = apiKeyEnrollmentRequestSchema.parse(request.body)
    compute.requireSupportedProvider(body.provider)
    const signal = requestAbortSignal(request, reply)
    return reply.code(201).send(await compute.credentials().enrollApiKey(principal.ownerId, principal.outlineId, body.apiKey, body.provider, signal))
  })

  app.post(`${prefix}/agent-credentials/import`, manage, async (request, reply) => {
    const principal = boundPrincipal(request)
    const body = credentialImportRequestSchema.parse(request.body)
    compute.requireSupportedProvider(body.provider)
    const signal = requestAbortSignal(request, reply)
    const service = compute.credentials()
    const credential = body.provider === 'openai-codex'
      ? await service.importCodexCredential(principal.ownerId, principal.outlineId, {
        accessToken: body.accessToken, refreshToken: body.refreshToken,
        accountId: body.accountId, expiresAt: body.expiresAt,
      })
      : await service.enrollApiKey(principal.ownerId, principal.outlineId, body.apiKey, body.provider, signal)
    return reply.code(201).send(credential)
  })

  app.get(`${prefix}/agent-credentials`, read, async (request) => {
    const principal = boundPrincipal(request)
    return { credentials: await compute.credentials().accounts(principal.ownerId, principal.outlineId) }
  })

  app.post(`${prefix}/agent-credentials/chatgpt/device`, manage, async (request, reply) => {
    const principal = boundPrincipal(request)
    return reply.code(201).send(await compute.credentials().startDeviceAuthorization(principal.ownerId, principal.outlineId))
  })

  app.get(`${prefix}/agent-device-authorizations/:authorizationId`, manage, async (request) => {
    const principal = boundPrincipal(request)
    const authorizationId = routeIdentifier(request.params, 'authorizationId')
    return compute.credentials().pollDeviceAuthorization(authorizationId, principal.ownerId, principal.outlineId)
  })

  app.get(`${prefix}/agent-credentials/:credentialId`, read, async (request) => {
    const principal = boundPrincipal(request)
    return compute.credentials().metadata(routeIdentifier(request.params, 'credentialId'), principal.ownerId, principal.outlineId)
  })

  app.delete(`${prefix}/agent-credentials/:credentialId`, manage, async (request) => {
    const principal = boundPrincipal(request)
    return compute.credentials().disconnect(routeIdentifier(request.params, 'credentialId'), principal.ownerId, principal.outlineId)
  })
}
