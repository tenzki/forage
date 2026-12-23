import { useEffect, useState } from 'react'
import { storageMode, type StorageMode } from '../../native/serverConnection'

export type StorageModeState =
  | { status: 'loading'; mode: null }
  | { status: 'ready'; mode: StorageMode }
  | { status: 'unavailable'; mode: null }

const LOADING: StorageModeState = { status: 'loading', mode: null }

/**
 * The persisted workspace mode: where the outline and agent runs live.
 *
 * Reads again whenever `revision` changes and reports `loading` until that read settles,
 * so a caller never pairs a new revision with the previous answer. Stays `loading` while
 * `enabled` is false. Each settled read yields a new object, so it can be an effect dependency.
 */
export function useStorageMode(revision: unknown = 0, enabled = true): StorageModeState {
  const [result, setResult] = useState<{ revision: unknown; state: StorageModeState } | null>(null)
  useEffect(() => {
    if (!enabled) return
    let active = true
    storageMode().then(
      (mode) => {
        if (!active) return
        setResult({
          revision,
          state: mode === 'local' || mode === 'server' ? { status: 'ready', mode } : { status: 'unavailable', mode: null },
        })
      },
      () => { if (active) setResult({ revision, state: { status: 'unavailable', mode: null } }) },
    )
    return () => { active = false }
  }, [revision, enabled])
  if (!enabled || !result || !Object.is(result.revision, revision)) return LOADING
  return result.state
}
