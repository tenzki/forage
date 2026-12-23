import type { CredentialMetadata } from '@forage/protocol'
import type { PortableAgentConfiguration } from '@forage/agent-contracts'
import {
  buildServerAgentConfiguration,
  isMissingServerAgentConfiguration,
  type LocalAgentConfiguration,
} from '../../agent/serverConfiguration'
import {
  confirmedConfigurationMirror,
  reconcileConfiguration,
  type ConfigurationMirrorStore,
} from '../../agent/configurationMirror'
import {
  firstIncompleteProvisioningStep,
  type NativeServerProvisioningStore,
  type ServerProvisioningState,
  type ServerProvisioningStep,
} from '../../agent/serverProvisioning'
import type { TauriServerAgentTransport } from '../../agent/serverExecutor'
import type { AdoptionProgress } from '../../sync/adoptOutline'
import { hasErrorCode } from '../../native/invoke'
import type { ServerConnectionInfo, StorageMode } from '../../native/serverConnection'

export type ComputeMode = 'local' | 'server'
export type WizardStep = 'connect' | 'copy' | 'verify' | 'credential'

type Transport = Pick<
  TauriServerAgentTransport,
  | 'configuration' | 'publishConfiguration' | 'computeProfile' | 'publishComputeProfile' | 'credential'
  | 'readiness' | 'enrollApiKey' | 'startDeviceAuthorization' | 'pollDeviceAuthorization'
>
export type ServerReadiness = Awaited<ReturnType<Transport['readiness']>>

/** Everything the provisioning flow touches outside its own state. */
export interface ServerProvisioningDependencies {
  connection: {
    storageMode(): Promise<StorageMode>
    info(): Promise<ServerConnectionInfo | null>
    enroll(origin: string, deviceToken: string): Promise<void>
    setStorageMode(mode: StorageMode): Promise<void>
    /** Rejects unless the server answers and accepts this device's token. */
    test(): Promise<unknown>
    disconnect(): Promise<void>
  }
  transport: Transport
  provisioning: Pick<NativeServerProvisioningStore, 'load' | 'start' | 'complete' | 'skipCompute'>
  mirror: ConfigurationMirrorStore
  /** This device's agents, skills and tool settings, read when a step needs them. */
  localConfiguration(): LocalAgentConfiguration
  /** Replaces this device's agent configuration with the server's. */
  replaceLocalConfiguration(configuration: PortableAgentConfiguration): Promise<void>
  /** Shares a configuration the server confirmed with the rest of the application. */
  acceptPublishedConfiguration(configuration: PortableAgentConfiguration): void
  /** Makes this device's outline the server's content. */
  adoptOutline(onProgress: (progress: AdoptionProgress) => void): Promise<{ assetCount: number }>
  /** The identity of this device's own outline. A joined server outline has another one. */
  localOutlineId(): Promise<string>
  /** Stores the connected server's outline on this device unless it is already there. */
  loadServerOutline(outlineId: string): Promise<void>
  /** Server runs this device remembers, to say how many continue after disconnecting. */
  rememberedRuns(): ReadonlyArray<{ status: string }>
  openUrl(url: string): Promise<void>
  /** Called when the workspace switched between local and server storage. */
  environmentChanged(): void
}

export interface ServerProvisioningViewState {
  mode: ComputeMode
  connectionState: 'loading' | 'loaded' | 'unavailable'
  wizardActive: boolean
  connection: ServerConnectionInfo | null
  step: WizardStep
  origin: string
  deviceToken: string
  alreadySeeded: boolean
  verified: boolean
  credential: CredentialMetadata | null
  apiKey: string
  authorizationId: string | null
  /** Revision of the published agent configuration; zero until one is published. */
  revision: number
  computeCredentialRef: string | null
  computeRevision: number
  outlineCopied: boolean
  busy: boolean
  status: string | null
  /** The server's configuration when it and this device's both changed. */
  configurationConflict: PortableAgentConfiguration | null
  readiness: ServerReadiness | null
  provisioning: ServerProvisioningState | null
}

