import type { FastifyPluginAsync } from 'fastify'
import {
  agentConfigurationPublishRequestSchema, agentConfigurationResponseSchema, automationPolicyPublishRequestSchema,
  computeProfilePublishRequestSchema, computeProfileResponseSchema, serverReadinessSchema,
} from '@forage/protocol'
import { mcpInventorySchema, migrateAgentConfiguration, type ComputeProfile, type McpConnection } from '@forage/agent-contracts'
import type { AgentStore } from '../agentStore.js'
import { RepositoryError } from '../errors.js'
import type { OutlineSyncStore } from '../repository.js'
import type { AgentAdmissionService } from '../services/agentAdmission.js'
import type { ComputeReadiness } from '../services/computeReadiness.js'
import { access, boundPrincipal } from './auth.js'

export const agentConfigurationRoutes: FastifyPluginAsync<{
  outline: Pick<OutlineSyncStore, 'noteIndexStatus' | 'currentRevision'>
  agentStore: AgentStore
  compute: ComputeReadiness
  admission: AgentAdmissionService
  mcpInventory: McpConnection[]
  workerAvailable?: boolean
}> = async (app, { outline, agentStore, compute, admission, mcpInventory, workerAvailable }) => {
  const prefix = '/api/v1/outlines/:outlineId'
  const read = { config: access('outline', 'agents:read') }
  const manage = { config: access('outline', 'agents:manage') }

  app.get(`${prefix}/agent-configuration`, read, async (request) => {
    const current = await agentStore.currentConfiguration(boundPrincipal(request).outlineId)
    if (!current) throw new RepositoryError('configuration_not_published', 'No server agent configuration has been published.')
    return agentConfigurationResponseSchema.parse(current)
  })

  app.get(`${prefix}/mcp-inventory`, read, async () => mcpInventorySchema.parse(mcpInventory))

  app.put(`${prefix}/agent-configuration`, manage, async (request) => {
    const principal = boundPrincipal(request)
    const body = agentConfigurationPublishRequestSchema.parse(request.body)
    const migrated = body.configuration.version < 3 ? migrateAgentConfiguration(body.configuration) : null
    // An older configuration carries its compute binding. It is published with the configuration
    // in one transaction, so a failure cannot leave the configuration without its compute.
    let initialComputeProfile: ComputeProfile | undefined
    if (migrated?.compute && !await agentStore.currentComputeProfile(principal.outlineId)) {
      const credential = await compute.credentials().metadata(migrated.compute.credentialRef, principal.ownerId, principal.outlineId)
      initialComputeProfile = { ...migrated.compute, revision: 1, provider: credential.provider }
    }
    const published = await agentStore.publishConfiguration(
      principal.outlineId, body.baseRevision, migrated?.configuration ?? body.configuration, principal.tokenId,
      initialComputeProfile ? { initialComputeProfile } : {},
    )
    return agentConfigurationResponseSchema.parse(published)
  })

  app.get(`${prefix}/compute-profile`, read, async (request) => {
    const principal = boundPrincipal(request)
    const current = await agentStore.currentComputeProfile(principal.outlineId)
    if (!current) throw new RepositoryError('compute_unavailable', 'No server compute profile is configured.', 'configure_compute')
    const credential = await compute.credentials().metadata(current.profile.credentialRef, principal.ownerId, principal.outlineId)
    return computeProfileResponseSchema.parse({
      ...current, credentialStatus: credential.status, ...(credential.accountLabel ? { credentialLabel: credential.accountLabel } : {}),
    })
  })

  app.put(`${prefix}/compute-profile`, manage, async (request) => {
    const principal = boundPrincipal(request)
    const body = computeProfilePublishRequestSchema.parse(request.body)
    const credential = await compute.requirePublishable(principal, body.profile)
    const current = await agentStore.publishComputeProfile(principal.outlineId, body.baseRevision, body.profile, principal.tokenId)
    return computeProfileResponseSchema.parse({
      ...current, credentialStatus: credential.status, ...(credential.accountLabel ? { credentialLabel: credential.accountLabel } : {}),
    })
  })

  app.get(`${prefix}/readiness`, read, async (request) => {
    const principal = boundPrincipal(request)
    const [configuration, profile, noteIndex, outlineRevision] = await Promise.all([
      agentStore.currentConfiguration(principal.outlineId),
      agentStore.currentComputeProfile(principal.outlineId),
      outline.noteIndexStatus(principal.outlineId),
      outline.currentRevision(principal.outlineId),
    ])
    const computeReady = await compute.isReady(principal, profile)
    return serverReadinessSchema.parse({
      connection: { ready: true },
      outlineSync: { ready: true, revision: outlineRevision },
      agentConfiguration: configuration
        ? { ready: true, revision: configuration.configuration.revision }
        : { ready: false, message: 'Portable agent configuration is not provisioned.', recoveryAction: 'provision_configuration' },
      computeProfile: computeReady
        ? { ready: true, revision: profile!.profile.revision }
        : { ready: false, ...(profile ? { revision: profile.profile.revision } : {}), message: 'Server compute is not ready.', recoveryAction: 'configure_compute' },
      worker: workerAvailable === false
        ? { ready: false, message: 'The agent worker is unavailable.', recoveryAction: 'start_worker' }
        : { ready: true },
      noteIndex: noteIndex.ready
        ? { ready: true, revision: noteIndex.sourceRevision }
        : { ready: false, revision: noteIndex.sourceRevision, message: 'Search index is rebuilding.', recoveryAction: 'wait_for_projection' },
      admissionProtocolVersions: [1, 2],
      supportedProviders: compute.capabilities(),
    })
  })

  app.get(`${prefix}/agent-automation`, read, async (request) => (
    { published: await agentStore.currentAutomation(boundPrincipal(request).outlineId) }
  ))

  app.put(`${prefix}/agent-automation`, manage, async (request) => {
    const principal = boundPrincipal(request)
    const body = automationPolicyPublishRequestSchema.parse(request.body)
    const configuration = await admission.requireConfiguration(principal.outlineId)
    const skillIds = new Set(configuration.skills.map((skill) => skill.id))
    const agentIds = new Set(configuration.agents.map((agent) => agent.id))
    for (const policy of body.policies.policies) {
      if (policy.skillIds.some((skillId) => !skillIds.has(skillId))) throw new RepositoryError('conflict', 'Automation policy references an unavailable skill.')
      if (policy.dispatcher.agentId && !agentIds.has(policy.dispatcher.agentId)) throw new RepositoryError('conflict', 'Automation dispatcher references an unavailable agent.')
    }
    return agentStore.publishAutomation(principal.outlineId, body.baseRevision, body.policies, principal.tokenId)
  })
}
