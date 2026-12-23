import type { PortableAgentConfiguration, ApiKeyProvider } from '@forage/agent-contracts'
import type { CodexOAuthCredential } from '../agent/codexAuth'
import type { LocalCredentialMetadata } from '../agent/localCredentials'
import type { AgentDefinition, AgentDraft, SkillDefinition, SkillDraft } from '../agent/definitions'
import type { CustomHttpToolConfig, CustomHttpToolDraft } from '../agent/tools'
import type { DevicePreferences, LocalSettings } from './settingsMigration'
import type { SettingsRepository } from './settingsRepository'

// Field names in settings.json. They are the persisted format: do not rename.
export const AUTH_MODE_FIELD = 'codexAuthMode'
export const API_KEY_FIELD = 'openAiApiKey'
export const OAUTH_FIELD = 'codexOAuthCredential'
export const LOCAL_CREDENTIALS_FIELD = 'localModelCredentials'
export const MODEL_FIELD = 'codexModelId'
export const ENABLED_TOOLS_FIELD = 'enabledTools'
export const CUSTOM_TOOLS_FIELD = 'customHttpTools'
export const AGENTS_FIELD = 'agentDefinitions'
export const SKILLS_FIELD = 'skillDefinitions'
export const LEGACY_ANTHROPIC_FIELD = 'anthropicApiKey'

export type CodexAuthMode = 'subscription' | 'api_key'

/** Device accounts, credentials, default compute and appearance. */
export interface AccountActions {
  setDevicePreferences: (preferences: Partial<DevicePreferences>) => Promise<void>
  connectApiKey: (provider: ApiKeyProvider, key: string, signal?: AbortSignal) => Promise<void>
  disconnectAccount: (credentialId: string) => Promise<void>
  selectLocalCompute: (selection: LocalSettings['compute']) => Promise<void>
  setOAuthCredential: (credential: CodexOAuthCredential | null) => Promise<void>
}

/** Agents, skills and the tools they may use. */
export interface AgentActions {
  setToolEnabled: (toolId: string, enabled: boolean) => Promise<void>
  grantMcpToolAccess: (toolIds: string[], agentIds: string[], reviewedToolIds?: string[]) => Promise<void>
  addCustomTool: (draft: CustomHttpToolDraft) => Promise<void>
  removeCustomTool: (toolId: string) => Promise<void>
  removeToolReferences: (toolIds: string[]) => Promise<void>
  saveAgent: (draft: AgentDraft) => Promise<void>
  removeAgent: (agentId: string) => Promise<void>
  saveSkill: (draft: SkillDraft) => Promise<void>
  removeSkill: (skillId: string) => Promise<void>
  resetAgentConfiguration: () => Promise<void>
  replaceAgentConfiguration: (configuration: PortableAgentConfiguration) => Promise<void>
}

export interface SettingsState extends AccountActions, AgentActions {
  authMode: CodexAuthMode
  localCredentials: LocalCredentialMetadata[]
  modelId: string
  localCompute: LocalSettings['compute']
  devicePreferences: DevicePreferences
  preferenceError: string | null
  enabledToolIds: string[]
  customTools: CustomHttpToolConfig[]
  agents: AgentDefinition[]
  skills: SkillDefinition[]
  isLoaded: boolean
  hadPriorSettings: boolean
  error: string | null
  load: () => Promise<void>
}

/** What an action module receives: the store's accessors and its outside dependencies. */
export interface SettingsActionContext {
  set: (partial: Partial<SettingsState>) => void
  get: () => SettingsState
  repository: SettingsRepository
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