const INITIAL_STATE: ServerProvisioningViewState = {
  mode: 'local',
  connectionState: 'loading',
  wizardActive: false,
  connection: null,
  step: 'connect',
  origin: '',
  deviceToken: '',
  alreadySeeded: false,
  verified: false,
  credential: null,
  apiKey: '',
  authorizationId: null,
  revision: 0,
  computeCredentialRef: null,
  computeRevision: 0,
  outlineCopied: false,
  busy: false,
  status: null,
  configurationConflict: null,
  readiness: null,
  provisioning: null,
}

const FINISHED_RUN_STATUSES = ['completed', 'completed_unplaced', 'failed', 'cancelled', 'interrupted']

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * The state machine behind the workspace connection settings: reading the current
 * connection, enrolling a server, copying or adopting the outline, publishing agent
 * configuration and compute, verifying, and disconnecting.
 *
 * It renders nothing. A view subscribes, reads `getState()`, and calls the methods.
 * After `dispose()` the state never changes and no listener is called, although a
 * request already in flight still runs to its end.
 */
export class ServerProvisioningController {
  private state: ServerProvisioningViewState = INITIAL_STATE
  private readonly listeners = new Set<() => void>()
  private disposed = false

  constructor(private readonly dependencies: ServerProvisioningDependencies) {}

  getState = (): ServerProvisioningViewState => this.state

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  dispose(): void {
    this.disposed = true
    this.listeners.clear()
  }

  private set(changes: Partial<ServerProvisioningViewState>): void {
    if (this.disposed) return
    this.state = { ...this.state, ...changes }
    for (const listener of [...this.listeners]) listener()
  }

  /** Runs one user action: busy while it runs, its failure shown as the status. */
  private async act(operation: () => Promise<void>, onError?: (error: unknown) => void): Promise<void> {
    this.set({ busy: true, status: null })
    try {
      await operation()
    } catch (error) {
      onError?.(error)
      this.set({ status: message(error) })
    } finally {
      this.set({ busy: false })
    }
  }

  setOrigin(origin: string): void { this.set({ origin }) }
  setDeviceToken(deviceToken: string): void { this.set({ deviceToken }) }
  setApiKey(apiKey: string): void { this.set({ apiKey }) }
  goToStep(step: WizardStep): void { this.set({ step }) }

  /** Reads the persisted connection and reconciles agent configuration with the server. */
  async load(): Promise<void> {
    const { connection, transport, provisioning, mirror } = this.dependencies
    this.set({ connectionState: 'loading' })
    try {
      const [persistedMode, value] = await Promise.all([connection.storageMode(), connection.info()])
      if (persistedMode !== 'local' && persistedMode !== 'server') throw new Error('Unknown workspace mode')
      if (persistedMode === 'server' && !value) throw new Error('Server connection unavailable')
      this.set({ mode: persistedMode, connectionState: 'loaded' })
      if (!value) return
      this.set({ connection: value, mode: 'server' })
      const alreadySeeded = value.outlineId !== await this.dependencies.localOutlineId()
      this.set({ alreadySeeded })
      try {
        const saved = await provisioning.load()
        if (saved?.instanceId === value.instanceId && saved.outlineId === value.outlineId) {
          this.set({ provisioning: saved })
          const incomplete = firstIncompleteProvisioningStep(saved)
          if (incomplete) this.set({ wizardActive: true, step: incomplete === 'compute' ? 'credential' : 'copy' })
        }
      } catch { /* older native builds have no resumable provisioning state */ }
      try {
        let published = await transport.configuration()
        const local = buildServerAgentConfiguration(this.dependencies.localConfiguration(), published.configuration.revision)
        const reconciliation = await reconcileConfiguration(
          local,
          published.configuration,
          await mirror.load().catch(() => null),
        )
        if (reconciliation.outcome === 'publish_local') {
          published = await transport.publishConfiguration({
            baseRevision: published.configuration.revision,
            configuration: { ...local, revision: published.configuration.revision + 1 },
          })
        } else if (reconciliation.outcome === 'use_server') {
          await this.dependencies.replaceLocalConfiguration(published.configuration)
        } else if (reconciliation.outcome === 'conflict') {
          this.set({ configurationConflict: published.configuration })
        }
        this.set({ revision: published.configuration.revision })
        this.dependencies.acceptPublishedConfiguration(published.configuration)
        if (reconciliation.outcome !== 'conflict') {
          await mirror.save(await confirmedConfigurationMirror(published.configuration))
        }
        try {
          const compute = await transport.computeProfile()
          this.set({ computeRevision: compute.profile.revision, computeCredentialRef: compute.profile.credentialRef })
          this.set({ credential: await transport.credential(compute.profile.credentialRef) })
        } catch { /* outline synchronization remains usable without server compute */ }
        try { this.set({ readiness: await transport.readiness() }) } catch { /* show the known component state */ }
      } catch (error) {
        if (isMissingServerAgentConfiguration(error)) this.set({ step: 'copy' })
        else this.set({ status: message(error) })
      }
    } catch {
      this.set({
        connectionState: 'unavailable',
        status: 'Could not read the workspace connection. Restore it and retry. Execution location has not changed.',
      })
    }
  }

