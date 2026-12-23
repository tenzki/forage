import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createSettingsStore } from './settingsStore'
import { createFakeSettingsRepository } from './fakeSettingsRepository'
import { LOCAL_SETTINGS_FIELD } from './settingsMigration'

const fetch = vi.fn()
const repository = createFakeSettingsRepository(fetch)
const useSettingsStore = createSettingsStore({ repository })
const fixture = { values: repository.values, secrets: repository.secrets, save: vi.spyOn(repository.file, 'save'), fetch }

const initial = useSettingsStore.getState()
beforeEach(async () => {
  vi.clearAllMocks()
  fixture.values.clear()
  fixture.secrets.clear()
  fixture.save.mockResolvedValue(undefined)
  fixture.fetch.mockImplementation(async (url: string) => new Response(JSON.stringify(url.includes('openrouter') ? { data: { label: 'Key' } } : url.includes('opencode') ? { usage: {} } : { data: [{ id: 'model' }] })))
  useSettingsStore.setState(initial, true)
  await useSettingsStore.getState().load()
})

describe('device provider persistence', () => {
  it('serializes independent account connections without losing either identity or changing compute', async () => {
    const compute = useSettingsStore.getState().localCompute
    await Promise.all([
      useSettingsStore.getState().connectApiKey('anthropic', 'private-anthropic-key'),
      useSettingsStore.getState().connectApiKey('openrouter', 'private-openrouter-key'),
    ])
    expect(useSettingsStore.getState().localCredentials.map((account) => account.provider)).toEqual(['anthropic', 'openrouter'])
    expect(useSettingsStore.getState().localCompute).toEqual(compute)
    expect(JSON.stringify([...fixture.values])).not.toContain('private-')
    expect(fixture.secrets.get('local-anthropic')).toBe('private-anthropic-key')
    await useSettingsStore.getState().load()
    expect(useSettingsStore.getState().localCredentials).toHaveLength(2)
  })

  it('rolls back a replaced secret and metadata when persistence fails', async () => {
    await useSettingsStore.getState().connectApiKey('anthropic', 'private-existing-key')
    const saved = structuredClone(fixture.values.get(LOCAL_SETTINGS_FIELD))
    fixture.save.mockRejectedValueOnce(new Error('Disk full'))
    await expect(useSettingsStore.getState().connectApiKey('anthropic', 'private-replacement-key')).rejects.toThrow('Disk full')
    expect(fixture.secrets.get('local-anthropic')).toBe('private-existing-key')
    expect(fixture.values.get(LOCAL_SETTINGS_FIELD)).toEqual(saved)
  })

  it('saves compute atomically and keeps a disconnected default repairable across restart', async () => {
    await useSettingsStore.getState().connectApiKey('openai', 'private-openai-account-key')
    const selection = { provider: 'openai' as const, modelId: 'gpt-5', credentialRef: 'local-openai' }
    await useSettingsStore.getState().selectLocalCompute(selection)
    await expect(useSettingsStore.getState().selectLocalCompute({ ...selection, modelId: 'unavailable' })).rejects.toThrow('unavailable')
    expect(useSettingsStore.getState().localCompute).toEqual(selection)
    await useSettingsStore.getState().disconnectAccount(selection.credentialRef)
    await useSettingsStore.getState().load()
    expect(useSettingsStore.getState().localCompute).toEqual(selection)
    expect(useSettingsStore.getState().localCredentials).toEqual([])
    expect(fixture.secrets.has(selection.credentialRef)).toBe(false)
  })

  it('admits no account on validation failure or cancellation', async () => {
    fixture.fetch.mockResolvedValueOnce(new Response('private-invalid-key', { status: 401 }))
    await expect(useSettingsStore.getState().connectApiKey('anthropic', 'private-invalid-key')).rejects.toThrow('rejected')
    const controller = new AbortController()
    controller.abort()
    await expect(useSettingsStore.getState().connectApiKey('anthropic', 'private-cancelled-key', controller.signal)).rejects.toThrow()
    expect(fixture.secrets.size).toBe(0)
    expect(useSettingsStore.getState().localCredentials).toEqual([])
  })
})
