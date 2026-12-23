import { create } from 'zustand'
import { cacheTheme as cacheThemeInBrowser } from '../themeCache'
import type { CodexOAuthCredential } from '../agent/codexAuth'
import {
  LOCAL_CODEX_CREDENTIAL_ID,
  migrateLegacyCredentials,
  type LocalCredentialMetadata,
} from '../agent/localCredentials'
import { copyDefaultAgents, copyDefaultSkills, type AgentDefinition, type SkillDefinition } from '../agent/definitions'
import type { CustomHttpToolConfig } from '../agent/tools'
import { DEFAULT_DEVICE_PREFERENCES, LOCAL_SETTINGS_FIELD, localSettingsSchema, migrateLocalSettings } from './settingsMigration'
import { createAccountActions, mergeCredentialMetadata } from './accountActions'
import { createAgentActions, toolOptions, validAgents, validCustomTools, validSkills } from './agentActions'
import { createNativeSettingsRepository, type SettingsRepository } from './settingsRepository'
import {
  AGENTS_FIELD, API_KEY_FIELD, AUTH_MODE_FIELD, CUSTOM_TOOLS_FIELD, ENABLED_TOOLS_FIELD, LEGACY_ANTHROPIC_FIELD,
  LOCAL_CREDENTIALS_FIELD, MODEL_FIELD, OAUTH_FIELD, SKILLS_FIELD, errorMessage,
  type CodexAuthMode, type SettingsState,
} from './settingsState'

export type { CodexAuthMode, SettingsState } from './settingsState'
export type { SettingsRepository } from './settingsRepository'

// Image generation consumes additional Codex/API limits and remains opt-in globally.
const DEFAULT_ENABLED_TOOLS = ['web_search', 'web_fetch']

export interface SettingsStoreDependencies {
  repository: SettingsRepository
  /** Remembers the theme for the next launch. Defaults to the webview's local storage. */
  cacheTheme?: (theme: SettingsState['devicePreferences']['theme']) => void
}

/**
 * Builds a settings store over the given repository. Account actions live in
 * `accountActions.ts`, agent, skill and tool actions in `agentActions.ts`; this
 * function owns the initial state and loading.
 */
export function createSettingsStore({ repository, cacheTheme = cacheThemeInBrowser }: SettingsStoreDependencies) {
  return create<SettingsState>((set, get) => ({
    authMode: 'subscription',
    localCredentials: [],
    modelId: 'gpt-5.5',
    localCompute: { provider: 'openai-codex', modelId: 'gpt-5.5', credentialRef: LOCAL_CODEX_CREDENTIAL_ID },
    devicePreferences: { ...DEFAULT_DEVICE_PREFERENCES },
    preferenceError: null,
    enabledToolIds: DEFAULT_ENABLED_TOOLS,
    customTools: [],
    agents: copyDefaultAgents(),
    skills: copyDefaultSkills(),
    isLoaded: false,
    hadPriorSettings: true,
    error: null,
    ...createAccountActions({ set, get, repository, cacheTheme }),
    ...createAgentActions({ set, get, repository }),

    load: async () => {
      try {
        const store = await repository.disk()
        const [authMode, openAiApiKey, oauthCredential, storedCredentials, modelId, enabledTools, storedTools, storedAgents, storedSkills, storedLocalSettings] = await Promise.all([
          store.get<CodexAuthMode>(AUTH_MODE_FIELD),
          store.get<string>(API_KEY_FIELD),
          store.get<CodexOAuthCredential>(OAUTH_FIELD),
          store.get<LocalCredentialMetadata[]>(LOCAL_CREDENTIALS_FIELD),
          store.get<string>(MODEL_FIELD),
          store.get<string[]>(ENABLED_TOOLS_FIELD),
          store.get<CustomHttpToolConfig[]>(CUSTOM_TOOLS_FIELD),
          store.get<AgentDefinition[]>(AGENTS_FIELD),
          store.get<SkillDefinition[]>(SKILLS_FIELD),
          store.get<unknown>(LOCAL_SETTINGS_FIELD),
        ])
        const customTools = validCustomTools(storedTools)
        const hadPriorSettings = [authMode, openAiApiKey, oauthCredential, storedCredentials, modelId, enabledTools, storedTools, storedAgents, storedSkills, storedLocalSettings].some((value) => value !== undefined && value !== null)
        const agents = validAgents(storedAgents, toolOptions(customTools))
        const skills = validSkills(storedSkills, agents)
        if (storedLocalSettings !== undefined && storedLocalSettings !== null) localSettingsSchema.parse(storedLocalSettings)
        const migratedCredentials = await migrateLegacyCredentials(
          { apiKey: openAiApiKey, oauth: oauthCredential },
          repository.vault,
        )
        const migratedSettings = migrateLocalSettings(storedLocalSettings, {
          authMode, modelId, accounts: mergeCredentialMetadata(storedCredentials, migratedCredentials),
        })
        const localCredentials = mergeCredentialMetadata(migratedSettings.accounts, migratedCredentials)
        const localSettings = localSettingsSchema.parse({ ...migratedSettings, accounts: localCredentials })
        if (Array.isArray(storedSkills)) await store.set(SKILLS_FIELD, skills)
        await store.set(LOCAL_CREDENTIALS_FIELD, localCredentials)
        await store.set(LOCAL_SETTINGS_FIELD, localSettings)
        await store.delete(API_KEY_FIELD)
        await store.delete(OAUTH_FIELD)
        await store.delete(LEGACY_ANTHROPIC_FIELD)
        await store.save()
        cacheTheme(localSettings.preferences.theme)
        set({
          authMode: localSettings.compute.provider === 'openai-codex' ? 'subscription' : 'api_key',
          localCredentials,
          modelId: localSettings.compute.modelId,
          localCompute: localSettings.compute,
          devicePreferences: localSettings.preferences,
          preferenceError: null,
          enabledToolIds: Array.isArray(enabledTools) ? enabledTools : DEFAULT_ENABLED_TOOLS,
          customTools,
          agents,
          skills,
          isLoaded: true,
          hadPriorSettings,
          error: null,
        })
      } catch (error) {
        const detail = errorMessage(error)
        console.error('[settings] load failed:', error)
        set({ isLoaded: true, error: detail })
      }
    },
  }))
}

/** The application's settings, backed by the settings file and the device credential store. */
export const useSettingsStore = createSettingsStore({ repository: createNativeSettingsRepository() })