  /** The Local/Server choice. Choosing Local while enrolled only shows the local view. */
  selectMode(mode: ComputeMode): void {
    if (mode === 'server') this.startWizard()
    else if (this.state.connection) this.set({ mode: 'local' })
    else this.cancelWizard()
  }

  startWizard(): void {
    this.set({ status: null, mode: 'server', wizardActive: true })
    if (!this.state.connection) this.set({ step: 'connect', verified: false })
  }

  cancelWizard(): void {
    this.set({
      status: null, mode: 'local', wizardActive: false, step: 'connect',
      deviceToken: '', alreadySeeded: false, verified: false,
    })
  }

  /** Reopens the wizard at the credential step for a server that has no compute yet. */
  configureServerCompute(): void {
    this.set({ wizardActive: true, step: 'credential' })
  }

  enrollServer(): Promise<void> {
    const { connection, provisioning } = this.dependencies
    return this.act(async () => {
      await connection.enroll(this.state.origin.trim(), this.state.deviceToken.trim())
      const enrolled = await connection.info()
      if (!enrolled) throw new Error('Server connection unavailable')
      const alreadySeeded = enrolled.outlineId !== await this.dependencies.localOutlineId()
      this.set({ connection: enrolled, alreadySeeded })
      let progress = await provisioning.start(enrolled.instanceId, enrolled.outlineId)
      progress = await provisioning.complete(progress, 'connection')
      this.set({ provisioning: progress, deviceToken: '', step: 'copy' })
    })
  }

  copyOutline(): Promise<void> {
    return this.act(async () => {
      const result = await this.dependencies.adoptOutline((progress) => {
        this.set({
          status: progress.phase === 'replaying' ? 'Reading the local outline…'
            : progress.phase === 'seeding'
              ? progress.assetCount
                ? `Uploading ${progress.assetCount} image(s), then the outline…`
                : 'Uploading the outline…'
              : 'Finishing up…',
        })
      })
      this.set({ outlineCopied: true, status: 'Syncing agents, skills, and tool settings…' })
      await this.publishLocalConfiguration()
      await this.completeProvisioningSteps('outline', 'synchronization', 'configuration', 'mirror')
      await this.dependencies.connection.setStorageMode('server')
      this.dependencies.environmentChanged()
      this.set({
        status: `Copied the outline and ${result.assetCount} image(s), then synced agent settings. Restart Forage to finish switching.`,
        step: 'verify',
      })
    }, (error) => {
      // A server that already holds an outline cannot take this device's content.
      if (hasErrorCode(error, 'outline_already_seeded')) this.set({ alreadySeeded: true })
    })
  }

