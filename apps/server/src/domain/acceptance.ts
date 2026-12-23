import { parseEventEnvelope, reduceOutlineEvent, type EventEnvelope, type OutlineState } from '@forage/domain'
import { RepositoryError, hiddenResourceError } from '../errors.js'
import { referencedAssetIds, requireCompatibleEvent, sameEventContent } from './outline.js'

export interface Acknowledgement { eventId: string; revision: number }

export type EventAcceptancePlan =
  /** Every event in the batch was accepted earlier; nothing is written. */
  | { status: 'replayed'; acknowledgements: Acknowledgement[]; currentRevision: number }
  /** The batch was built on an older revision; the device must pull and rebase. */
  | { status: 'rebase_required'; currentRevision: number }
  | {
    status: 'accepted'; acknowledgements: Acknowledgement[]; currentRevision: number
    /** The events to persist, with their assigned revisions, in order. */
    accepted: EventEnvelope[]
    state: OutlineState
  }

export interface EventAcceptanceInput {
  outlineId: string
  currentRevision: number
  documentVersion: number
  schemaEpoch: number
  state: OutlineState
  baseRevision: number
  candidates: EventEnvelope[]
  /** Already accepted events that share an identifier with a candidate. */
  existing: ReadonlyMap<string, EventEnvelope>
  /** Referenced assets that the pushing owner has finished uploading. */
  completedAssetIds: ReadonlySet<string>
}

/** The asset identifiers a batch refers to, so the repository can load their completion state. */
export function assetIdsReferencedBy(events: readonly EventEnvelope[]): string[] {
  return [...new Set(events.flatMap((event) => referencedAssetIds(event.payload)))]
}

function acknowledgeDuplicate(duplicate: EventEnvelope, candidate: EventEnvelope): Acknowledgement {
  if (!sameEventContent(duplicate, candidate)) {
    throw new RepositoryError('conflict', `Event id ${candidate.id} was reused with different content.`)
  }
  return { eventId: duplicate.id, revision: duplicate.revision! }
}

/**
 * Decides the outcome of a pushed batch from state loaded under the outline lock.
 * Duplicates are recognised before the revision check, so a retried batch is acknowledged
 * even after other writers advanced the outline. Performs no I/O.
 */
export function planEventAcceptance(input: EventAcceptanceInput): EventAcceptancePlan {
  const { candidates, existing, currentRevision } = input
  for (const candidate of candidates) {
    if (candidate.outlineId !== input.outlineId) throw hiddenResourceError()
  }
  if (candidates.length > 0 && candidates.every((candidate) => existing.has(candidate.id))) {
    return {
      status: 'replayed', currentRevision,
      acknowledgements: candidates.map((candidate) => acknowledgeDuplicate(existing.get(candidate.id)!, candidate)),
    }
  }
  if (input.baseRevision !== currentRevision) return { status: 'rebase_required', currentRevision }

  let revision = currentRevision
  let state = input.state
  const accepted: EventEnvelope[] = []
  const acknowledgements: Acknowledgement[] = []
  const batch = new Map<string, EventEnvelope>()
  for (const candidate of candidates) {
    const duplicate = existing.get(candidate.id) ?? batch.get(candidate.id)
    if (duplicate) {
      acknowledgements.push(acknowledgeDuplicate(duplicate, candidate))
      continue
    }
    requireCompatibleEvent(candidate, input.documentVersion, input.schemaEpoch)
    for (const assetId of referencedAssetIds(candidate.payload)) {
      if (!input.completedAssetIds.has(assetId)) {
        throw new RepositoryError('conflict', 'The event references an unavailable asset.')
      }
    }
    revision += 1
    const event = parseEventEnvelope({ ...candidate, baseRevision: revision - 1, revision })
    state = reduceOutlineEvent(state, event)
    accepted.push(event)
    batch.set(event.id, event)
    acknowledgements.push({ eventId: event.id, revision })
  }
  return { status: 'accepted', acknowledgements, currentRevision: revision, accepted, state }
}
