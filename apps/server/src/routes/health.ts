import type { FastifyPluginAsync } from 'fastify'
import { serverStatusSchema } from '@forage/protocol'
import type { AssetStorage } from '../assets.js'
import type { OutlineSyncStore } from '../repository.js'
import { PUBLIC } from './auth.js'

export const healthRoutes: FastifyPluginAsync<{
  outline: Pick<OutlineSyncStore, 'ready' | 'instanceId'>
  assetStorage: AssetStorage
  streaming: boolean
}> = async (app, { outline, assetStorage, streaming }) => {
  app.get('/health/live', { config: PUBLIC }, async () => ({ status: 'live' }))

  app.get('/health/ready', { config: PUBLIC }, async (_request, reply) => {
    if (!(await outline.ready()) || !(await assetStorage.ready())) return reply.code(503).send({ status: 'not_ready' })
    return { status: 'ready' }
  })

  app.get('/api/v1/status', { config: PUBLIC }, async () => serverStatusSchema.parse({
    instanceId: outline.instanceId,
    apiVersions: [1],
    eventVersions: {
      'document.steps_applied': [1], 'document.undo_applied': [1], 'document.redo_applied': [1],
      'note.created': [1], 'trash.entry_added': [1], 'trash.entry_restored': [1],
      'trash.entry_purged': [1], 'shortcut.created': [1], 'shortcut.updated': [1],
      'shortcut.deleted': [1], 'shortcuts.reordered': [1], 'asset.reference_added': [1],
      'document.schema_migrated': [1],
      'agent.result_committed': [1, 2],
    },
    agentOriginVersions: [1],
    minimumAgentClientVersion: '0.1.0',
    documentSchemaVersion: 1,
    minimumClientVersion: '0.1.0',
    agentAdmissionVersions: [1, 2],
    agentConfigurationVersions: [1, 2, 3],
    ...(streaming ? { streamVersions: [1] } : {}),
  }))
}
