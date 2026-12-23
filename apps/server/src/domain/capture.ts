import { parseEventEnvelope, reduceOutlineEvent, type EventEnvelope, type OutlineState } from '@forage/domain'
import type { NotesCreateRequest, NotesCreateResponse } from '@forage/protocol'
import { createOutlineSchema, findSystemNode, queryCanonicalOutline } from '@forage/document'
import { RepositoryError } from '../errors.js'
import { requireLiveCanonicalNode } from './outline.js'

export interface CaptureInput {
  state: OutlineState
  currentRevision: number
  documentVersion: number
  schemaEpoch: number
  principal: { outlineId: string; ownerId: string; tokenId: string }
  request: NotesCreateRequest
  noteId: string
  eventId: string
  createdAt: string
}

export interface CapturePlan {
  event: EventEnvelope
  response: NotesCreateResponse
  state: OutlineState
  revision: number
  noteId: string
  parentId: string
  /** Only a capture that lands directly in the canonical Inbox is eligible for automation. */
  inboxCapture: boolean
}

/** A capture key that was already used replays its response only for identical input. */
export function planCaptureReplay(
  previous: { requestHash: string; response: NotesCreateResponse } | undefined,
  requestHash: string,
): NotesCreateResponse | null {
  if (!previous) return null
  if (previous.requestHash !== requestHash) {
    throw new RepositoryError('idempotency_conflict', 'The idempotency key was already used with different input.')
  }
  return structuredClone(previous.response)
}

/** Resolves the capture's parent and builds the `note.created` event at the next revision. */
export function planCapture(input: CaptureInput): CapturePlan {
  const inbox = findSystemNode(createOutlineSchema().nodeFromJSON(input.state.doc), 'inbox')
  if (!inbox) throw new RepositoryError('conflict', 'The canonical Inbox is unavailable.')
  const parentId = input.request.parentId ?? inbox.id
  requireLiveCanonicalNode(queryCanonicalOutline(input.state), parentId, 'target')
  const revision = input.currentRevision + 1
  const { principal, request, noteId, eventId, createdAt } = input
  const event = parseEventEnvelope({
    id: eventId, outlineId: principal.outlineId, actorId: principal.ownerId,
    deviceId: `api_${principal.tokenId}`, type: 'note.created', eventVersion: 1,
    documentVersion: input.documentVersion, schemaEpoch: input.schemaEpoch,
    baseRevision: input.currentRevision, revision, origin: 'notes_api', occurredAt: createdAt,
    payload: { noteId, parentId, text: request.text, source: request.source, clientCreatedAt: request.clientCreatedAt },
  })
  return {
    event, revision, noteId, parentId,
    state: reduceOutlineEvent(input.state, event),
    response: { noteId, eventId, revision, parentId, origin: 'notes_api', createdAt },
    inboxCapture: parentId === inbox.id,
  }
}
