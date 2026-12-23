import { nativeLocalCredentialVault } from '../agent/localCredentials'
import { loadPluginStore } from '../native/pluginStore'
import { nativeFetch } from '../native/http'

const STORE_FILE = 'settings.json'

/** The settings file: fields are staged with `set`/`delete` and written by `save`. */
export interface SettingsDisk {
  get<T>(field: string): Promise<T | undefined>
  set(field: string, value: unknown): Promise<void>
  delete(field: string): Promise<unknown>
  save(): Promise<void>
}

/** Device secret storage. `load` rejects with the `credential_missing` code when nothing is stored. */
export interface SettingsCredentialVault {
  store(reference: string, secret: string): Promise<void>
  load(reference: string): Promise<string>
  remove(reference: string): Promise<void>
}

/** Everything the settings store needs from outside the webview. */
export interface SettingsRepository {
  /** Opens the settings file. Rejects when it cannot be opened. */
  disk(): Promise<SettingsDisk>
  vault: SettingsCredentialVault
  /** Reaches provider endpoints when validating a new API key. */
  fetch: typeof globalThis.fetch
}

export function createNativeSettingsRepository(): SettingsRepository {
  let disk: Promise<SettingsDisk> | null = null
  return {
    disk: () => (disk ??= loadPluginStore(STORE_FILE, { autoSave: true })),
    vault: nativeLocalCredentialVault,
    fetch: nativeFetch,
  }
}
