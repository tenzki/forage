import { describe, expect, it, vi } from 'vitest'
import type { PortableAgentConfiguration } from '@forage/agent-contracts'
import type { CredentialMetadata } from '@forage/protocol'
import { buildServerAgentConfiguration } from '../../agent/serverConfiguration'
import { confirmedConfigurationMirror, type ConfigurationMirror } from '../../agent/configurationMirror'
import type { ServerProvisioningState } from '../../agent/serverProvisioning'
import { NativeCommandError } from '../../native/invoke'
import {
  ServerProvisioningController,
  type ServerProvisioningDependencies,
} from './ServerProvisioningController'

const connection = { origin: 'https://forage.example', instanceId: 'server-1', outlineId: 'outline-1' }
const credential = {
  id: 'credential-1', provider: 'openai', status: 'connected',
  createdAt: '2026-09-02T10:00:00.000Z', updatedAt: '2026-09-02T10:00:00.000Z',
} as CredentialMetadata
const agent = { id: 'general', name: 'General', description: 'Agent', systemPrompt: 'Help.', toolIds: [] }
const localConfiguration = { agents: [agent], skills: [], customTools: [], enabledToolIds: [], modelId: 'gpt-5.5' }
const notPublished = () => new NativeCommandError('server_rejected', 'No configuration has been published.', 'configuration_not_published')

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((accept, refuse) => { resolve = accept; reject = refuse })
  return { promise, resolve, reject }
}

/** A server with nothing enrolled or published; each test changes what it needs. */
function setup(options: { enrolled?: boolean; published?: PortableAgentConfiguration } = {}) {
  const server = {
    enrolled: options.enrolled ?? false,
    mode: (options.enrolled ? 'server' : 'local') as 'local' | 'server',
    configuration: options.published ?? null as PortableAgentConfiguration | null,
    compute: null as { version: 1; revision: number; provider: string; modelId: string; credentialRef: string } | null,
    provisioning: null as ServerProvisioningState | null,
    mirror: null as ConfigurationMirror | null,
  }
  const dependencies = {
    connection: {
      storageMode: vi.fn(async () => server.mode),
      info: vi.fn(async () => server.enrolled ? connection : null),
      enroll: vi.fn(async () => { server.enrolled = true }),
      setStorageMode: vi.fn(async (mode: 'local' | 'server') => { server.mode = mode }),
      test: vi.fn(async () => undefined),
      disconnect: vi.fn(async () => { server.enrolled = false }),
    },
    transport: {
      configuration: vi.fn(async () => {
        if (!server.configuration) throw notPublished()
        return { configuration: server.configuration, publishedAt: '' }
      }),
      publishConfiguration: vi.fn(async (request: unknown) => {
        server.configuration = (request as { configuration: PortableAgentConfiguration }).configuration
        return { configuration: server.configuration, publishedAt: '' }
      }),
      computeProfile: vi.fn(async () => {
        if (!server.compute) throw new Error('compute_unavailable')
        return { profile: server.compute, credentialStatus: 'connected', updatedAt: '' }
      }),
      publishComputeProfile: vi.fn(async (request: unknown) => {
        server.compute = (request as { profile: NonNullable<typeof server.compute> }).profile
        return { profile: server.compute, credentialStatus: 'connected', updatedAt: '' }
      }),
      credential: vi.fn(async () => credential),
      readiness: vi.fn(async () => { throw new Error('unavailable') }),
      enrollApiKey: vi.fn(async () => credential),
      startDeviceAuthorization: vi.fn(async () => ({ authorizationId: 'authorization-1', verificationUri: 'https://auth.example/device', userCode: 'ABCD-1234' })),
      pollDeviceAuthorization: vi.fn(async () => ({ state: 'pending' })),
    },
    provisioning: {
      load: vi.fn(async () => server.provisioning),
      start: vi.fn(async (instanceId: string, outlineId: string) => {
        server.provisioning = { version: 1, instanceId, outlineId, completed: {}, computeSkipped: false }
        return server.provisioning
      }),
      complete: vi.fn(async (state: ServerProvisioningState, step: string) => {
        server.provisioning = { ...state, completed: { ...state.completed, [step]: 'done' } }
        return server.provisioning
      }),
      skipCompute: vi.fn(async (state: ServerProvisioningState) => {
        server.provisioning = { ...state, computeSkipped: true }
        return server.provisioning
      }),
    },
    mirror: {
      load: vi.fn(async () => server.mirror),
      save: vi.fn(async (mirror: ConfigurationMirror) => { server.mirror = mirror }),
    },
    localConfiguration: vi.fn(() => localConfiguration),
    replaceLocalConfiguration: vi.fn(async () => undefined),
    acceptPublishedConfiguration: vi.fn(),
    adoptOutline: vi.fn(async (_onProgress: (progress: { phase: string; assetCount: number }) => void) => ({ assetCount: 2 })),
    localOutlineId: vi.fn(async () => 'outline-1'),
    loadServerOutline: vi.fn(async () => undefined),
    rememberedRuns: vi.fn((): Array<{ status: string }> => []),
    openUrl: vi.fn(async () => undefined),
    environmentChanged: vi.fn(),
  }
  const controller = new ServerProvisioningController(dependencies as unknown as ServerProvisioningDependencies)
  return { controller, dependencies, server }
}

