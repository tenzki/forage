import { NativeEventRepository } from '../persistence/eventStore'
import { extensionExecutorOptions, extensionToolOptions, useExtensionStore } from '../store/extensionStore'
import { mcpToolOptions, useMcpStore } from '../store/mcpStore'
import { useSettingsStore } from '../store/settingsStore'
import { nativeLocalCredentialVault } from './localCredentials'
import { LocalAgentExecutor } from './localExecutor'
import { createPiLocalRunner } from './piLocalRunner'
import { serverRunManager } from './serverRunManager'
import { createSkillExecution, type SkillExecutionEnvironment } from './skillExecutionService'
import { previewSkillContext } from './skillPreview'

export type { SkillExecutionHandle, SkillExecutionObservers, SkillExecutionRequest } from './skillExecutionService'

/**
 * Composition root of skill execution: the only place that reads the settings,
 * extension and MCP stores and names the native adapters. The strategies it wires
 * receive all of this as arguments.
 */
const environment: SkillExecutionEnvironment = {
  settings: () => useSettingsStore.getState(),
  extensions: {
    snapshot: () => useExtensionStore.getState(),
    refresh: () => useExtensionStore.getState().refresh(),
    toolOptions: extensionToolOptions,
    executorOptions: extensionExecutorOptions,
  },
  mcp: {
    loaded: () => useMcpStore.getState().loaded,
    load: () => useMcpStore.getState().load(),
    connections: () => useMcpStore.getState().connections,
    toolOptions: mcpToolOptions,
    resolve: (snapshot) => useMcpStore.getState().resolve(snapshot),
  },
  createRepository: () => new NativeEventRepository(),
  credentialVault: nativeLocalCredentialVault,
  serverRuns: serverRunManager,
  createLocalRunner: createPiLocalRunner,
  createLocalExecutor: (repository, runner) => new LocalAgentExecutor(repository, runner),
}

export const skillExecution = {
  execute: createSkillExecution(environment).execute,
  preview: previewSkillContext,
  subscribeAvailability: (listener: () => void) => useExtensionStore.subscribe((state, previous) => {
    if (state.catalog !== previous.catalog || state.configuration !== previous.configuration) listener()
  }),
}
