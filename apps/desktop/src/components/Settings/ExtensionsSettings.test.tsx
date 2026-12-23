import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { invoke } from '@tauri-apps/api/core'
import { open as openDialog } from '@tauri-apps/plugin-dialog'
import { openPath } from '@tauri-apps/plugin-opener'
import type { ExtensionCatalog, ExtensionConfiguration, ExtensionManagementResponse } from '@forage/agent-contracts'
import { ExtensionsSettings } from './ExtensionsSettings'
import { useExtensionStore } from '../../store/extensionStore'
import { useSettingsStore } from '../../store/settingsStore'
import { useMcpStore } from '../../store/mcpStore'
import { validateSkillDraft } from '../../agent/definitions'
import { publishLocalAgentConfiguration } from '../../agent/serverConfigurationSync'
import { SettingsNavigationProvider, useSettingsRouter } from './settingsNavigation'

function NavigatedExtensions() {
  const navigation = useSettingsRouter()
  return <SettingsNavigationProvider value={navigation}><div className="settings-content"><ExtensionsSettings onConfigureTools={() => navigation.select('agents')} /></div></SettingsNavigationProvider>
}

vi.mock('../../agent/serverConfigurationSync', () => ({ publishLocalAgentConfiguration: vi.fn(async () => 'local_only') }))

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => undefined) }))
vi.mock('@tauri-apps/plugin-opener', () => ({ openPath: vi.fn(async () => undefined), revealItemInDir: vi.fn(async () => undefined) }))
vi.mock('@tauri-apps/plugin-dialog', () => ({ open: vi.fn(async () => null) }))

const manifest = {
  id: 'dev.example.weather',
  name: 'Weather Tools',
  version: '1.0.0',
  description: 'Reads a configured weather service.',
  entry: './dist/index.js',
  contributes: {
    tools: [{ id: 'weather_lookup', name: 'Weather lookup', description: 'Look up weather.' }],
    hooks: ['run:start' as const],
    settings: [
      { key: 'region', label: 'Region', type: 'select' as const, required: true, options: [{ value: 'eu', label: 'Europe' }] },
      { key: 'token', label: 'API token', type: 'secret' as const, required: true },
    ],
    executors: [{
      id: 'weather_summary',
      name: 'Weather summary',
      description: 'Summarizes weather notes.',
      configuration: { fields: [{ key: 'region', label: 'Region', type: 'text' as const }] },
    }],
  },
}

function catalog(status: 'needs_review' | 'needs_configuration' | 'ready' = 'needs_review'): ExtensionCatalog {
  return {
    version: 1,
    revision: 'a'.repeat(64),
    entries: [{
      source: { kind: 'local', installationId: 'weather-install', requestedPath: '/extensions/weather', canonicalPath: '/extensions/weather' },
      manifest,
      provenance: {
        installationId: 'weather-install', extensionId: manifest.id, sourceKind: 'local', sourceRevision: 'revision-1', entryDigest: 'b'.repeat(64),
      },
      status,
      tools: manifest.contributes.tools.map((tool) => ({ ...tool, available: status === 'ready', globallyAuthorized: false, diagnostics: [] })),
      executors: manifest.contributes.executors.map((executor) => ({
        ...executor,
        available: status === 'ready',
        diagnostics: [],
      })),
      diagnostics: status === 'needs_configuration' ? [{ code: 'missing_required_setting', severity: 'warning', message: 'Required settings are missing.' }] : [],
    }],
  }
}