async function enrolledAtCopyStep(options: Parameters<typeof setup>[0] = {}) {
  const context = setup(options)
  await context.controller.load()
  context.controller.selectMode('server')
  context.controller.setOrigin(' https://forage.example ')
  context.controller.setDeviceToken(' device-token ')
  await context.controller.enrollServer()
  return context
}

describe('server provisioning controller', () => {
  it('loads a local workspace without a wizard', async () => {
    const { controller, dependencies } = setup()
    expect(controller.getState().connectionState).toBe('loading')
    await controller.load()
    expect(controller.getState()).toMatchObject({ connectionState: 'loaded', mode: 'local', wizardActive: false, connection: null })
    expect(dependencies.transport.configuration).not.toHaveBeenCalled()
  })

  it('reports an unreadable connection without exposing the failure, and recovers on retry', async () => {
    const { controller, dependencies } = setup()
    dependencies.connection.info.mockRejectedValueOnce(new Error('secret native failure'))
    await controller.load()
    expect(controller.getState().connectionState).toBe('unavailable')
    expect(controller.getState().status).toMatch(/Execution location has not changed/)
    expect(controller.getState().status).not.toContain('secret')
    await controller.load()
    expect(controller.getState().connectionState).toBe('loaded')
  })

  it('treats server mode without a connection as unavailable', async () => {
    const { controller, server } = setup()
    server.mode = 'server'
    await controller.load()
    expect(controller.getState().connectionState).toBe('unavailable')
  })

  it('starts and cancels the wizard', async () => {
    const { controller } = setup()
    await controller.load()
    controller.selectMode('server')
    expect(controller.getState()).toMatchObject({ mode: 'server', wizardActive: true, step: 'connect' })
    controller.setDeviceToken('device-token')
    controller.selectMode('local')
    expect(controller.getState()).toMatchObject({ mode: 'local', wizardActive: false, step: 'connect', deviceToken: '' })
  })

  it('enrolls with trimmed input, records progress and moves to the copy step', async () => {
    const { controller, dependencies, server } = await enrolledAtCopyStep()
    expect(dependencies.connection.enroll).toHaveBeenCalledWith('https://forage.example', 'device-token')
    expect(controller.getState()).toMatchObject({ connection, step: 'copy', deviceToken: '', busy: false, status: null })
    expect(server.provisioning?.completed.connection).toBeTruthy()
  })

  it('stays on the connect step and shows the reason when enrollment fails', async () => {
    const { controller, dependencies } = setup()
    await controller.load()
    controller.selectMode('server')
    controller.setDeviceToken('device-token')
    dependencies.connection.enroll.mockRejectedValueOnce(new Error('Device token rejected.'))
    await controller.enrollServer()
    expect(controller.getState()).toMatchObject({ step: 'connect', status: 'Device token rejected.', busy: false, connection: null, deviceToken: 'device-token' })
  })

  it('copies the outline, publishes configuration, switches storage and moves to verify', async () => {
    const { controller, dependencies, server } = await enrolledAtCopyStep()
    const seen: Array<string | null> = []
    controller.subscribe(() => seen.push(controller.getState().status))
    dependencies.adoptOutline.mockImplementationOnce(async (onProgress: (progress: { phase: string; assetCount: number }) => void) => {
      onProgress({ phase: 'replaying', assetCount: 0 })
      onProgress({ phase: 'seeding', assetCount: 2 })
      return { assetCount: 2 }
    })
    await controller.copyOutline()
    expect(seen).toContain('Reading the local outline…')
    expect(seen).toContain('Uploading 2 image(s), then the outline…')
    expect(dependencies.transport.publishConfiguration).toHaveBeenCalledWith({
      baseRevision: 0, configuration: buildServerAgentConfiguration(localConfiguration, 1),
    })
    expect(dependencies.acceptPublishedConfiguration).toHaveBeenCalledWith(server.configuration)
    expect(server.mirror?.serverRevision).toBe(1)
    expect(Object.keys(server.provisioning!.completed)).toEqual(['connection', 'outline', 'synchronization', 'configuration', 'mirror'])
    expect(dependencies.connection.setStorageMode).toHaveBeenCalledWith('server')
    expect(dependencies.environmentChanged).toHaveBeenCalledOnce()
    expect(controller.getState()).toMatchObject({ step: 'verify', outlineCopied: true, revision: 1, busy: false })
    expect(controller.getState().status).toMatch(/Copied the outline and 2 image\(s\)/)
  })

  it('stays in local storage on the copy step when copying fails', async () => {
    const { controller, dependencies } = await enrolledAtCopyStep()
    dependencies.adoptOutline.mockRejectedValueOnce(new Error('server unavailable'))
    await controller.copyOutline()
    expect(controller.getState()).toMatchObject({ step: 'copy', status: 'server unavailable', alreadySeeded: false, busy: false })
    expect(dependencies.connection.setStorageMode).not.toHaveBeenCalled()
    expect(dependencies.environmentChanged).not.toHaveBeenCalled()
  })

  it('recognizes an already seeded server by its error code, not its message', async () => {
    const { controller, dependencies } = await enrolledAtCopyStep()
    dependencies.adoptOutline.mockRejectedValueOnce(new NativeCommandError('server_rejected', 'Refused.', 'outline_already_seeded'))
    await controller.copyOutline()
    expect(controller.getState()).toMatchObject({ alreadySeeded: true, step: 'copy', status: 'Refused.' })

    dependencies.adoptOutline.mockRejectedValueOnce(new Error('This outline has already been seeded.'))
    const other = await enrolledAtCopyStep()
    other.dependencies.adoptOutline.mockRejectedValueOnce(new Error('This outline has already been seeded.'))
    await other.controller.copyOutline()
    expect(other.controller.getState().alreadySeeded).toBe(false)
  })

  it('offers a second device the outline that the server already holds', async () => {
    const context = setup({ published: buildServerAgentConfiguration(localConfiguration, 4) })
    context.dependencies.localOutlineId.mockResolvedValue('outline-of-this-device')
    await context.controller.enrollServer()
    expect(context.controller.getState()).toMatchObject({ step: 'copy', alreadySeeded: true })
    await context.controller.useServerOutline()
    expect(context.dependencies.loadServerOutline).toHaveBeenCalledWith('outline-1')
    expect(context.dependencies.adoptOutline).not.toHaveBeenCalled()

    const reopened = setup({ enrolled: true })
    reopened.dependencies.localOutlineId.mockResolvedValue('outline-of-this-device')
    await reopened.controller.load()
    expect(reopened.controller.getState().alreadySeeded).toBe(true)
  })

  it('changes nothing on this device when the server outline cannot be loaded', async () => {
    const { controller, dependencies } = await enrolledAtCopyStep({ published: buildServerAgentConfiguration(localConfiguration, 4) })
    dependencies.loadServerOutline.mockRejectedValueOnce(new Error('server unavailable'))
    await controller.useServerOutline()
    expect(controller.getState()).toMatchObject({ step: 'copy', status: 'server unavailable' })
    expect(dependencies.replaceLocalConfiguration).not.toHaveBeenCalled()
    expect(dependencies.connection.setStorageMode).not.toHaveBeenCalled()
  })

  it('adopts the server outline and its published configuration', async () => {
    const published = buildServerAgentConfiguration(localConfiguration, 4)
    const { controller, dependencies, server } = await enrolledAtCopyStep({ published })
    await controller.useServerOutline()
    expect(dependencies.replaceLocalConfiguration).toHaveBeenCalledWith(published)
    expect(dependencies.transport.publishConfiguration).not.toHaveBeenCalled()
    expect(server.mirror?.serverRevision).toBe(4)
    expect(dependencies.connection.setStorageMode).toHaveBeenCalledWith('server')
    expect(controller.getState()).toMatchObject({ step: 'verify', revision: 4, credential: null })
  })

  it('publishes this device’s configuration when the adopted server has none', async () => {
    const { controller, dependencies } = await enrolledAtCopyStep()
    await controller.useServerOutline()
    expect(dependencies.replaceLocalConfiguration).not.toHaveBeenCalled()
    expect(dependencies.transport.publishConfiguration).toHaveBeenCalledOnce()
    expect(controller.getState()).toMatchObject({ step: 'verify', revision: 1 })
  })

  it('verifies the connection and clears verification when a later test fails', async () => {
    const { controller, dependencies } = await enrolledAtCopyStep()
    await controller.verifyServer()
    expect(controller.getState()).toMatchObject({ verified: true, status: 'Server connection verified.' })
    dependencies.connection.test.mockRejectedValueOnce(new Error('Certificate changed.'))
    await controller.verifyServer()
    expect(controller.getState()).toMatchObject({ verified: false, status: 'Certificate changed.', busy: false })
  })

  it.each([
    [new NativeCommandError('authentication_required', 'authentication_required'), /did not accept this device token/],
    [new NativeCommandError('server_rejected', 'Unavailable.', 'authorization_denied'), /cannot open the outline/],
  ])('explains a refused device token', async (refusal, explanation) => {
    const { controller, dependencies } = await enrolledAtCopyStep()
    dependencies.connection.test.mockRejectedValue(refusal)
    await controller.verifyServer()
    expect(controller.getState()).toMatchObject({ verified: false, status: expect.stringMatching(explanation) })
    await controller.testConnection()
    expect(controller.getState().status).toMatch(explanation)
  })

  it('enrolls an API key, publishes compute and closes the wizard', async () => {
    const { controller, dependencies, server } = await enrolledAtCopyStep()
    await controller.copyOutline()
    controller.goToStep('credential')
    controller.setApiKey(' sk-0123456789abcdefghij ')
    await controller.enrollApiKey()
    expect(dependencies.transport.enrollApiKey).toHaveBeenCalledWith({ provider: 'openai', apiKey: 'sk-0123456789abcdefghij' })
    expect(dependencies.transport.publishConfiguration).toHaveBeenCalledOnce()
    expect(server.compute).toMatchObject({ revision: 1, credentialRef: 'credential-1', modelId: 'gpt-5.5', provider: 'openai' })
    expect(server.provisioning?.completed.compute).toBeTruthy()
    expect(controller.getState()).toMatchObject({ wizardActive: false, apiKey: '', credential, computeCredentialRef: 'credential-1', computeRevision: 1 })
    expect(controller.getState().status).toMatch(/Server compute is ready/)
  })

  it('keeps the wizard open and offers a retry when compute cannot be published', async () => {
    const { controller, dependencies } = await enrolledAtCopyStep()
    await controller.copyOutline()
    dependencies.transport.publishComputeProfile.mockRejectedValueOnce(new Error('Revision conflict.'))
    await controller.enrollApiKey()
    expect(controller.getState()).toMatchObject({ wizardActive: true, credential, computeCredentialRef: null, status: 'Revision conflict.' })
    await controller.retryAgentSettingsSync()
    expect(controller.getState()).toMatchObject({ computeCredentialRef: 'credential-1', status: 'Server compute is ready.' })
  })

  it('walks ChatGPT sign-in from the browser prompt to a connected credential', async () => {
    const { controller, dependencies } = await enrolledAtCopyStep()
    await controller.copyOutline()
    await controller.checkChatGpt()
    expect(controller.getState().status).toBe('Start ChatGPT login first.')
    await controller.connectChatGpt()
    expect(dependencies.openUrl).toHaveBeenCalledWith('https://auth.example/device')
    expect(controller.getState()).toMatchObject({ authorizationId: 'authorization-1' })
    expect(controller.getState().status).toMatch(/ABCD-1234/)
    await controller.checkChatGpt()
    expect(controller.getState()).toMatchObject({ status: 'ChatGPT login: pending', wizardActive: true })
    dependencies.transport.pollDeviceAuthorization.mockResolvedValueOnce({ state: 'connected', credential } as never)
    await controller.checkChatGpt()
    expect(controller.getState()).toMatchObject({ wizardActive: false, credential, computeCredentialRef: 'credential-1' })
  })

  it('skips server compute and remembers the choice', async () => {
    const { controller, server } = await enrolledAtCopyStep()
    await controller.skipServerCompute()
    expect(server.provisioning?.computeSkipped).toBe(true)
    expect(controller.getState()).toMatchObject({ wizardActive: false })
    expect(controller.getState().status).toMatch(/Server agents are disabled/)
  })

  it('resumes an interrupted setup at its first incomplete step', async () => {
    const published = buildServerAgentConfiguration(localConfiguration, 2)
    const { controller, server } = setup({ enrolled: true, published })
    server.mirror = await confirmedConfigurationMirror(published)
    server.provisioning = {
      version: 1, instanceId: 'server-1', outlineId: 'outline-1', computeSkipped: false,
      completed: { connection: 'done', outline: 'done', synchronization: 'done', configuration: 'done', mirror: 'done' },
    }
    await controller.load()
    expect(controller.getState()).toMatchObject({ mode: 'server', wizardActive: true, step: 'credential', revision: 2 })
  })

  it('moves to the copy step without publishing when an enrolled server has no configuration', async () => {
    const { controller, dependencies } = setup({ enrolled: true })
    await controller.load()
    expect(controller.getState()).toMatchObject({ mode: 'server', step: 'copy', revision: 0, status: null })
    expect(dependencies.transport.publishConfiguration).not.toHaveBeenCalled()
  })

  it('publishes local changes made since the last confirmed configuration', async () => {
    const published = buildServerAgentConfiguration({ ...localConfiguration, agents: [{ ...agent, name: 'Before' }] }, 3)
    const { controller, dependencies, server } = setup({ enrolled: true, published })
    server.mirror = await confirmedConfigurationMirror(published)
    await controller.load()
    expect(dependencies.transport.publishConfiguration).toHaveBeenCalledWith(expect.objectContaining({ baseRevision: 3 }))
    expect(controller.getState()).toMatchObject({ revision: 4, configurationConflict: null })
    expect(server.mirror?.serverRevision).toBe(4)
  })

  it('holds a conflict until a side is chosen', async () => {
    const confirmed = buildServerAgentConfiguration({ ...localConfiguration, agents: [{ ...agent, name: 'Confirmed' }] }, 3)
    const published = buildServerAgentConfiguration({ ...localConfiguration, agents: [{ ...agent, name: 'Server edit' }] }, 4)
    const { controller, dependencies, server } = setup({ enrolled: true, published })
    server.mirror = await confirmedConfigurationMirror(confirmed)
    await controller.load()
    expect(controller.getState().configurationConflict).toEqual(published)
    expect(server.mirror.serverRevision).toBe(3)
    expect(dependencies.replaceLocalConfiguration).not.toHaveBeenCalled()

    await controller.resolveConfigurationConflict('server')
    expect(dependencies.replaceLocalConfiguration).toHaveBeenCalledWith(published)
    expect(controller.getState()).toMatchObject({ configurationConflict: null, revision: 4 })
    expect(controller.getState().status).toMatch(/Applied the server agent configuration/)
    expect(server.mirror.serverRevision).toBe(4)
  })

  it('disconnects, resets the server state and counts runs that continue', async () => {
    const published = buildServerAgentConfiguration(localConfiguration, 2)
    const { controller, dependencies, server } = setup({ enrolled: true, published })
    server.mirror = await confirmedConfigurationMirror(published)
    dependencies.rememberedRuns.mockReturnValue([{ status: 'running' }, { status: 'completed' }, { status: 'queued' }])
    await controller.load()
    await controller.useLocalCompute()
    expect(dependencies.connection.disconnect).toHaveBeenCalledOnce()
    expect(dependencies.environmentChanged).toHaveBeenCalledOnce()
    expect(controller.getState()).toMatchObject({ mode: 'local', connection: null, revision: 0, step: 'connect', busy: false })
    expect(controller.getState().status).toMatch(/2 server runs will continue/)
  })

  it('is busy for the duration of a request', async () => {
    const { controller, dependencies } = await enrolledAtCopyStep()
    const pending = deferred<undefined>()
    dependencies.connection.test.mockReturnValueOnce(pending.promise)
    const testing = controller.testConnection()
    expect(controller.getState()).toMatchObject({ busy: true, status: null })
    pending.resolve(undefined)
    await testing
    expect(controller.getState()).toMatchObject({ busy: false, status: 'Server connection verified.' })
  })

  it('changes no state and notifies nobody after dispose during a request', async () => {
    const { controller, dependencies } = await enrolledAtCopyStep()
    const adoption = deferred<{ assetCount: number }>()
    dependencies.adoptOutline.mockReturnValueOnce(adoption.promise)
    const listener = vi.fn()
    controller.subscribe(listener)
    const copying = controller.copyOutline()
    const inFlight = controller.getState()
    expect(inFlight.busy).toBe(true)
    listener.mockClear()

    controller.dispose()
    adoption.resolve({ assetCount: 1 })
    await copying

    expect(controller.getState()).toBe(inFlight)
    expect(listener).not.toHaveBeenCalled()
    // The accepted request still runs to its end; only the view state is frozen.
    expect(dependencies.connection.setStorageMode).toHaveBeenCalledWith('server')
  })

  it('changes no state when a request fails or a load settles after dispose', async () => {
    const { controller, dependencies } = setup()
    const info = deferred<null>()
    dependencies.connection.info.mockReturnValueOnce(info.promise)
    const loading = controller.load()
    const before = controller.getState()
    controller.dispose()
    info.reject(new Error('gone'))
    await loading
    expect(controller.getState()).toBe(before)
    controller.selectMode('server')
    controller.setOrigin('https://forage.example')
    expect(controller.getState()).toBe(before)
  })
})
