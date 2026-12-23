import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify'
import type { McpConnection } from '@forage/agent-contracts'
import type { ServerRepository } from './repository.js'
import { requireBoundOutline } from './repository.js'
import type { ServerCredentialService } from './credentialService.js'
import type { AssetStorage } from './assets.js'
import { redactSecrets } from './credentialCrypto.js'
import { DomainError, errorResponse, toDomainError } from './errors.js'
import { registerOutlineStream, type OutlineChangeNotifier } from './outlineStream.js'
import { authenticateBearer, installRouteAuth, requireReadyOutline } from './routes/auth.js'
import { healthRoutes } from './routes/health.js'
import { notesRoutes } from './routes/notes.js'
import { outlineRoutes } from './routes/outline.js'
import { assetRoutes } from './routes/assets.js'
import { agentConfigurationRoutes } from './routes/agentConfiguration.js'
import { agentCredentialRoutes } from './routes/agentCredentials.js'
import { agentRunRoutes } from './routes/agentRuns.js'
import { AgentAdmissionService } from './services/agentAdmission.js'
import { ComputeReadiness } from './services/computeReadiness.js'

export { routesWithoutAuth, type RouteAuth, type RouteCatalogEntry } from './routes/auth.js'

export interface ServerOptions {
  /** One backend that provides every port; each route plugin receives only the ports it uses. */
  repository: ServerRepository
  assetStorage: AssetStorage
  logger?: FastifyServerOptions['logger']
  credentialService?: ServerCredentialService
  supportedAgentToolIds?: string[]
  mcpInventory?: McpConnection[]
  agentMaxAttempts?: number
  workerAvailable?: boolean
  /** Per-call transcript budget; a reply to a call over it is refused. */
  conversationBudgetBytes?: number
  /**
   * Live change fan-out for connected desktops. The outline stream endpoint is
   * registered only when one is supplied, so a deployment without it keeps
   * working over polling alone.
   */
  outlineChangeNotifier?: OutlineChangeNotifier
}

export function buildServer(options: ServerOptions): FastifyInstance {
  const app = Fastify({ logger: options.logger ?? true, bodyLimit: 7_500_000 })
  const { repository, assetStorage } = options
  const { agentStore } = repository

  // Every failure leaves through this handler; routes and services only throw.
  app.setErrorHandler((error, request, reply) => {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'FST_ERR_CTP_BODY_TOO_LARGE') {
      const tooLarge = errorResponse(new DomainError('request_too_large', 'Request body is too large.'))
      return reply.code(tooLarge.status).send(tooLarge.body)
    }
    const known = toDomainError(error)
    if (known) {
      const response = errorResponse(known)
      return reply.code(response.status).send(response.body)
    }
    const failure = error instanceof Error
      ? { name: error.name.slice(0, 100), message: redactSecrets(error.message).slice(0, 1_000) }
      : { name: 'Error', message: 'Unknown server failure.' }
    request.log.error({ failure }, 'Request failed')
    const response = errorResponse(new DomainError('dependency_unavailable', 'A required server dependency is unavailable.'))
    return reply.code(response.status).send(response.body)
  })

  installRouteAuth(app, repository)

  if (options.outlineChangeNotifier) {
    registerOutlineStream(app, {
      repository,
      notifier: options.outlineChangeNotifier,
      authorize: async (request) => {
        const principal = await requireReadyOutline(
          repository, requireBoundOutline(await authenticateBearer(repository, request.headers.authorization, 'sync')),
        )
        return principal.outlineId
      },
    })
  }

  const compute = new ComputeReadiness({
    agentStore, credentialService: options.credentialService,
  })
  const admission = new AgentAdmissionService({
    outline: repository, agentStore, compute,
    supportedAgentToolIds: options.supportedAgentToolIds, mcpInventory: options.mcpInventory,
    agentMaxAttempts: options.agentMaxAttempts, workerAvailable: options.workerAvailable,
    conversationBudgetBytes: options.conversationBudgetBytes,
  })

  app.register(healthRoutes, { outline: repository, assetStorage, streaming: Boolean(options.outlineChangeNotifier) })
  app.register(notesRoutes, { notes: repository })
  app.register(outlineRoutes, { outline: repository })
  app.register(assetRoutes, { assets: repository, assetStorage })
  app.register(agentConfigurationRoutes, {
    outline: repository, agentStore, compute, admission,
    mcpInventory: options.mcpInventory ?? [], workerAvailable: options.workerAvailable,
  })
  app.register(agentCredentialRoutes, { compute })
  app.register(agentRunRoutes, { outline: repository, agentStore, admission })

  return app
}
