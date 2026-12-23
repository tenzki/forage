import { useEffect, useState } from 'react'
import { MODEL_PROVIDERS } from '@forage/agent-contracts'
import { TauriServerAgentTransport } from '../../agent/serverExecutor'
import { useSettingsStore } from '../../store/settingsStore'
import { Button } from '../ui/Button'
import { useSettingsNavigation } from './settingsNavigation'
import { useStorageMode } from './useStorageMode'

export function InheritedCompute() {
  const navigation = useSettingsNavigation()
  const localCompute = useSettingsStore((state) => state.localCompute)
  const [summary, setSummary] = useState('Loading inherited compute…')
  // Keyed by the local selection so a change re-reads the mode, as the summary describes both.
  const storage = useStorageMode(localCompute)
  useEffect(() => {
    if (storage.status === 'loading') return
    let active = true
    void (async () => {
      try {
        if (storage.status !== 'ready') throw new Error('Unavailable')
        const mode = storage.mode
        const compute = mode === 'local' ? localCompute : (await new TauriServerAgentTransport().computeProfile()).profile
        if (active) setSummary(`${mode === 'server' ? 'Server' : 'Local'} · ${MODEL_PROVIDERS.find((provider) => provider.id === compute.provider)?.label ?? 'Unsupported provider'} · ${compute.modelId}`)
      } catch { if (active) setSummary('Inherited compute is unavailable. Restore the connection or configure a default in Connection.') }
    })()
    return () => { active = false }
  }, [storage, localCompute])
  return <div className="settings-block settings-inherited-compute" aria-label="Inherited compute"><p>{summary.startsWith('Inherited compute') ? summary : `Inherited compute · ${summary}`}</p><p className="settings-hint settings-footnote">Agents use the workspace default. Changes apply to future runs only.</p>{navigation && <Button variant="ghost" className="settings-text-link" onClick={() => navigation.select('connection')}>Change in Connection →</Button>}</div>
}
