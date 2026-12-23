import { NativeCommandError } from '../native/invoke'
import type { SettingsCredentialVault, SettingsDisk, SettingsRepository } from './settingsRepository'

export interface FakeSettingsRepository extends SettingsRepository {
  /** The saved-or-staged contents of the settings file. */
  values: Map<string, unknown>
  /** The contents of the credential vault. */
  secrets: Map<string, string>
  /** The one disk every `disk()` call resolves to, so its methods can be spied on. */
  file: SettingsDisk
  vault: SettingsCredentialVault
}

/**
 * An in-memory settings repository for tests. Values are cloned on write, as the real
 * file serializes them; a missing secret rejects with the native `credential_missing` code.
 */
export function createFakeSettingsRepository(
  fetch: typeof globalThis.fetch = async () => { throw new Error('No provider endpoint is reachable in this test.') },
): FakeSettingsRepository {
  const values = new Map<string, unknown>()
  const secrets = new Map<string, string>()
  const file: SettingsDisk = {
    get: async <T>(field: string) => values.get(field) as T | undefined,
    set: async (field, value) => { values.set(field, structuredClone(value)) },
    delete: async (field) => values.delete(field),
    save: async () => undefined,
  }
  const vault: SettingsCredentialVault = {
    store: async (reference, secret) => { secrets.set(reference, secret) },
    load: async (reference) => {
      const secret = secrets.get(reference)
      if (secret === undefined) throw new NativeCommandError('credential_missing', 'stored credential is missing')
      return secret
    },
    remove: async (reference) => { secrets.delete(reference) },
  }
  return { values, secrets, file, vault, disk: async () => file, fetch: (input, init) => fetch(input, init) }
}
