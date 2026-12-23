import { replayOutlineEvents, sha256Hex, type OutlineState } from '@forage/domain'
import { hasErrorCode } from '../native/invoke'
import type { ReplayInput, StoredCheckpoint } from '../persistence/eventStore'

export interface AdoptionProgress {
  phase: 'replaying' | 'seeding' | 'settling'
  assetCount: number
}

export interface AdoptionRepository {
  loadReplayInput(outlineId: string): Promise<ReplayInput | null>
  seedOutline(state: OutlineState): Promise<{ outlineId: string; revision: number; integrityHash: string }>
  /** The copy whose answer never arrived, if there is one. */
  seedAttempt(outlineId: string): Promise<StoredCheckpoint | null>
  setSeedAttempt(attempt: StoredCheckpoint | null): Promise<void>
  /** Settles the copied events and forgets the attempt, in one transaction. */
  markSeeded(outlineId: string, checkpoint: StoredCheckpoint): Promise<void>
}

interface DocumentNodeJson {
  attrs?: Record<string, unknown>
  content?: DocumentNodeJson[]
}

function referencedAssetCount(state: OutlineState): number {
  const found = new Set<string>()
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) { value.forEach(visit); return }
    if (!value || typeof value !== 'object') return
    for (const [key, entry] of Object.entries(value)) {
      if (key === 'assetId' && typeof entry === 'string') found.add(entry)
      else visit(entry)
    }
  }
  visit(state as unknown as DocumentNodeJson)
  return found.size
}

/** Answers that prove the server does not hold the copy, and that repeating it cannot help. */
const COPY_REFUSALS = [
  'outline_already_seeded', 'conflict', 'invalid_request', 'request_too_large',
  'asset_unavailable', 'asset_hash_mismatch',
]

/**
 * Makes this device's local outline the content of a freshly claimed server outline.
 *
 * The outbox is settled only after the server has accepted the seed, so a failure at any
 * earlier point leaves the device in local mode with its pending events intact. Edits made
 * while the copy runs are not part of it, so they stay in the outbox.
 *
 * The server may accept a copy whose answer never arrives. It recognizes only an identical
 * repetition, so an unanswered copy is sent again as it was, whatever changed since.
 */
export async function adoptLocalOutline(
  repository: AdoptionRepository,
  outlineId: string,
  onProgress?: (progress: AdoptionProgress) => void,
): Promise<{ revision: number; integrityHash: string; assetCount: number }> {
  onProgress?.({ phase: 'replaying', assetCount: 0 })
  const unanswered = await repository.seedAttempt(outlineId)
  if (unanswered) {
    try {
      return await sendCopy(repository, unanswered, onProgress)
    } catch (error) {
      if (!COPY_REFUSALS.some((code) => hasErrorCode(error, code))) throw error
      await repository.setSeedAttempt(null)
      if (hasErrorCode(error, 'outline_already_seeded')) throw error
    }
  }
  const replay = await repository.loadReplayInput(outlineId)
  if (!replay) throw new Error('This device has no local outline to copy.')
  const state = replayOutlineEvents(replay.state, replay.events)
  const stateJson = JSON.stringify(state)
  const copy: StoredCheckpoint = {
    id: `checkpoint_${crypto.randomUUID()}`,
    outlineId,
    documentVersion: replay.checkpoint.documentVersion,
    schemaEpoch: state.schemaEpoch,
    localSequence: replay.latestLocalSequence ?? replay.checkpoint.localSequence,
    serverRevision: 0,
    stateJson,
    // The native store verifies the stored text. The server's hash covers its canonical form.
    integrityHash: await sha256Hex(stateJson),
    createdAt: new Date().toISOString(),
  }
  await repository.setSeedAttempt(copy)
  return sendCopy(repository, copy, onProgress)
}

async function sendCopy(
  repository: AdoptionRepository,
  copy: StoredCheckpoint,
  onProgress?: (progress: AdoptionProgress) => void,
): Promise<{ revision: number; integrityHash: string; assetCount: number }> {
  const state = JSON.parse(copy.stateJson) as OutlineState
  const assetCount = referencedAssetCount(state)
  onProgress?.({ phase: 'seeding', assetCount })
  const seeded = await repository.seedOutline(state)
  onProgress?.({ phase: 'settling', assetCount })
  await repository.markSeeded(copy.outlineId, { ...copy, serverRevision: seeded.revision })
  return { revision: seeded.revision, integrityHash: seeded.integrityHash, assetCount }
}