const configuration: ExtensionConfiguration = {
  version: 1,
  revision: 2,
  sources: [{
    installationId: 'weather-install', source: { kind: 'local', path: '/extensions/weather' }, enabled: true,
    trust: { accepted: true, extensionId: manifest.id }, settings: {}, secretReferences: {},
  }],
}
const selectedExecutorSkill = {
  id: 'weather-filter',
  label: 'weather-filter',
  description: 'Keep relevant weather notes.',
  execution: 'extension' as const,
  executor: { extensionId: manifest.id, executorId: 'weather_summary' },
  configuration: { region: 'eu' },
}
type InstallPreview = NonNullable<Extract<ExtensionManagementResponse, { ok: true }>['preview']>

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(invoke).mockImplementation(async (command) => command === 'event_store_storage_mode' ? 'local' : undefined)
  useMcpStore.setState({ connections: [], loaded: true })
  useExtensionStore.setState({
    catalog: catalog(), configuration, extensionsDirectory: '/extensions', isLoaded: true, isLoading: false,
    busyInstallationId: null, error: null,
    refresh: vi.fn(async () => undefined), installLocal: vi.fn(async () => undefined),
    previewInstall: vi.fn(async () => ({
      previewId: 'preview-weather',
      requestedSource: { kind: 'local', path: '/extensions/new-weather' },
      entry: {
        ...catalog().entries[0],
        source: { kind: 'local', installationId: 'preview-weather', requestedPath: '/extensions/new-weather', canonicalPath: '/extensions/new-weather' },
        provenance: { ...catalog().entries[0].provenance!, installationId: 'preview-weather' },
      },
    }) as InstallPreview),
    install: vi.fn(async () => undefined),
    enable: vi.fn(async () => undefined), disable: vi.fn(async () => undefined), reload: vi.fn(async () => undefined),
    remove: vi.fn(async () => undefined), configure: vi.fn(async () => undefined),
  })
  useSettingsStore.setState({ skills: [selectedExecutorSkill] })
})