  useServerOutline(): Promise<void> {
    const { transport, mirror } = this.dependencies
    return this.act(async () => {
      const server = this.state.connection
      if (!server) throw new Error('Server connection unavailable')
      this.set({ status: 'Loading the server outline…' })
      await this.dependencies.loadServerOutline(server.outlineId)
      let published
      try {
        published = await transport.configuration()
        await this.dependencies.replaceLocalConfiguration(published.configuration)
      } catch (error) {
        if (!isMissingServerAgentConfiguration(error)) throw error
        published = await this.publishLocalConfiguration()
      }
      this.set({ revision: published.configuration.revision })
      await mirror.save(await confirmedConfigurationMirror(published.configuration))
      await this.completeProvisioningSteps('outline', 'synchronization', 'configuration', 'mirror')
      try {
        const compute = await transport.computeProfile()
        this.set({ computeRevision: compute.profile.revision, computeCredentialRef: compute.profile.credentialRef })
        this.set({ credential: await transport.credential(compute.profile.credentialRef) })
      } catch { this.set({ credential: null }) }
      await this.dependencies.connection.setStorageMode('server')
      this.dependencies.environmentChanged()
      this.set({
        status: 'This device will load the server outline after a restart. Agent settings are synced.',
        step: 'verify',
      })
    })
  }

  /** The wizard's verification step: only a passing test lets the wizard continue. */
  verifyServer(): Promise<void> {
    return this.act(async () => {
      await this.checkConnection()
      this.set({ verified: true, status: 'Server connection verified.' })
    }, () => this.set({ verified: false }))
  }

  private async checkConnection(): Promise<void> {
    try {
      await this.dependencies.connection.test()
    } catch (error) {
      if (hasErrorCode(error, 'authentication_required')) {
        throw new Error('The server did not accept this device token. Disconnect, then connect with a new token.')
      }
      if (hasErrorCode(error, 'authorization_denied')) {
        throw new Error('This device token cannot open the outline. Disconnect, then connect with a token created with --kind device.')
      }
      throw error
    }
  }

  /** Tests an already provisioned connection. */
  testConnection(): Promise<void> {
    return this.act(async () => {
      await this.checkConnection()
      this.set({ status: 'Server connection verified.' })
    })
  }

  enrollApiKey(): Promise<void> {
    return this.act(async () => {
      const enrolled = await this.dependencies.transport.enrollApiKey({ provider: 'openai', apiKey: this.state.apiKey.trim() })
      this.set({ credential: enrolled, apiKey: '' })
      if (this.state.revision === 0) await this.publishLocalConfiguration()
      await this.publishCompute(enrolled)
      await this.completeProvisioningSteps('compute')
      this.set({
        wizardActive: false,
        status: 'Server API key enrolled and all agent settings synced. Server compute is ready.',
      })
    })
  }

  connectChatGpt(): Promise<void> {
    return this.act(async () => {
      const authorization = await this.dependencies.transport.startDeviceAuthorization()
      await this.dependencies.openUrl(authorization.verificationUri)
      this.set({
        authorizationId: authorization.authorizationId,
        status: `Enter ${authorization.userCode} in the browser, then click Check ChatGPT login.`,
      })
    })
  }

  async checkChatGpt(): Promise<void> {
    const authorizationId = this.state.authorizationId
    if (!authorizationId) { this.set({ status: 'Start ChatGPT login first.' }); return }
    // The instruction to enter the code stays visible while the login is checked.
    this.set({ busy: true })
    try {
      const result = await this.dependencies.transport.pollDeviceAuthorization(authorizationId)
      if (result.credential) {
        this.set({ credential: result.credential })
        if (this.state.revision === 0) await this.publishLocalConfiguration()
        await this.publishCompute(result.credential)
        await this.completeProvisioningSteps('compute')
        this.set({ wizardActive: false })
      }
      this.set({
        status: result.state === 'connected'
          ? 'Server ChatGPT credential connected and all agent settings synced. Server compute is ready.'
          : `ChatGPT login: ${result.state}`,
      })
    } catch (error) { this.set({ status: message(error) }) } finally { this.set({ busy: false }) }
  }

