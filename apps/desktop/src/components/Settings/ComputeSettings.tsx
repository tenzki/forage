import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { TauriServerAgentTransport } from '../../agent/serverExecutor'
import { NativeConfigurationMirrorStore } from '../../agent/configurationMirror'
import { NativeServerProvisioningStore } from '../../agent/serverProvisioning'
import { useSettingsStore } from '../../store/settingsStore'
import { NativeEventRepository } from '../../persistence/eventStore'
import { adoptLocalOutline } from '../../sync/adoptOutline'
import { loadServerOutline, NativeSyncTransport } from '../../sync/syncEngine'
import { serverRunManager } from '../../agent/serverRunManager'
import { usePublishedServerConfiguration } from '../../agent/serverConfigurationSync'
import { openUrl } from '../../native/opener'
import {
  disconnectServer, enrollServer, serverConnectionInfo, setStorageMode, storageMode, verifyServerConnection,
} from '../../native/serverConnection'
import {
  ServerProvisioningController,
  type ServerProvisioningDependencies,
  type WizardStep,
} from './ServerProvisioningController'
import { ConfirmButton } from './ConfirmButton'
import { SegmentedControl } from '../ui/SegmentedControl'
import { Button } from '../ui/Button'
import { Field, Input } from '../ui/Field'

const WIZARD_STEPS: Array<{ id: WizardStep; label: string }> = [
  { id: 'connect', label: 'Connect' },
  { id: 'copy', label: 'Copy' },
  { id: 'verify', label: 'Verify' },
  { id: 'credential', label: 'Credential' },
]

/** The application's own connection, server transport and stores, as the controller's dependencies. */
function applicationDependencies(environmentChanged: () => void): ServerProvisioningDependencies {
  return {
    connection: {
      storageMode,
      info: serverConnectionInfo,
      enroll: enrollServer,
      setStorageMode,
      test: verifyServerConnection,
      disconnect: disconnectServer,
    },
    transport: new TauriServerAgentTransport(),
    provisioning: new NativeServerProvisioningStore(),
    mirror: new NativeConfigurationMirrorStore(),
    localConfiguration: () => {
      const { agents, skills, customTools, enabledToolIds, modelId } = useSettingsStore.getState()
      return { agents, skills, customTools, enabledToolIds, modelId }
    },
    replaceLocalConfiguration: (configuration) => useSettingsStore.getState().replaceAgentConfiguration(configuration),
    acceptPublishedConfiguration: (configuration) => usePublishedServerConfiguration.getState().accept(configuration),
    adoptOutline: async (onProgress) => {
      const repository = new NativeEventRepository()
      const identity = await repository.identity()
      return adoptLocalOutline(repository, identity.outlineId, onProgress)
    },
    localOutlineId: async () => (await new NativeEventRepository().identity()).outlineId,
    loadServerOutline: (outlineId) => (
      loadServerOutline(new NativeEventRepository(), new NativeSyncTransport(), outlineId)
    ),
    rememberedRuns: () => serverRunManager.remembered(),
    openUrl,
    environmentChanged,
  }
}

const subscribeToNothing = () => () => {}
const noState = () => null