describe('Extensions settings', () => {
  it('uses the design back link and returns to the extension inventory', async () => {
    const user = userEvent.setup()
    render(<NavigatedExtensions />)
    await user.click(screen.getByRole('button', { name: /Weather Tools/ }))
    const back = screen.getByRole('button', { name: 'Back to Extensions' })
    expect(back.textContent).toBe('←Extensions')
    expect(back.classList.contains('settings-back-link')).toBe(true)
    await user.click(back)
    expect(screen.getByRole('heading', { name: 'Extensions' })).toBeTruthy()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: /Weather Tools/ }))
  })

  it('restores focus to Create skill after canceling its shared editor', async () => {
    const user = userEvent.setup()
    useExtensionStore.setState({ catalog: catalog('ready') })
    render(<NavigatedExtensions />)
    await user.click(screen.getByRole('button', { name: /Weather Tools/ }))
    const create = screen.getByRole('button', { name: 'Create skill using Weather summary' })
    await waitFor(() => expect((create as HTMLButtonElement).disabled).toBe(false))
    await user.click(create)
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Create skill using Weather summary' }))
  })

  it('manages global tool policy on details without granting agent access', async () => {
    const user = userEvent.setup()
    const setToolEnabled = vi.fn(async (id: string, enabled: boolean) => { useSettingsStore.setState({ enabledToolIds: enabled ? [id] : [] }) })
    useExtensionStore.setState({ catalog: catalog('ready') })
    useSettingsStore.setState({ setToolEnabled, enabledToolIds: [], isLoaded: true })
    const agents = structuredClone(useSettingsStore.getState().agents)
    render(<ExtensionsSettings onConfigureTools={vi.fn()} />)
    await user.click(screen.getByRole('button', { name: /Weather Tools/ }))
    const tool = screen.getByRole('checkbox', { name: 'Weather lookup' })
    await waitFor(() => expect((tool as HTMLInputElement).disabled).toBe(false))
    await user.click(tool)
    expect(setToolEnabled).toHaveBeenCalledWith('weather_lookup', true)
    expect(useSettingsStore.getState().agents).toEqual(agents)
    expect(useExtensionStore.getState().enable).not.toHaveBeenCalled()
  })
  it.each(['System One', 'Text Stats'])('uses the same detail hierarchy and metadata-only contributions for %s', async (name) => {
    const user = userEvent.setup()
    const fixture = catalog('ready')
    fixture.entries[0]!.manifest = { ...manifest, name, contributes: { tools: [], settings: [], hooks: [], executors: [] } }
    fixture.entries[0]!.tools = []
    fixture.entries[0]!.executors = []
    useExtensionStore.setState({ catalog: fixture })
    render(<ExtensionsSettings onConfigureTools={vi.fn()} />)
    await user.click(screen.getByRole('button', { name: new RegExp(name) }))
    expect(screen.getByRole('heading', { name })).toBeTruthy()
    for (const heading of ['Configuration', 'Tools', 'Use in a skill']) expect(screen.getByRole('heading', { name: heading })).toBeTruthy()
    expect(screen.queryByRole('heading', { name: 'Agent access' })).toBeNull()
    expect(screen.getByText('No setup required.')).toBeTruthy()
    expect(screen.getByText('No skill actions declared.')).toBeTruthy()
    expect(screen.getByText('Extension details').closest('details')!.open).toBe(false)
    expect(screen.queryByRole('button', { name: /Copy report/i })).toBeNull()
    expect(useExtensionStore.getState().enable).not.toHaveBeenCalled()
  })

  it('keeps invalid manifests and bounded diagnostic errors inside the same inspectable template', async () => {
    const user = userEvent.setup()
    const fixture = catalog()
    fixture.entries[0]!.manifest = undefined
    fixture.entries[0]!.status = 'error'
    fixture.entries[0]!.tools = []
    fixture.entries[0]!.executors = []
    fixture.entries[0]!.diagnostics = [{ code: 'incompatible', severity: 'error', message: 'Unsupported extension contract.' }]
    useExtensionStore.setState({ catalog: fixture })
    render(<ExtensionsSettings onConfigureTools={vi.fn()} />)
    await user.click(screen.getByRole('button', { name: /weather-install/ }))
    expect(screen.getByRole('heading', { name: 'weather-install' })).toBeTruthy()
    expect(screen.getByText(/Configuration is unavailable/)).toBeTruthy()
    await user.click(screen.getByText('Extension details'))
    expect(screen.getByText(/Unsupported extension contract/)).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Copy diagnostics' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Copy report/ })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Review & enable' })).toBeNull()
  })

  it('opens the ordinary skill draft without creating anything on activation or cancellation', async () => {
    const user = userEvent.setup()
    useExtensionStore.setState({ catalog: catalog('ready') })
    const save = vi.fn(async () => undefined)
    useSettingsStore.setState({ saveSkill: save })
    render(<ExtensionsSettings onConfigureTools={vi.fn()} />)
    await user.click(screen.getByRole('button', { name: /Weather Tools/ }))
    const create = screen.getByRole('button', { name: 'Create skill using Weather summary' })
    await waitFor(() => expect((create as HTMLButtonElement).disabled).toBe(false))
    await user.click(create)
    expect(screen.getByRole('group', { name: 'Skill editor' })).toBeTruthy()
    expect((screen.getByLabelText('Skill execution') as HTMLSelectElement).value).toBe('dev.example.weather/weather_summary')
    expect(save).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(save).not.toHaveBeenCalled()
    expect(useSettingsStore.getState().skills).toEqual([selectedExecutorSkill])
  })

  it('blocks tool authorization and skill creation while required source configuration is missing', async () => {
    const user = userEvent.setup()
    useExtensionStore.setState({ catalog: catalog('needs_configuration') })
    useSettingsStore.setState({ enabledToolIds: ['weather_lookup'], isLoaded: true })
    render(<ExtensionsSettings onConfigureTools={vi.fn()} />)
    await user.click(screen.getByRole('button', { name: /Weather Tools/ }))
    expect((screen.getByRole('checkbox', { name: 'Weather lookup' }) as HTMLInputElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: 'Create skill using Weather summary' }) as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getAllByText(/Required settings are missing/).length).toBeGreaterThan(0)
    expect(useSettingsStore.getState().skills).toEqual([selectedExecutorSkill])
  })

  it('validates slash labels and duplicates before saving a generic extension skill', async () => {
    const user = userEvent.setup()
    useExtensionStore.setState({ catalog: catalog('ready') })
    const save = vi.fn(async (draft: Parameters<typeof validateSkillDraft>[0]) => {
      const skill = validateSkillDraft(draft, useSettingsStore.getState().agents)
      if (useSettingsStore.getState().skills.some((item) => item.label === skill.label && item.id !== skill.id)) throw new Error('This slash label already exists.')
      useSettingsStore.setState({ skills: [...useSettingsStore.getState().skills, skill] })
    })
    useSettingsStore.setState({ saveSkill: save })
    render(<ExtensionsSettings onConfigureTools={vi.fn()} />)
    await user.click(screen.getByRole('button', { name: /Weather Tools/ }))
    await user.click(await screen.findByRole('button', { name: 'Create skill using Weather summary' }))
    await user.click(screen.getByRole('button', { name: 'Save skill' }))
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', 'Slash commands must use 2–32 lowercase letters, numbers, or hyphens.')
    await user.type(screen.getByLabelText('Slash command'), 'weather-filter')
    await user.click(screen.getByRole('button', { name: 'Save skill' }))
    expect(await screen.findByText('This slash label already exists.')).toBeTruthy()
    await user.clear(screen.getByLabelText('Slash command'))
    await user.type(screen.getByLabelText('Slash command'), 'weather-new')
    await user.click(screen.getByRole('button', { name: 'Save skill' }))
    expect(useSettingsStore.getState().skills.find((skill) => skill.label === 'weather-new')).toMatchObject({ execution: 'extension', executor: { extensionId: manifest.id, executorId: 'weather_summary' } })
    expect(publishLocalAgentConfiguration).toHaveBeenCalled()
  })
  it('shows manifest-only inventory, detail provenance, trust warning, and tool navigation', async () => {
    const user = userEvent.setup()
    const onConfigureTools = vi.fn()
    render(<ExtensionsSettings onConfigureTools={onConfigureTools} />)

    expect(screen.getByText(/does not execute code or contact package registries/i)).toBeTruthy()
    expect(screen.getByRole('region', { name: 'Needs attention' })).toBeTruthy()
    await user.click(screen.getByRole('button', { name: /Weather Tools/ }))
    expect(screen.getByText('dev.example.weather')).toBeTruthy()
    expect(screen.getByText(/Trusted local code/)).toBeTruthy()
    expect(screen.getByText('revision-1')).toBeTruthy()
    expect(screen.getByText(/Weather lookup/)).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Create skill using Weather summary' })).toBeTruthy()
    expect((screen.getByRole('button', { name: 'Create skill using Weather summary' }) as HTMLButtonElement).disabled).toBe(true)
    await user.click(screen.getByRole('button', { name: 'Manage agents' }))
    expect(onConfigureTools).toHaveBeenCalledOnce()
  })

  it('requires a second click before trusting and enabling a source', async () => {
    const user = userEvent.setup()
    const enable = vi.mocked(useExtensionStore.getState().enable)
    render(<ExtensionsSettings onConfigureTools={vi.fn()} />)
    await user.click(screen.getByRole('button', { name: /Weather Tools/ }))
    await user.click(screen.getByRole('button', { name: 'Review & enable' }))
    expect(enable).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Trust and enable' }))
    expect(enable).toHaveBeenCalledWith('weather-install')
    expect(useSettingsStore.getState().skills).toEqual([selectedExecutorSkill])
  })

  it('shows ready generic executor declarations', async () => {
    const user = userEvent.setup()
    useExtensionStore.setState({ catalog: catalog('ready') })
    render(<ExtensionsSettings onConfigureTools={vi.fn()} />)

    await user.click(screen.getByRole('button', { name: /Weather Tools/ }))
    expect((screen.getByRole('button', { name: 'Create skill using Weather summary' }) as HTMLButtonElement).disabled).toBe(false)
    expect(screen.queryByText(/configuration field\(s\)/)).toBeNull()
  })

  it('preserves an explicit executor selection through reload, disable, and removal', async () => {
    const user = userEvent.setup()
    useExtensionStore.setState({ catalog: catalog('ready') })
    render(<ExtensionsSettings onConfigureTools={vi.fn()} />)
    await user.click(screen.getByRole('button', { name: /Weather Tools/ }))

    for (const [label, confirmation] of [['Reload', 'Confirm reload'], ['Disable', 'Confirm disable'], ['Remove', 'Confirm remove']] as const) {
      await user.click(screen.getByRole('button', { name: label }))
      await user.click(screen.getByRole('button', { name: confirmation }))
    }

    expect(useSettingsStore.getState().skills).toEqual([selectedExecutorSkill])
    expect(useExtensionStore.getState().reload).toHaveBeenCalledWith('weather-install')
    expect(useExtensionStore.getState().disable).toHaveBeenCalledWith('weather-install')
    expect(useExtensionStore.getState().remove).toHaveBeenCalledWith('weather-install')
  })

  it('stores secret plaintext only in the native vault and sends references through management', async () => {
    const user = userEvent.setup()
    const configure = vi.mocked(useExtensionStore.getState().configure)
    useExtensionStore.setState({ catalog: catalog('needs_configuration') })
    render(<ExtensionsSettings onConfigureTools={vi.fn()} />)
    await user.click(screen.getByRole('button', { name: /Weather Tools/ }))
    await user.selectOptions(screen.getByLabelText('Region (required)'), 'eu')
    await user.type(screen.getByLabelText('API token (required)'), 'secret-value')
    await user.click(screen.getByRole('button', { name: 'Save configuration' }))

    const reference = 'forage-extension/weather-install/token'
    expect(invoke).toHaveBeenCalledWith('local_credential_store', { reference, secret: 'secret-value' })
    expect(configure).toHaveBeenCalledWith('weather-install', { region: 'eu' }, { token: reference })
    expect(JSON.stringify(configure.mock.calls)).not.toContain('secret-value')
  })

  it('previews source identity and contributions before registration', async () => {
    const user = userEvent.setup()
    const previewInstall = vi.mocked(useExtensionStore.getState().previewInstall)
    const install = vi.mocked(useExtensionStore.getState().install)
    vi.mocked(openDialog).mockResolvedValueOnce('/extensions/new-weather')
    render(<ExtensionsSettings onConfigureTools={vi.fn()} />)

    await user.click(screen.getByRole('button', { name: 'Install' }))
    await user.click(screen.getByRole('button', { name: 'Choose folder…' }))
    expect(openDialog).toHaveBeenCalledWith(expect.objectContaining({ directory: true, multiple: false }))
    expect(previewInstall).toHaveBeenCalledWith({ kind: 'local', path: '/extensions/new-weather' })
    expect(await screen.findByText(/Installing only records this source/i)).toBeTruthy()
    expect(screen.getByText(/1 tool\(s\), 1 executor\(s\), 1 hook\(s\), 2 setting\(s\)/)).toBeTruthy()
    expect(install).not.toHaveBeenCalled()

    await user.click(screen.getByRole('button', { name: 'Register source' }))
    expect(install).toHaveBeenCalledWith(
      { kind: 'local', path: '/extensions/new-weather' },
      'preview-weather',
    )
  })

  it('does not preview when the folder picker is cancelled', async () => {
    const user = userEvent.setup()
    const previewInstall = vi.mocked(useExtensionStore.getState().previewInstall)
    vi.mocked(openDialog).mockResolvedValueOnce(null)
    render(<ExtensionsSettings onConfigureTools={vi.fn()} />)

    await user.click(screen.getByRole('button', { name: 'Install' }))
    await user.click(screen.getByRole('button', { name: 'Choose folder…' }))
    expect(previewInstall).not.toHaveBeenCalled()
  })

  it('opens the extensions folder and reports failures', async () => {
    const user = userEvent.setup()
    render(<ExtensionsSettings onConfigureTools={vi.fn()} />)

    await user.click(screen.getByRole('button', { name: 'Open folder' }))
    expect(openPath).toHaveBeenCalledWith('/extensions')

    vi.mocked(openPath).mockRejectedValueOnce(new Error('Not allowed to open path /extensions'))
    await user.click(screen.getByRole('button', { name: 'Open folder' }))
    expect((await screen.findByRole('alert')).textContent).toContain('Not allowed to open path')
  })
})