  /** Keeps outline sync and leaves server agents disabled. Rejects when the choice cannot be saved. */
  async skipServerCompute(): Promise<void> {
    const provisioning = this.state.provisioning
    if (provisioning) this.set({ provisioning: await this.dependencies.provisioning.skipCompute(provisioning) })
    this.set({
      wizardActive: false,
      status: 'Outline sync remains active. Server agents are disabled until compute is configured.',
    })
  }

  async resolveConfigurationConflict(choice: 'local' | 'server'): Promise<void> {
    const conflict = this.state.configurationConflict
    if (!conflict) return
    const { transport, mirror } = this.dependencies
    return this.act(async () => {
      if (choice === 'local') {
        const published = await transport.publishConfiguration({
          baseRevision: conflict.revision,
          configuration: buildServerAgentConfiguration(this.dependencies.localConfiguration(), conflict.revision + 1),
        })
        this.set({ revision: published.configuration.revision })
        this.dependencies.acceptPublishedConfiguration(published.configuration)
        await mirror.save(await confirmedConfigurationMirror(published.configuration))
      } else {
        await this.dependencies.replaceLocalConfiguration(conflict)
        this.set({ revision: conflict.revision })
        this.dependencies.acceptPublishedConfiguration(conflict)
        await mirror.save(await confirmedConfigurationMirror(conflict))
      }
      this.set({
        configurationConflict: null,
        status: choice === 'local'
          ? 'Published this device’s agent configuration.'
          : 'Applied the server agent configuration to this device.',
      })
    })
  }

  async retryAgentSettingsSync(): Promise<void> {
    const credential = this.state.credential
    if (!credential || credential.status !== 'connected') return
    return this.act(async () => {
      await this.publishCompute(credential)
      this.set({ status: 'Server compute is ready.' })
    })
  }

  /** Disconnects the server. The local outline is used again after a restart. */
  useLocalCompute(): Promise<void> {
    return this.act(async () => {
      const activeRemoteRuns = this.dependencies.rememberedRuns()
        .filter((run) => !FINISHED_RUN_STATUSES.includes(run.status)).length
      await this.dependencies.connection.disconnect()
      this.dependencies.environmentChanged()
      this.set({
        connection: null,
        credential: null,
        revision: 0,
        computeCredentialRef: null,
        computeRevision: 0,
        outlineCopied: false,
        alreadySeeded: false,
        verified: false,
        step: 'connect',
        mode: 'local',
        status: activeRemoteRuns
          ? `Local compute will be used after restart. ${activeRemoteRuns} server run${activeRemoteRuns === 1 ? '' : 's'} will continue and reconcile when you reconnect.`
          : 'Local compute will be used after restart. The server identity is remembered without retaining its access token.',
      })
    })
  }

  private async publishLocalConfiguration() {
    const revision = this.state.revision
    const published = await this.dependencies.transport.publishConfiguration({
      baseRevision: revision,
      configuration: buildServerAgentConfiguration(this.dependencies.localConfiguration(), revision + 1),
    })
    this.set({ revision: published.configuration.revision })
    this.dependencies.acceptPublishedConfiguration(published.configuration)
    await this.dependencies.mirror.save(await confirmedConfigurationMirror(published.configuration))
    this.set({ configurationConflict: null })
    return published
  }

  private async publishCompute(credential: CredentialMetadata) {
    if (credential.status !== 'connected') throw new Error('The selected server credential is not connected.')
    const computeRevision = this.state.computeRevision
    const compute = await this.dependencies.transport.publishComputeProfile({
      baseRevision: computeRevision,
      profile: {
        version: 1, revision: computeRevision + 1, provider: credential.provider,
        modelId: this.dependencies.localConfiguration().modelId, credentialRef: credential.id,
      },
    })
    this.set({ computeRevision: compute.profile.revision, computeCredentialRef: compute.profile.credentialRef })
    return compute
  }

  private async completeProvisioningSteps(...steps: ServerProvisioningStep[]): Promise<void> {
    let progress = this.state.provisioning
    if (!progress) return
    for (const step of steps) progress = await this.dependencies.provisioning.complete(progress, step)
    this.set({ provisioning: progress })
  }
}
