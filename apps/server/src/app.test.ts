// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest'
import { buildServer, InMemoryServerRepository, requireBoundOutline } from './index'
import { createInitialOutlineState } from '@forage/domain'
import { repairSystemNodes } from '@forage/document'

/** The document a freshly seeded outline starts from: Inbox, Daily Notes, one empty bullet. */
export function seedDocumentState(ids: { inbox: string; daily: string; bullet: string }) {
  const systemIds = [ids.inbox, ids.daily]
  const repaired = repairSystemNodes({
    type: 'doc',
    content: [{
      type: 'bulletList',
      content: [{
        type: 'listItem',
        attrs: {
          nodeId: ids.bullet, nodeType: 'user', collapsed: false, bulletKind: 'bullet',
          completed: false, systemRole: null, dailyDate: null,
        },
        content: [{ type: 'paragraph' }],
      }],
    }],
  }, () => systemIds.shift()!)
  return createInitialOutlineState(repaired.doc)
}
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FileSystemAssetStorage, verifyAssetBytes } from './assets'
import { captureStepBatch, createOutlineSchema } from '@forage/document'
import { canonicalJson, parseEventEnvelope, sha256Hex } from '@forage/domain'
import { Transform } from '@tiptap/pm/transform'
import { InMemoryProviderCredentialStore, ServerCredentialService } from './credentialService'
import { getProviderModels } from '@forage/pi-runtime'
import { CaptureClassifier } from './services/captureClassifier'
import { classifyRunFailure } from './serverRunner'

const servers: Array<ReturnType<typeof buildServer>> = []
const assetRoots: string[] = []

