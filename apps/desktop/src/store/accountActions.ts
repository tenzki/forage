import { apiKeyProviderSchema, validateProviderConnection } from '@forage/agent-contracts'
import { getProviderModels } from '@forage/pi-runtime/provider-catalog'
import { LOCAL_CODEX_CREDENTIAL_ID, type LocalCredentialMetadata } from '../agent/localCredentials'
import { hasErrorCode } from '../native/invoke'
import {
  LOCAL_SETTINGS_FIELD, devicePreferencesSchema, localAccountMetadataSchema, localSettingsSchema,
} from './settingsMigration'
import {
  AUTH_MODE_FIELD, LOCAL_CREDENTIALS_FIELD, MODEL_FIELD, OAUTH_FIELD, errorMessage,
  type AccountActions, type SettingsActionContext, type SettingsState,
} from './settingsState'

export function mergeCredentialMetadata(
  stored: LocalCredentialMetadata[] | undefined,
  updates: LocalCredentialMetadata[],
): LocalCredentialMetadata[] {
  const merged = new Map<string, LocalCredentialMetadata>()
  for (const credential of Array.isArray(stored) ? stored : []) {
    const parsed = localAccountMetadataSchema.safeParse(credential)
    if (parsed.success) merged.set(parsed.data.id, parsed.data)
  }
  for (const credential of updates) merged.set(credential.id, credential)
  return [...merged.values()]
}

export interface AccountActionContext extends SettingsActionContext {
  /** Remembers the theme outside the settings file so the next launch paints it before settings load. */
  cacheTheme: (theme: SettingsState['devicePreferences']['theme']) => void
}

/** Account, credential, default-compute and appearance actions. Writes are serialized per store. */
export function createAccountActions({ set, get, repository, cacheTheme }: AccountActionContext): AccountActions {
  let localSettingsWrite: Promise<void> = Promise.resolve()
  let accountMutation: Promise<void> = Promise.resolve()

  function updateAccount(operation: () => Promise<void>): Promise<void> {
    const pending = accountMutation.catch(() => undefined).then(operation)
    accountMutation = pending
    return pending
  }

  async function loadPreviousSecret(reference: string): Promise<string | null> {
    try { return await repository.vault.load(reference) }
    catch (error) {
      if (hasErrorCode(error, 'credential_missing')) return null
      throw new Error('Could not access the stored credential. Try again before replacing or disconnecting it.')
    }
  }

  function saveLocalSettings(state: SettingsState): Promise<void> {
    const settings = localSettingsSchema.parse({
      version: 1, accounts: state.localCredentials, compute: state.localCompute, preferences: state.devicePreferences,
    })
    const authMode = state.authMode
    const write = localSettingsWrite.catch(() => undefined).then(async () => {
      const store = await repository.disk()
      const fields = [LOCAL_SETTINGS_FIELD, LOCAL_CREDENTIALS_FIELD, AUTH_MODE_FIELD, MODEL_FIELD]
      const previous = await Promise.all(fields.map((field) => store.get(field)))
      try {
        await store.set(LOCAL_SETTINGS_FIELD, settings)
        await store.set(LOCAL_CREDENTIALS_FIELD, settings.accounts)
        await store.set(AUTH_MODE_FIELD, authMode)
        await store.set(MODEL_FIELD, settings.compute.modelId)
        await store.save()
      } catch (error) {
        for (const [index, field] of fields.entries()) {
          if (previous[index] === undefined) await store.delete(field)
          else await store.set(field, previous[index])
        }
        await store.save().catch(() => undefined)
        throw error
      }
    })
    localSettingsWrite = write
    return write
  }

  return {
    setDevicePreferences: async (changes) => {
      const devicePreferences = devicePreferencesSchema.parse({ ...get().devicePreferences, ...changes })
      set({ devicePreferences, preferenceError: null })
      return updateAccount(async () => {
        try {
          const settings = get()
          await saveLocalSettings(settings)
          cacheTheme(settings.devicePreferences.theme)
          set({ preferenceError: null })
        } catch {
          set({ preferenceError: 'Appearance is applied but could not be saved. Retry to keep it after restart.' })
        }
      })
    },

    connectApiKey: async (provider, key, signal) => updateAccount(async () => {
      apiKeyProviderSchema.parse(provider)
      await validateProviderConnection(provider, key, { fetch: repository.fetch, signal })
      signal?.throwIfAborted()
      const previous = get().localCredentials
      const existing = previous.find((account) => account.provider === provider)
      const reference = existing?.id ?? `local-${provider}`
      const previousSecret = existing ? await loadPreviousSecret(reference) : null
      await repository.vault.store(reference, key.trim())
      const localCredentials = mergeCredentialMetadata(previous, [{ id: reference, provider, status: 'connected' }])
      try {
        signal?.throwIfAborted()
        await saveLocalSettings({ ...get(), localCredentials })
        set({ localCredentials, error: null })
      } catch (error) {
        if (previousSecret !== null) await repository.vault.store(reference, previousSecret)
        else await repository.vault.remove(reference)
        throw error
      }
    }),

    disconnectAccount: async (credentialId) => updateAccount(async () => {
      const account = get().localCredentials.find((entry) => entry.id === credentialId)
      if (!account) return
      const secret = await loadPreviousSecret(credentialId)
      const localCredentials = get().localCredentials.filter((entry) => entry.id !== credentialId)
      await repository.vault.remove(credentialId)
      try {
        await saveLocalSettings({ ...get(), localCredentials })
        set({ localCredentials, error: null })
      } catch (error) {
        if (secret !== null) await repository.vault.store(credentialId, secret)
        throw error
      }
    }),

    selectLocalCompute: async (selection) => updateAccount(async () => {
      const localCompute = localSettingsSchema.parse({ version: 1, accounts: get().localCredentials, compute: selection, preferences: get().devicePreferences }).compute
      const account = get().localCredentials.find((entry) => entry.id === selection.credentialRef && entry.provider === selection.provider && entry.status === 'connected')
      if (!account) throw new Error('Connect the selected provider account first.')
      if (!getProviderModels(selection.provider).some((model) => model.id === selection.modelId)) throw new Error('Model is unavailable for the selected provider.')
      const authMode = selection.provider === 'openai-codex' ? 'subscription' : 'api_key'
      await saveLocalSettings({ ...get(), localCompute, modelId: selection.modelId, authMode })
      set({ localCompute, modelId: selection.modelId, authMode, error: null })
    }),

    setOAuthCredential: async (oauthCredential) => {
      const previous = get().localCredentials
      try {
        const store = await repository.disk()
        if (oauthCredential) await repository.vault.store(LOCAL_CODEX_CREDENTIAL_ID, JSON.stringify(oauthCredential))
        else await repository.vault.remove(LOCAL_CODEX_CREDENTIAL_ID)
        const localCredentials = oauthCredential
          ? mergeCredentialMetadata(previous, [{
            id: LOCAL_CODEX_CREDENTIAL_ID,
            provider: 'openai-codex',
            status: 'connected',
            accountLabel: oauthCredential.accountId,
            expiresAt: new Date(oauthCredential.expires).toISOString(),
          }])
          : previous.filter((credential) => credential.id !== LOCAL_CODEX_CREDENTIAL_ID)
        set({ localCredentials, error: null })
        await store.delete(OAUTH_FIELD)
        await saveLocalSettings(get())
      } catch (error) {
        set({ localCredentials: previous, error: errorMessage(error) })
        throw error
      }
    },
  }
}