export function ComputeSettings({ onEnvironmentChanged }: { onEnvironmentChanged?: () => void } = {}) {
  const isLoaded = useSettingsStore((state) => state.isLoaded)
  const environmentChanged = useRef(onEnvironmentChanged)
  environmentChanged.current = onEnvironmentChanged

  // Created in an effect so the controller disposed on unmount is never reused by a remount.
  const [controller, setController] = useState<ServerProvisioningController | null>(null)
  useEffect(() => {
    const created = new ServerProvisioningController(applicationDependencies(() => environmentChanged.current?.()))
    setController(created)
    return () => created.dispose()
  }, [])
  useEffect(() => {
    if (controller && isLoaded) void controller.load()
  }, [controller, isLoaded])
  const state = useSyncExternalStore(controller?.subscribe ?? subscribeToNothing, controller?.getState ?? noState)

  if (!controller || !state || state.connectionState !== 'loaded') return <div className="auth-card compute-settings">
    <h3>Workspace connection</h3>
    <p role="status">{!state || state.connectionState === 'loading' ? 'Loading workspace connection…' : state.status}</p>
    {state?.connectionState === 'unavailable' && <Button onClick={() => void controller?.load()}>Retry workspace connection</Button>}
  </div>

  const {
    mode, wizardActive, connection, step, origin, deviceToken, alreadySeeded, verified, credential, apiKey,
    revision, computeCredentialRef, outlineCopied, busy, status, configurationConflict, readiness,
  } = state

  const stepIndex = WIZARD_STEPS.findIndex((entry) => entry.id === step)
  const setupComplete = Boolean(connection)
    && revision > 0

  return (
    <div className="auth-card compute-settings">
      <div><h3>Workspace connection</h3><p className="settings-hint">Keep your workspace on this Mac, or connect to a Forage server.</p></div>
      <SegmentedControl
        ariaLabel="Compute location"
        value={mode}
        options={[
          { value: 'local', label: 'Local' },
          { value: 'server', label: 'Server' },
        ]}
        onValueChange={(nextMode) => {
          controller.selectMode(nextMode)
        }}
      />

      {mode === 'server' && configurationConflict && (
        <div role="alert" className="settings-conflict">
          <strong>Agent configuration changed in both places</strong>
          <p className="settings-hint">Choose which complete configuration to keep. Closing Settings changes neither side.</p>
          <div className="settings-actions">
            <Button variant="primary" disabled={busy} onClick={() => void controller.resolveConfigurationConflict('local')}>Use local</Button>
            <Button disabled={busy} onClick={() => void controller.resolveConfigurationConflict('server')}>Use server</Button>
          </div>
        </div>
      )}

      {mode === 'local' ? (
        <>
          <p className="settings-hint">
            Notes and agent runs stay on this device. The event history lives in SQLite and never leaves the machine.
          </p>
          {connection && (
            <>
              <p className="settings-hint">Still enrolled with {connection.origin}. Disconnect to fall back to local compute.</p>
              <ConfirmButton
                label="Use local compute"
                confirmLabel="Confirm disconnect"
                ariaLabel="Use local compute"
                confirmAriaLabel="Confirm disconnecting the server"
                onConfirm={() => void controller.useLocalCompute()}
              />
            </>
          )}
        </>
      ) : setupComplete && !wizardActive ? (
        <>
          <p className="settings-hint">Runs continue on {connection?.origin} while this app is closed. Server mode never falls back to local execution.</p>
          <details><summary>Server connection details</summary>
          <code>{connection?.outlineId}</code>
          <p className="settings-hint">Credential: {credential?.status ?? 'not enrolled'} · Configuration revision: {revision}</p>
          {readiness && (
            <ul className="readiness-list" aria-label="Server readiness">
              {Object.entries({
                Connection: readiness.connection,
                'Outline sync': readiness.outlineSync,
                Configuration: readiness.agentConfiguration,
                Compute: readiness.computeProfile,
                Worker: readiness.worker,
                'Search index': readiness.noteIndex,
              }).map(([label, component]) => (
                <li key={label} className={component.ready ? 'is-ready' : 'is-not-ready'}>
                  <strong>{label}</strong>: {component.ready ? 'Ready' : component.message ?? 'Needs attention'}
                  {component.revision !== undefined ? ` · revision ${component.revision}` : ''}
                </li>
              ))}
            </ul>
          )}
          </details>
          <div className="settings-actions">
            <Button variant="primary" disabled={busy} onClick={() => void controller.testConnection()}>Test connection</Button>
            {credential?.status !== 'connected' && (
              <Button disabled={busy} onClick={() => controller.configureServerCompute()}>Configure server compute</Button>
            )}
            <ConfirmButton
              label="Use local compute"
              confirmLabel="Confirm disconnect"
              ariaLabel="Use local compute"
              confirmAriaLabel="Confirm disconnecting the server"
              onConfirm={() => void controller.useLocalCompute()}
            />
          </div>
        </>
      ) : (
        <div className="compute-wizard">
          <p className="settings-hint" data-testid="compute-wizard-progress">
            Step {stepIndex + 1} of {WIZARD_STEPS.length} · {WIZARD_STEPS[stepIndex]?.label}
          </p>
          <ol className="compute-wizard-steps">
            {WIZARD_STEPS.map((entry, index) => (
              <li key={entry.id} className={index === stepIndex ? 'active' : index < stepIndex ? 'done' : ''}>{entry.label}</li>
            ))}
          </ol>

          {step === 'connect' && (
            <>
              <p className="settings-hint">Point Forage at a self-hosted server. It becomes the source of truth for the outline and runs agents while this app is closed.</p>
              <Field label="Server URL" htmlFor="forage-server-origin">
                <Input id="forage-server-origin" value={origin} onChange={(event) => controller.setOrigin(event.target.value)} placeholder="https://notes.example.com" />
              </Field>
              <Field label="Device token" htmlFor="forage-device-token">
                <Input id="forage-device-token" type="password" value={deviceToken} onChange={(event) => controller.setDeviceToken(event.target.value)} autoComplete="off" />
              </Field>
            </>
          )}

          {step === 'copy' && (
            <>
              {alreadySeeded ? (
                <>
                  <p className="settings-hint">
                    This server already holds an outline. Connecting will switch this device to it and
                    leave this device's local outline behind. The server's agents, skills, and tool
                    settings replace the ones on this device.
                  </p>
                  <Button variant="primary" disabled={busy} onClick={() => void controller.useServerOutline()}>
                    Use the server outline
                  </Button>
                </>
              ) : (
                <>
                  <p className="settings-hint">This device's outline, shortcuts, agents, skills, and tool settings become the server's content. Images upload first.</p>
                  <Button variant="primary" disabled={busy} onClick={() => void controller.copyOutline()}>
                    {outlineCopied ? 'Finish syncing setup' : 'Copy everything to server'}
                  </Button>
                </>
              )}
            </>
          )}

          {step === 'verify' && (
            <>
              <p className="settings-hint">Check that {connection?.origin} answers with the pinned certificate and accepts this device token.</p>
              <Button variant="primary" disabled={busy} onClick={() => void controller.verifyServer()}>
                {verified ? 'Test again' : 'Test connection'}
              </Button>
            </>
          )}

          {step === 'credential' && (
            <>
              <p className="settings-hint">The server needs its own OpenAI credential. It is stored server-side and never sent back to this device.</p>
              <Field label="Server OpenAI API key" htmlFor="server-openai-key">
                <Input id="server-openai-key" type="password" value={apiKey} onChange={(event) => controller.setApiKey(event.target.value)} placeholder="sk-…" autoComplete="off" />
              </Field>
              <div className="settings-actions">
                <Button variant="primary" disabled={busy || apiKey.trim().length < 20} onClick={() => void controller.enrollApiKey()}>Enroll API key</Button>
                <Button disabled={busy} onClick={() => void controller.connectChatGpt()}>Connect ChatGPT</Button>
                <Button disabled={busy} onClick={() => void controller.checkChatGpt()}>Check ChatGPT login</Button>
              </div>
              <p className="settings-hint">Credential: {credential?.status ?? 'not enrolled'}</p>
              {credential?.status === 'connected' && computeCredentialRef !== credential.id && (
                <Button variant="primary" disabled={busy} onClick={() => void controller.retryAgentSettingsSync()}>
                  Retry syncing agent settings
                </Button>
              )}
            </>
          )}

          <div className="settings-actions compute-wizard-actions">
            {stepIndex > 0 && (
              <Button
                disabled={busy}
                onClick={() => controller.goToStep(WIZARD_STEPS[stepIndex - 1]!.id)}
              >
                Back
              </Button>
            )}
            {step === 'connect' && (
              <Button
                variant="primary"
                disabled={busy || !isLoaded || !origin.trim() || !deviceToken.trim()}
                onClick={() => void controller.enrollServer()}
              >
                Connect server
              </Button>
            )}
            {step === 'verify' && (
              <Button variant="primary" disabled={busy || !verified} onClick={() => controller.goToStep('credential')}>Next</Button>
            )}
            {step === 'credential' && (
              <Button disabled={busy} onClick={() => void controller.skipServerCompute()}>Skip server compute</Button>
            )}
            <Button disabled={busy} onClick={() => controller.cancelWizard()}>Cancel</Button>
          </div>
        </div>
      )}

      {status && <p role="status" className="settings-hint">{status}</p>}
    </div>
  )
}