async function testServer(options: { seed?: boolean } = {}) {
  const repository = new InMemoryServerRepository({ instanceId: 'instance-test' })
  const bootstrap = await repository.bootstrapOwner('owner@test.invalid')
  const outlineId = 'outline_test'
  const inboxId = 'note_inbox'
  const unbound = await repository.authenticate(bootstrap.deviceToken, 'sync')
  await repository.claimOutline(unbound, { outlineId, name: 'Notes' })
  if (options.seed !== false) {
    const device = requireBoundOutline(await repository.authenticate(bootstrap.deviceToken, 'sync'))
    await repository.seedOutline(device, seedDocumentState({
      inbox: inboxId, daily: 'note_daily', bullet: 'note_bullet',
    }))
  }
  const assetRoot = await mkdtemp(join(tmpdir(), 'forage-app-assets-'))
  assetRoots.push(assetRoot)
  const credentialService = new ServerCredentialService(new InMemoryProviderCredentialStore(), {
    validateApiKey: async () => undefined,
    encryptionKeys: [{ version: 1, keyBase64: Buffer.alloc(32, 3).toString('base64') }],
  })
  const app = buildServer({
    repository, credentialService, supportedAgentToolIds: ['web_read', 'youtube_transcript'],
    assetStorage: new FileSystemAssetStorage(assetRoot), logger: false,
  })
  servers.push(app)
  return { app, repository, outlineId, inboxId, ...bootstrap }
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()))
  await Promise.all(assetRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe('Forage server', () => {
  it.each(['anthropic', 'openrouter', 'opencode-go', 'openai'] as const)('admits an immutable %s compute snapshot and rejects conflicting or unavailable selections', async (provider) => {
    const { app, repository, deviceToken, apiToken, outlineId, inboxId } = await testServer()
    const headers = { authorization: `Bearer ${deviceToken}` }
    const prefix = `/api/v1/outlines/${outlineId}`
    const capabilities = await app.inject({ method: 'GET', url: `${prefix}/readiness`, headers })
    expect(capabilities.json().supportedProviders.map((entry: { provider: string }) => entry.provider)).toEqual(['anthropic', 'openrouter', 'opencode-go', 'openai', 'openai-codex'])
    const enrolled = await app.inject({ method: 'POST', url: `${prefix}/agent-credentials/api-key`, headers, payload: { provider, apiKey: 'private-provider-key-for-testing' } })
    expect(enrolled.statusCode).toBe(201)
    const credentialRef = enrolled.json().id
    const inventory = await app.inject({ method: 'GET', url: `${prefix}/agent-credentials`, headers })
    expect(inventory.json().credentials).toHaveLength(1)
    expect(inventory.body).not.toContain('private-provider-key')
    expect((await app.inject({ method: 'GET', url: `${prefix}/agent-credentials`, headers: { authorization: `Bearer ${apiToken}` } })).statusCode).toBe(403)
    const modelIds = getProviderModels(provider).map((model) => model.id)
    const profile = { version: 1, revision: 1, provider, modelId: modelIds[0], credentialRef }
    const publish = (value: typeof profile, baseRevision = 0) => app.inject({ method: 'PUT', url: `${prefix}/compute-profile`, headers, payload: { baseRevision, profile: value } })
    expect((await publish({ ...profile, modelId: 'not-a-real-model' })).statusCode).toBe(422)
    expect(await repository.agentStore.currentComputeProfile(outlineId)).toBeNull()
    expect((await publish(profile)).statusCode).toBe(200)
    expect((await publish(profile)).statusCode).toBe(409)
    expect((await app.inject({ method: 'PUT', url: `${prefix}/agent-configuration`, headers, payload: { baseRevision: 0, configuration: {
      version: 2, revision: 1, agents: [{ id: 'agent', name: 'Agent', description: '', systemPrompt: 'Help.', toolIds: [] }],
      skills: [{ id: 'ask', label: 'ask', description: '', systemPrompt: 'Answer.', agentId: 'agent', requiredToolIds: [] }], customTools: [], globallyEnabledToolIds: [],
    } } })).statusCode).toBe(200)
    const admitted = await app.inject({ method: 'POST', url: `${prefix}/agent-runs`, headers, payload: { version: 2, invocationId: 'provider-run', sourceNodeId: inboxId, skillId: 'ask', prompt: 'Help', acknowledgedOutlineRevision: 0 } })
    expect(admitted.statusCode).toBe(202)
    const runId = admitted.json().runId
    expect((await repository.agentStore.getRun(outlineId, runId))?.input.computeProfile).toEqual(profile)
    const next = { ...profile, revision: 2, modelId: modelIds[1] }
    expect((await publish(next, 1)).statusCode).toBe(200)
    expect((await repository.agentStore.getRun(outlineId, runId))?.input.computeProfile).toEqual(profile)
    await app.inject({ method: 'POST', url: `${prefix}/agent-runs/${runId}/cancel`, headers })
    const retried = await app.inject({ method: 'POST', url: `${prefix}/agent-runs/${runId}/retry`, headers })
    expect(retried.statusCode).toBe(200)
    expect((await repository.agentStore.getRun(outlineId, retried.json().runId))?.input.computeProfile).toEqual(next)
    expect((await app.inject({ method: 'DELETE', url: `${prefix}/agent-credentials/${credentialRef}`, headers })).statusCode).toBe(200)
    expect((await publish({ ...next, revision: 3 }, 2)).statusCode).toBe(422)
    expect((await repository.agentStore.currentComputeProfile(outlineId))?.profile).toEqual(next)
  })
  it('separates liveness, dependency readiness, and compatibility status', async () => {
    const { app } = await testServer()
    expect((await app.inject({ method: 'GET', url: '/health/live' })).statusCode).toBe(200)
    expect((await app.inject({ method: 'GET', url: '/health/ready' })).statusCode).toBe(200)
    const status = await app.inject({ method: 'GET', url: '/api/v1/status' })
    expect(status.json()).toMatchObject({
      instanceId: 'instance-test', apiVersions: [1], documentSchemaVersion: 1,
      agentConfigurationVersions: [1, 2, 3],
    })
  })

  it('creates a plain-text note in the API Inbox with server identity and provenance', async () => {
    const { app, apiToken, deviceToken, inboxId, outlineId } = await testServer()
    const response = await app.inject({
      method: 'POST', url: '/api/v1/notes',
      headers: { authorization: `Bearer ${apiToken}`, 'idempotency-key': 'capture-1' },
      payload: { text: 'Captured externally', source: { application: 'Raycast' } },
    })

    expect(response.statusCode).toBe(201)
    expect(response.headers.location).toMatch(/^\/api\/v1\/notes\//)
    expect(response.json()).toMatchObject({ parentId: inboxId, origin: 'notes_api', revision: 1 })
    const checkpoint = await app.inject({
      method: 'GET', url: `/api/v1/outlines/${outlineId}/checkpoint`,
      headers: { authorization: `Bearer ${deviceToken}` },
    })
    expect(JSON.stringify(checkpoint.json().checkpoint.state.doc)).toContain(response.json().noteId)
  })

  it('bootstraps canonical Inbox and Daily Notes roles in the authoritative checkpoint', async () => {
    const { repository, outlineId, inboxId } = await testServer()
    const checkpoint = await repository.checkpoint(outlineId)
    const roleNodes: Array<[string, string]> = []
    const visit = (value: unknown): void => {
      if (Array.isArray(value)) return value.forEach(visit)
      if (!value || typeof value !== 'object') return
      const node = value as Record<string, unknown>
      const attrs = node.attrs as Record<string, unknown> | undefined
      if (attrs?.systemRole) roleNodes.push([String(attrs.nodeId), String(attrs.systemRole)])
      Object.values(node).forEach(visit)
    }
    visit(checkpoint.state.doc)

    expect(roleNodes).toEqual(expect.arrayContaining([
      [inboxId, 'inbox'],
      [expect.any(String), 'daily-notes'],
    ]))
  })

  it('resolves the current canonical Inbox role for each default API capture', async () => {
    const { repository, outlineId, ownerId, apiToken, deviceToken, inboxId } = await testServer()
    const checkpoint = await repository.checkpoint(outlineId)
    const before = createOutlineSchema().nodeFromJSON(checkpoint.state.doc)
    let oldInboxPos = -1
    let replacementPos = -1
    let replacementId = ''
    before.descendants((node, pos) => {
      if (node.type.name !== 'listItem') return
      if (node.attrs.nodeId === inboxId) oldInboxPos = pos
      if (!replacementId && node.attrs.systemRole == null && node.attrs.nodeId !== inboxId) {
        replacementPos = pos
        replacementId = String(node.attrs.nodeId)
      }
    })
    const transform = new Transform(before)
      .setNodeMarkup(oldInboxPos, undefined, { ...before.nodeAt(oldInboxPos)!.attrs, systemRole: null })
      .setNodeMarkup(replacementPos, undefined, { ...before.nodeAt(replacementPos)!.attrs, systemRole: 'inbox' })
      .replaceWith(replacementPos + 2, replacementPos + 2, before.type.schema.text('Updated desktop bullet'))
    const batch = captureStepBatch(before, transform.steps)
    const event = parseEventEnvelope({
      id: 'event-transfer-inbox', outlineId, actorId: ownerId, deviceId: 'device-test',
      type: 'document.steps_applied', eventVersion: 1, documentVersion: 1, schemaEpoch: 1,
      baseRevision: 0, origin: 'desktop', occurredAt: '2026-08-30T12:00:00.000Z',
      payload: {
        ...batch,
        beforeHash: await sha256Hex(canonicalJson(before.toJSON())),
        afterHash: await sha256Hex(canonicalJson(transform.doc.toJSON())),
      },
    })
    const device = requireBoundOutline(await repository.authenticate(deviceToken, 'sync'))
    await repository.acceptEvents(device, 0, [event])
    const api = requireBoundOutline(await repository.authenticate(apiToken, 'notes:create'))

    const created = await repository.createNote(api, 'role-routed', { text: 'Role routed' })
    const admission = await repository.runAdmissionContext(device, replacementId, replacementId)

    expect(created.response.parentId).toBe(replacementId)
    expect(created.response.parentId).not.toBe(inboxId)
    expect(admission.sourceText).toBe('Updated desktop bullet')
  })

  it('replays an identical idempotent retry and rejects changed input for the same key', async () => {
    const { app, apiToken } = await testServer()
    const request = {
      method: 'POST' as const, url: '/api/v1/notes',
      headers: { authorization: `Bearer ${apiToken}`, 'idempotency-key': 'capture-1' },
      payload: { text: 'Same input' },
    }
    const first = await app.inject(request)
    const retry = await app.inject(request)
    const conflict = await app.inject({ ...request, payload: { text: 'Changed input' } })

    expect(retry.statusCode).toBe(200)
    expect(retry.json()).toEqual(first.json())
    expect(conflict.statusCode).toBe(409)
    expect(conflict.json().error.code).toBe('idempotency_conflict')
  })

  it('accepts note captures without an idempotency key as independent requests', async () => {
    const { app, apiToken } = await testServer()
    const request = {
      method: 'POST' as const, url: '/api/v1/notes',
      headers: { authorization: `Bearer ${apiToken}` },
      payload: { text: 'Capture without retry identity' },
    }

    const first = await app.inject(request)
    const second = await app.inject(request)

    expect(first.statusCode).toBe(201)
    expect(second.statusCode).toBe(201)
    expect(second.json().noteId).not.toBe(first.json().noteId)
  })

  it('does not disclose outline resources to invalid or insufficiently scoped tokens', async () => {
    const { app, deviceToken } = await testServer()
    const request = (token: string) => app.inject({
      method: 'POST', url: '/api/v1/notes',
      headers: { authorization: `Bearer ${token}`, 'idempotency-key': 'capture-1' },
      payload: { text: 'Denied', parentId: 'does-not-exist' },
    })
    expect((await request('invalid')).statusCode).toBe(401)
    expect((await request(deviceToken)).statusCode).toBe(403)
  })

  it('grants agent scopes only to the owner device credential', async () => {
    const { repository, apiToken, deviceToken } = await testServer()
    await expect(repository.authenticate(deviceToken, 'agents:read')).resolves.toMatchObject({ kind: 'device' })
    await expect(repository.authenticate(deviceToken, 'agents:execute')).resolves.toMatchObject({ kind: 'device' })
    await expect(repository.authenticate(deviceToken, 'agents:manage')).resolves.toMatchObject({ kind: 'device' })
    await expect(repository.authenticate(apiToken, 'agents:read')).rejects.toThrow(/scope/i)
  })

  it('reports readiness as independent capabilities and does not gate editing on compute', async () => {
    const { app, deviceToken, outlineId, apiToken } = await testServer()
    const readiness = await app.inject({
      method: 'GET', url: `/api/v1/outlines/${outlineId}/readiness`,
      headers: { authorization: `Bearer ${deviceToken}` },
    })
    expect(readiness.statusCode).toBe(200)
    expect(readiness.json().supportedProviders.map((entry: { provider: string }) => entry.provider)).toEqual(['anthropic', 'openrouter', 'opencode-go', 'openai', 'openai-codex'])
    expect(readiness.json()).toMatchObject({
      connection: { ready: true },
      outlineSync: { ready: true, revision: 0 },
      agentConfiguration: { ready: false, recoveryAction: 'provision_configuration' },
      computeProfile: { ready: false, recoveryAction: 'configure_compute' },
      worker: { ready: true },
      noteIndex: { ready: true, revision: 0 },
    })
    const note = await app.inject({
      method: 'POST', url: '/api/v1/notes',
      headers: { authorization: `Bearer ${apiToken}`, 'idempotency-key': 'sync-without-compute' },
      payload: { text: 'Editing still works' },
    })
    expect(note.statusCode).toBe(201)
  })

  it('publishes server configuration, enrolls credentials, and manages a manual run without exposing secrets', async () => {
    const { app, apiToken, deviceToken, outlineId, inboxId } = await testServer()
    const headers = { authorization: `Bearer ${deviceToken}` }
    const configuration = {
      version: 1, revision: 1,
      agents: [{ id: 'agent', name: 'Agent', description: 'Researcher', systemPrompt: 'Research.', modelId: 'gpt-5', toolIds: ['web_read'] }],
      skills: [{ id: 'research', label: 'research', description: 'Research', systemPrompt: 'Document.', agentId: 'agent', requiredToolIds: ['web_read'] }],
      customTools: [], globallyEnabledToolIds: ['web_read'],
    }
    const published = await app.inject({
      method: 'PUT', url: `/api/v1/outlines/${outlineId}/agent-configuration`, headers,
      payload: { baseRevision: 0, configuration },
    })
    expect(published.statusCode).toBe(200)
    expect((await app.inject({
      method: 'PUT', url: `/api/v1/outlines/${outlineId}/agent-configuration`,
      headers: { authorization: `Bearer ${apiToken}` }, payload: { baseRevision: 0, configuration },
    })).statusCode).toBe(403)

    const enrolled = await app.inject({
      method: 'POST', url: `/api/v1/outlines/${outlineId}/agent-credentials/api-key`, headers,
      payload: { provider: 'openai', apiKey: 'sk-a-very-long-secret-api-key' },
    })
    expect(enrolled.statusCode).toBe(201)
    expect(enrolled.body).not.toContain('very-long-secret')
    const credentialRef = enrolled.json().id
    const compute = await app.inject({
      method: 'PUT', url: `/api/v1/outlines/${outlineId}/compute-profile`, headers,
      payload: { baseRevision: 0, profile: { version: 1, revision: 1, provider: 'openai', modelId: 'gpt-5', credentialRef } },
    })
    expect(compute.statusCode).toBe(200)

    const admitted = await app.inject({
      method: 'POST', url: `/api/v1/outlines/${outlineId}/agent-runs`, headers,
      payload: { sourceNodeId: inboxId, targetParentId: inboxId, skillId: 'research', prompt: 'Research this.', configurationRevision: 1, credentialRef },
    })
    expect(admitted.statusCode).toBe(202)
    expect(admitted.json()).toMatchObject({ status: 'queued' })
    const runId = admitted.json().runId
    const detail = await app.inject({ method: 'GET', url: `/api/v1/outlines/${outlineId}/agent-runs/${runId}`, headers })
    expect(detail.json()).toMatchObject({ id: runId, skillId: 'research', status: 'queued' })
    const cancelled = await app.inject({ method: 'POST', url: `/api/v1/outlines/${outlineId}/agent-runs/${runId}/cancel`, headers })
    expect(cancelled.json()).toMatchObject({ runId, status: 'cancelled' })
    const retry = await app.inject({ method: 'POST', url: `/api/v1/outlines/${outlineId}/agent-runs/${runId}/retry`, headers })
    expect(retry.json()).toMatchObject({ retryOfRunId: runId, status: 'queued' })

    const intent = {
      version: 2, invocationId: 'invocation-stable', sourceNodeId: inboxId,
      skillId: 'research', prompt: 'Use canonical context.', acknowledgedOutlineRevision: 0,
    }
    const firstIntent = await app.inject({
      method: 'POST', url: `/api/v1/outlines/${outlineId}/agent-runs`,
      headers, payload: intent,
    })
    const replayedIntent = await app.inject({
      method: 'POST', url: `/api/v1/outlines/${outlineId}/agent-runs`,
      headers, payload: intent,
    })
    expect(replayedIntent.json().runId).toBe(firstIntent.json().runId)
    const changedIntent = await app.inject({
      method: 'POST', url: `/api/v1/outlines/${outlineId}/agent-runs`,
      headers, payload: { ...intent, prompt: 'Different.' },
    })
    expect(changedIntent.statusCode).toBe(409)

    const missingSource = await app.inject({
      method: 'POST', url: `/api/v1/outlines/${outlineId}/agent-runs`,
      headers: { ...headers, 'idempotency-key': 'missing-source' },
      payload: { ...intent, invocationId: 'missing-source', sourceNodeId: 'note_missing' },
    })
    expect(missingSource.statusCode).toBe(409)
    expect(missingSource.json().error.code).toBe('source_missing')

    const extensionConfiguration = {
      version: 3 as const, revision: 2, agents: [],
      skills: [{
        id: 'research', label: 'research', description: 'Retained generic skill.', execution: 'extension' as const,
        executor: { extensionId: 'dev.example.notes', executorId: 'summarize' },
        configuration: { arbitrary: { retained: true } },
      }],
      customTools: [], globallyEnabledToolIds: [],
    }
    expect((await app.inject({
      method: 'PUT', url: `/api/v1/outlines/${outlineId}/agent-configuration`, headers,
      payload: { baseRevision: 1, configuration: extensionConfiguration },
    })).statusCode).toBe(200)
    await app.inject({
      method: 'DELETE', url: `/api/v1/outlines/${outlineId}/agent-credentials/${credentialRef}`, headers,
    })
    const unavailableRetry = await app.inject({
      method: 'POST', url: `/api/v1/outlines/${outlineId}/agent-runs/${runId}/retry`, headers,
    })
    expect(unavailableRetry.statusCode).toBe(422)
    expect(unavailableRetry.json().error).toMatchObject({
      code: 'capability_unavailable', recoveryAction: 'run_locally',
    })
  })

  it('uses the canonical outline when the in-memory search cache is missing a source', async () => {
    const { repository, deviceToken, outlineId, inboxId } = await testServer()
    const principal = requireBoundOutline(await repository.authenticate(deviceToken, 'agents:execute'))
    ;(repository as unknown as { notes: Map<string, unknown> }).notes.delete(inboxId)
    await expect(repository.runAdmissionContext(principal, inboxId, inboxId)).resolves.toMatchObject({ sourceText: 'Inbox' })
    expect(await repository.currentRevision(outlineId)).toBe(0)
  })

  it('preserves desktop configuration for skills this server cannot execute yet', async () => {
    const { app, deviceToken, outlineId } = await testServer()
    const configuration = {
      version: 1, revision: 1,
      agents: [{
        id: 'agent', name: 'Agent', description: 'Desktop agent', systemPrompt: 'Help.',
        modelId: 'gpt-5', toolIds: ['web_read', 'generate_image'],
      }],
      skills: [{
        id: 'image', label: 'image', description: 'Make an image', systemPrompt: 'Create it.',
        agentId: 'agent', requiredToolIds: ['generate_image'],
      }],
      customTools: [], globallyEnabledToolIds: ['web_read', 'generate_image'],
    }

    const published = await app.inject({
      method: 'PUT', url: `/api/v1/outlines/${outlineId}/agent-configuration`,
      headers: { authorization: `Bearer ${deviceToken}` },
      payload: { baseRevision: 0, configuration },
    })

    expect(published.statusCode).toBe(200)
    expect(published.json().configuration).toEqual({
      ...configuration, version: 3,
      agents: configuration.agents.map(({ modelId: _modelId, ...agent }) => agent),
      skills: configuration.skills.map((skill) => ({ ...skill, execution: 'llm' })),
    })
  })

  it('retains generic extension configuration but rejects server execution before compute admission', async () => {
    const { app, repository, deviceToken, outlineId, inboxId } = await testServer()
    const configuration = {
      version: 3 as const,
      revision: 1,
      agents: [],
      skills: [{
        id: 'label-notes', label: 'label-notes', description: 'Label notes', execution: 'extension' as const,
        executor: { extensionId: 'dev.example.notes', executorId: 'label_notes' },
        configuration: { prefix: 'Match' },
      }],
      customTools: [],
      globallyEnabledToolIds: [],
    }
    const headers = { authorization: `Bearer ${deviceToken}` }
    const published = await app.inject({
      method: 'PUT', url: `/api/v1/outlines/${outlineId}/agent-configuration`, headers,
      payload: { baseRevision: 0, configuration },
    })
    expect(published.statusCode).toBe(200)
    expect(published.json().configuration.skills[0]).toEqual(configuration.skills[0])

    for (const forbidden of [
      { apiKey: 'synthetic-secret' },
      { nested: { canonicalPath: '/tmp/local-extension' } },
      { nested: { trustStatus: 'trusted' } },
    ]) {
      const rejected = await app.inject({
        method: 'PUT', url: `/api/v1/outlines/${outlineId}/agent-configuration`, headers,
        payload: {
          baseRevision: 1,
          configuration: {
            ...configuration, revision: 2,
            skills: [{ ...configuration.skills[0]!, configuration: forbidden }],
          },
        },
      })
      expect(rejected.statusCode).toBe(400)
    }

    const admission = await app.inject({
      method: 'POST', url: `/api/v1/outlines/${outlineId}/agent-runs`, headers,
      payload: {
        version: 2, invocationId: 'extension-server', sourceNodeId: inboxId,
        skillId: 'label-notes', prompt: 'Run.', acknowledgedOutlineRevision: 0,
      },
    })
    expect(admission.statusCode).toBe(422)
    expect(admission.json().error).toMatchObject({
      code: 'capability_unavailable', recoveryAction: 'run_locally',
    })
    expect(admission.json().error.message).toMatch(/no desktop fallback/i)
    expect(await repository.agentStore.listRuns(outlineId, 10)).toEqual([])
  })

  it('imports a desktop ChatGPT credential without returning its tokens', async () => {
    const { app, deviceToken, outlineId } = await testServer()
    const imported = await app.inject({
      method: 'POST', url: `/api/v1/outlines/${outlineId}/agent-credentials/import`,
      headers: { authorization: `Bearer ${deviceToken}` },
      payload: {
        provider: 'openai-codex', accessToken: 'access-token-that-is-long-enough',
        refreshToken: 'refresh-token-that-is-long-enough', accountId: 'account-1',
        expiresAt: '2026-09-14T08:00:00.000Z',
      },
    })

    expect(imported.statusCode).toBe(201)
    expect(imported.json()).toMatchObject({ provider: 'openai-codex', status: 'connected' })
    expect(imported.body).not.toContain('access-token')
    expect(imported.body).not.toContain('refresh-token')
  })

  it.each([
    ['GET', '/api/v1/outlines/outline_test/checkpoint'],
    ['GET', '/api/v1/outlines/outline_test/events?afterRevision=0'],
    ['GET', '/api/v1/outlines/outline_test/agent-configuration'],
  ])('refuses %s %s while the outline is seeding', async (method, url) => {
    const { app, deviceToken } = await testServer({ seed: false })
    const response = await app.inject({
      method: method as 'GET', url, headers: { authorization: `Bearer ${deviceToken}` },
    })
    expect(response.statusCode).toBe(409)
    expect(response.json().error.message).toMatch(/not been seeded/i)
  })

  it('refuses note capture while the outline is seeding', async () => {
    const { app, apiToken } = await testServer({ seed: false })
    const response = await app.inject({
      method: 'POST', url: '/api/v1/notes',
      headers: { authorization: `Bearer ${apiToken}`, 'idempotency-key': 'seed-1' },
      payload: { text: 'hello' },
    })
    expect(response.statusCode).toBe(409)
  })

  it('claims and seeds a blank server over HTTP', async () => {
    const repository = new InMemoryServerRepository({ instanceId: 'instance-blank' })
    const bootstrap = await repository.bootstrapOwner('owner@test.invalid')
    const assetRoot = await mkdtemp(join(tmpdir(), 'forage-app-assets-'))
    assetRoots.push(assetRoot)
    const app = buildServer({
      repository, assetStorage: new FileSystemAssetStorage(assetRoot), logger: false,
    })
    servers.push(app)
    const headers = { authorization: `Bearer ${bootstrap.deviceToken}` }

    const claimed = await app.inject({
      method: 'POST', url: '/api/v1/outlines', headers,
      payload: { outlineId: 'outline_http', name: 'Notes' },
    })
    expect(claimed.statusCode).toBe(201)
    expect(claimed.json()).toEqual({ outlineId: 'outline_http', state: 'seeding' })

    const seeded = await app.inject({
      method: 'PUT', url: '/api/v1/outlines/outline_http/seed', headers,
      payload: { state: seedDocumentState({ inbox: 'note_inbox', daily: 'note_daily', bullet: 'note_bullet' }) },
    })
    expect(seeded.statusCode).toBe(200)
    expect(seeded.json()).toMatchObject({ outlineId: 'outline_http', revision: 0 })

    const checkpoint = await app.inject({
      method: 'GET', url: '/api/v1/outlines/outline_http/checkpoint', headers,
    })
    expect(checkpoint.statusCode).toBe(200)
  })

  it('tells a second device which outline its token opens', async () => {
    const { app, deviceToken, apiToken } = await testServer()
    const headers = { authorization: `Bearer ${deviceToken}` }
    const claimed = await app.inject({
      method: 'POST', url: '/api/v1/outlines', headers, payload: { outlineId: 'outline_second_device', name: 'Notes' },
    })
    expect(claimed.json().error.code).toBe('outline_already_seeded')

    const bound = await app.inject({ method: 'GET', url: '/api/v1/outlines', headers })
    expect(bound.statusCode).toBe(200)
    expect(bound.json()).toEqual({ outlineId: 'outline_test', state: 'ready' })

    const capture = await app.inject({ method: 'GET', url: '/api/v1/outlines', headers: { authorization: `Bearer ${apiToken}` } })
    expect(capture.statusCode).toBe(403)
    expect((await app.inject({ method: 'GET', url: '/api/v1/outlines' })).statusCode).toBe(401)
  })

  it('keeps an Inbox capture, queues its classification, and admits nothing when the dispatcher keeps failing', async () => {
    const failures: unknown[] = []
    const repository = new InMemoryServerRepository({
      instanceId: 'dispatcher-failure', credentialAvailable: async () => true, agentMaxAttempts: 2,
    })
    const bootstrap = await repository.bootstrapOwner('dispatcher@test.invalid')
    const outlineId = 'outline_dispatcher'
    await repository.claimOutline(await repository.authenticate(bootstrap.deviceToken, 'sync'), { outlineId, name: 'Notes' })
    await repository.seedOutline(
      requireBoundOutline(await repository.authenticate(bootstrap.deviceToken, 'sync')),
      seedDocumentState({ inbox: 'note_inbox', daily: 'note_daily', bullet: 'note_bullet' }),
    )
    await repository.agentStore.publishConfiguration(outlineId, 0, {
      version: 1, revision: 1,
      agents: [{ id: 'agent', name: 'Agent', description: 'Agent', systemPrompt: 'Work.', modelId: 'gpt-5', toolIds: [], credentialRef: 'credential-1' }],
      skills: [{ id: 'research', label: 'research', description: 'Research', systemPrompt: 'Research.', agentId: 'agent', requiredToolIds: [] }],
      customTools: [], globallyEnabledToolIds: [],
    })
    await repository.agentStore.publishComputeProfile(outlineId, 0, {
      version: 1, revision: 1, provider: 'openai', modelId: 'gpt-5', credentialRef: 'credential-1',
    })
    await repository.agentStore.publishAutomation(outlineId, 0, {
      version: 1, revision: 1, enabled: true, policies: [{
        id: 'dispatch', name: 'Dispatch', enabled: true, priority: 1, match: { urlTypes: ['webpage'] },
        skillIds: ['research'], dispatcher: { enabled: true, agentId: 'agent', allowedSkillIds: ['research'] },
      }],
    })
    const principal = requireBoundOutline(await repository.authenticate(bootstrap.apiToken, 'notes:create'))
    const created = await repository.createNote(principal, 'capture', { text: 'https://example.com/post' })
    expect(created.replayed).toBe(false)
    expect(await repository.currentRevision(outlineId)).toBe(created.response.revision)
    // The capture called no dispatcher; it only queued the job.
    expect(failures).toHaveLength(0)
    expect(await repository.agentStore.classification(outlineId, created.response.noteId)).toMatchObject({ status: 'queued' })

    const classifier = new CaptureClassifier({
      store: repository.agentStore, classifyFailure: classifyRunFailure, maxBackoffMs: 0,
      dispatcherForAgent: async () => { throw new Error('provider unavailable') },
      onError: (error) => failures.push(error),
    })
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const job = await repository.agentStore.claimNextClassification('worker', new Date(Date.now() + 60_000), 30_000)
      if (job) await classifier.execute(job)
    }
    // Bounded: two attempts, then the job ends as failed with its reason, and no run exists.
    expect(failures).toHaveLength(2)
    expect(await repository.agentStore.classification(outlineId, created.response.noteId))
      .toMatchObject({ status: 'failed', attemptCount: 2, errorCode: 'dependency_unavailable', errorDetail: 'provider unavailable' })
    expect(await repository.agentStore.listRuns(outlineId, 10)).toEqual([])
    expect(await repository.currentRevision(outlineId)).toBe(created.response.revision)
  })

  it('atomically admits de-duplicated automation only for new canonical Inbox captures', async () => {
    const repository = new InMemoryServerRepository({
      instanceId: 'automation', supportedAgentToolIds: ['youtube_transcript'], credentialAvailable: async () => true,
    })
    const bootstrap = await repository.bootstrapOwner('automation@test.invalid')
    const outlineId = 'outline_automation'
    await repository.claimOutline(await repository.authenticate(bootstrap.deviceToken, 'sync'), {
      outlineId, name: 'Notes',
    })
    await repository.seedOutline(
      requireBoundOutline(await repository.authenticate(bootstrap.deviceToken, 'sync')),
      seedDocumentState({ inbox: 'note_inbox', daily: 'note_daily', bullet: 'note_bullet' }),
    )
    const configuration = {
      version: 1 as const, revision: 1,
      agents: [{ id: 'agent', name: 'Agent', description: 'Agent', systemPrompt: 'Work.', modelId: 'gpt-5', toolIds: ['youtube_transcript'], credentialRef: 'credential-1' }],
      skills: [{ id: 'summarize', label: 'summarize', description: 'Summarize', systemPrompt: 'Summarize.', agentId: 'agent', requiredToolIds: ['youtube_transcript'] }],
      customTools: [], globallyEnabledToolIds: ['youtube_transcript'],
    }
    await repository.agentStore.publishConfiguration(outlineId, 0, configuration)
    await repository.agentStore.publishComputeProfile(outlineId, 0, {
      version: 1, revision: 1, provider: 'openai', modelId: 'gpt-5', credentialRef: 'credential-1',
    })
    await repository.agentStore.publishAutomation(outlineId, 0, {
      version: 1, revision: 1, enabled: true, policies: [
        { id: 'high', name: 'YouTube', enabled: true, priority: 2, match: { urlTypes: ['youtube'] }, skillIds: ['summarize'], dispatcher: { enabled: false, allowedSkillIds: [] } },
        { id: 'duplicate', name: 'Duplicate', enabled: true, priority: 1, match: { urlHosts: ['www.youtube.com'] }, skillIds: ['summarize'], dispatcher: { enabled: false, allowedSkillIds: [] } },
      ],
    })
    const principal = requireBoundOutline(await repository.authenticate(bootstrap.apiToken, 'notes:create'))
    const first = await repository.createNote(principal, 'capture', { text: 'https://youtu.be/dQw4w9WgXcQ', source: { kind: 'share' } })
    await repository.createNote(principal, 'capture', { text: 'https://youtu.be/dQw4w9WgXcQ', source: { kind: 'share' } })
    const runs = await repository.agentStore.listRuns(outlineId, 10)
    expect(runs).toHaveLength(1)
    expect(runs[0]).toMatchObject({ trigger: 'inbox_automation', skillId: 'summarize', policyId: 'high' })
    expect(runs[0]?.input.target.parentId).toBe(first.response.noteId)

    const current = (await repository.agentStore.currentConfiguration(outlineId))!.configuration
    await repository.agentStore.publishConfiguration(outlineId, 1, {
      ...current,
      revision: 2,
      skills: [...current.skills, {
        id: 'local-label', label: 'local-label', description: 'Local-only generic executor.',
        execution: 'extension', executor: { extensionId: 'dev.example.notes', executorId: 'label' },
        configuration: { retained: true },
      }],
    })
    await repository.agentStore.publishAutomation(outlineId, 1, {
      version: 1, revision: 2, enabled: true, policies: [{
        id: 'high', name: 'YouTube', enabled: true, priority: 2, match: { urlTypes: ['youtube'] },
        skillIds: ['summarize', 'local-label'], dispatcher: { enabled: false, allowedSkillIds: [] },
      }],
    })
    await repository.createNote(principal, 'capture-with-local-skill', { text: 'https://youtu.be/second', source: { kind: 'share' } })
    const afterLocalOnlyMatch = await repository.agentStore.listRuns(outlineId, 10)
    expect(afterLocalOnlyMatch).toHaveLength(2)
    expect(afterLocalOnlyMatch.every((run) => run.skillId === 'summarize')).toBe(true)
  })

  it('admits only the first matching site rule for subdomain captures', async () => {
    const repository = new InMemoryServerRepository({
      instanceId: 'site-rules', supportedAgentToolIds: [], credentialAvailable: async () => true,
    })
    const bootstrap = await repository.bootstrapOwner('sites@test.invalid')
    const outlineId = 'outline_sites'
    await repository.claimOutline(await repository.authenticate(bootstrap.deviceToken, 'sync'), { outlineId, name: 'Notes' })
    await repository.seedOutline(
      requireBoundOutline(await repository.authenticate(bootstrap.deviceToken, 'sync')),
      seedDocumentState({ inbox: 'note_inbox', daily: 'note_daily', bullet: 'note_bullet' }),
    )
    const skill = (id: string) => ({ id, label: id, description: id, systemPrompt: id, agentId: 'agent', requiredToolIds: [] })
    await repository.agentStore.publishConfiguration(outlineId, 0, {
      version: 1 as const, revision: 1,
      agents: [{ id: 'agent', name: 'Agent', description: 'Agent', systemPrompt: 'Work.', modelId: 'gpt-5', toolIds: [], credentialRef: 'credential-1' }],
      skills: [skill('document-repo'), skill('research')],
      customTools: [], globallyEnabledToolIds: [],
    })
    await repository.agentStore.publishComputeProfile(outlineId, 0, {
      version: 1, revision: 1, provider: 'openai', modelId: 'gpt-5', credentialRef: 'credential-1',
    })
    await repository.agentStore.publishAutomation(outlineId, 0, {
      version: 1, revision: 1, enabled: true, policies: [
        { id: 'github', name: 'GitHub', enabled: true, priority: 2, match: { urlHosts: ['github.com'] }, skillIds: ['document-repo'], dispatcher: { enabled: false, allowedSkillIds: [] } },
        { id: 'any', name: 'Any link', enabled: true, priority: 1, match: { urlTypes: ['youtube', 'x', 'webpage'] }, skillIds: ['research'], dispatcher: { enabled: false, allowedSkillIds: [] } },
      ],
    })
    const principal = requireBoundOutline(await repository.authenticate(bootstrap.apiToken, 'notes:create'))
    const gist = await repository.createNote(principal, 'gist', { text: 'https://gist.github.com/someone/abc', source: { kind: 'share' } })
    const article = await repository.createNote(principal, 'article', { text: 'https://example.com/post', source: { kind: 'share' } })

    const runs = await repository.agentStore.listRuns(outlineId, 10)
    expect(runs.map((run) => [run.input.target.parentId, run.skillId, run.policyId]).sort()).toEqual([
      [article.response.noteId, 'research', 'any'],
      [gist.response.noteId, 'document-repo', 'github'],
    ].sort())
  })

  it('returns rebase_required for a stale push without advancing the outline revision', async () => {
    const { app, apiToken, deviceToken, outlineId } = await testServer()
    await app.inject({
      method: 'POST', url: '/api/v1/notes',
      headers: { authorization: `Bearer ${apiToken}`, 'idempotency-key': 'capture-1' },
      payload: { text: 'Remote event' },
    })
    const stale = await app.inject({
      method: 'POST', url: `/api/v1/outlines/${outlineId}/events`,
      headers: { authorization: `Bearer ${deviceToken}` },
      payload: { baseRevision: 0, events: [] },
    })
    expect(stale.statusCode).toBe(409)
    expect(stale.json()).toEqual({ status: 'rebase_required', currentRevision: 1, pullAfterRevision: 0 })
  })

  it('uploads, deduplicates, and downloads an authenticated verified asset', async () => {
    const { app, deviceToken } = await testServer()
    const bytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3])
    const metadata = await verifyAssetBytes(bytes, 'image/png')
    const headers = { authorization: `Bearer ${deviceToken}` }
    const initiated = await app.inject({ method: 'POST', url: '/api/v1/assets/initiate', headers, payload: metadata })
    expect(initiated.json().status).toBe('upload_required')
    const completed = await app.inject({
      method: 'POST', url: `/api/v1/assets/${metadata.assetId}/complete`, headers,
      payload: { mediaType: metadata.mediaType, byteSize: metadata.byteSize, bytesBase64: bytes.toString('base64') },
    })
    expect(completed.statusCode).toBe(200)
    expect(completed.json().status).toBe('complete')
    const deduplicated = await app.inject({ method: 'POST', url: '/api/v1/assets/initiate', headers, payload: metadata })
    expect(deduplicated.json().status).toBe('complete')
    const downloaded = await app.inject({ method: 'GET', url: `/api/v1/assets/${metadata.assetId}`, headers })
    expect(Buffer.from(downloaded.json().bytesBase64, 'base64')).toEqual(bytes)
  })

  it('keeps interrupted uploads incomplete and rejects forged completion bytes', async () => {
    const { app, deviceToken } = await testServer()
    const bytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3])
    const metadata = await verifyAssetBytes(bytes, 'image/png')
    const headers = { authorization: `Bearer ${deviceToken}` }
    await app.inject({ method: 'POST', url: '/api/v1/assets/initiate', headers, payload: metadata })
    const retry = await app.inject({ method: 'POST', url: '/api/v1/assets/initiate', headers, payload: metadata })
    expect(retry.json().status).toBe('upload_required')
    const forged = await app.inject({
      method: 'POST', url: `/api/v1/assets/${metadata.assetId}/complete`, headers,
      payload: { mediaType: metadata.mediaType, byteSize: metadata.byteSize, bytesBase64: Buffer.from('forged').toString('base64') },
    })
    expect(forged.statusCode).toBe(400)
    expect((await app.inject({ method: 'GET', url: `/api/v1/assets/${metadata.assetId}`, headers })).statusCode).toBe(403)
  })

  it('validates note parents and rejects rich or oversized external input', async () => {
    const { app, apiToken } = await testServer()
    const headers = { authorization: `Bearer ${apiToken}`, 'idempotency-key': 'invalid' }
    expect((await app.inject({ method: 'POST', url: '/api/v1/notes', headers, payload: { text: 'x', parentId: 'missing' } })).statusCode).toBe(409)
    expect((await app.inject({ method: 'POST', url: '/api/v1/notes', headers: { ...headers, 'idempotency-key': 'html' }, payload: { text: 'x', html: '<b>x</b>' } })).statusCode).toBe(400)
    expect((await app.inject({ method: 'POST', url: '/api/v1/notes', headers: { ...headers, 'idempotency-key': 'nested' }, payload: { text: 'x', children: [{ text: 'y' }] } })).statusCode).toBe(400)
    expect((await app.inject({ method: 'POST', url: '/api/v1/notes', headers: { ...headers, 'idempotency-key': 'large' }, payload: { text: 'x'.repeat(100_001) } })).statusCode).toBe(400)
  })

  it('paginates pulls and refuses an event referencing an unknown asset atomically', async () => {
    const { app, apiToken, deviceToken, outlineId, ownerId } = await testServer()
    for (let index = 0; index < 2; index += 1) {
      await app.inject({ method: 'POST', url: '/api/v1/notes',
        headers: { authorization: `Bearer ${apiToken}`, 'idempotency-key': `page-${index}` },
        payload: { text: `note ${index}` },
      })
    }
    const page = await app.inject({ method: 'GET', url: `/api/v1/outlines/${outlineId}/events?afterRevision=0&limit=1`, headers: { authorization: `Bearer ${deviceToken}` } })
    expect(page.json()).toMatchObject({ currentRevision: 2, nextAfterRevision: 1 })
    const event = {
      id: 'event-asset', outlineId, actorId: ownerId, deviceId: 'device-test',
      type: 'asset.reference_added', eventVersion: 1, documentVersion: 1, schemaEpoch: 1,
      baseRevision: 2, origin: 'desktop', occurredAt: '2026-08-30T12:00:00.000Z',
      payload: { assetId: '0'.repeat(64), alt: 'missing' },
    }
    const rejected = await app.inject({ method: 'POST', url: `/api/v1/outlines/${outlineId}/events`, headers: { authorization: `Bearer ${deviceToken}` }, payload: { baseRevision: 2, events: [event] } })
    expect(rejected.statusCode).toBe(409)
    const status = await app.inject({ method: 'GET', url: `/api/v1/outlines/${outlineId}/events?afterRevision=2&limit=1`, headers: { authorization: `Bearer ${deviceToken}` } })
    expect(status.json().currentRevision).toBe(2)
  })
})
