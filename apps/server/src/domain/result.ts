import { parseEventEnvelope, reduceOutlineEvent, type EventEnvelope, type OutlineState } from '@forage/domain'
import { queryCanonicalOutline } from '@forage/document'
import {
  parseStructuredResult, requireStructuredResultV1, type RunStatus, type StructuredResult, type StructuredResultV1,
} from '@forage/agent-contracts'
import { DomainError, RepositoryError } from '../errors.js'
import type { AgentRunResult, CallVersion } from '../agentStore.js'
import { requireLiveCanonicalNode } from './outline.js'

/** Provenance keeps at most this many source URLs per result event. */
export const MAX_PROVENANCE_SOURCE_URLS = 20

export interface ResultRun {
  id: string
  outlineId: string
  ownerId: string
  skillId: string
  sourceNodeId?: string
}

export interface OutlineHead {
  state: OutlineState
  currentRevision: number
  documentVersion: number
  schemaEpoch: number
}

type AssignedNode =
  | { type: 'text'; nodeId: string; text: string; children?: AssignedNode[] }
  | { type: 'image'; assetId: string; alt: string }

function assignResultNodeIds(nodes: StructuredResultV1['nodes'], runId: string, prefix = ''): AssignedNode[] {
  return nodes.map((node, index) => node.type === 'image' ? node : ({
    type: 'text' as const,
    nodeId: `note_${runId}_${prefix}${index}`.slice(0, 128),
    text: node.text,
    ...(node.children?.length ? { children: assignResultNodeIds(node.children, runId, `${prefix}${index}_`) } : {}),
  }))
}

/** The image assets a structured result places, so the repository can load their completion state. */
export function resultImageAssetIds(result: StructuredResult): string[] {
  const found = new Set<string>()
  const visit = (nodes: StructuredResult['nodes']): void => nodes.forEach((node) => {
    if (node.type === 'image') found.add(node.assetId)
    else if (node.children) visit(node.children)
  })
  visit(result.nodes)
  return [...found]
}

/** Validates stored or freshly produced output as a placeable structured result. */
export function placeableResult(raw: unknown): StructuredResultV1 {
  return requireStructuredResultV1(parseStructuredResult(raw))
}

/** A worker may settle a run only while it holds the lease and no cancellation is pending. */
export function requireCommitOwnership(
  run: { status: RunStatus | string; leaseOwner: string | null; cancelRequested: boolean },
  workerId: string,
): void {
  if (run.status !== 'running' || run.leaseOwner !== workerId) throw new DomainError('lease_lost', 'Run lease was lost.')
  if (run.cancelRequested) throw new DomainError('run_cancelled', 'Run cancellation was requested.')
}

/**
 * Builds the single `agent.result_committed` event that places a structured result under a
 * target at the next outline revision. Performs no I/O.
 */
export function buildResultCommittedEvent(input: {
  run: ResultRun
  result: StructuredResultV1
  targetNodeId: string
  head: Omit<OutlineHead, 'state'>
  instanceId: string
  eventId: string
  occurredAt: string
  /** Image assets of the result that the run's owner has finished uploading. */
  completedAssetIds: ReadonlySet<string>
  /** The call's previous placed version, which a later turn replaces in the same event. */
  replaces?: CallVersion | null
}): { event: EventEnvelope; settled: AgentRunResult } {
  const { run, result, head } = input
  for (const assetId of resultImageAssetIds(result)) {
    if (!input.completedAssetIds.has(assetId)) {
      throw new RepositoryError('conflict', 'Structured result references an unavailable asset.')
    }
  }
  const nodes = assignResultNodeIds(result.nodes, run.id)
  const rootNoteIds = nodes.flatMap((node) => node.type === 'text' ? [node.nodeId] : [])
  if (!rootNoteIds.length) throw new RepositoryError('conflict', 'Structured result must contain a text root.')
  const revision = head.currentRevision + 1
  const replaces = input.replaces ?? null
  const event = parseEventEnvelope({
    id: input.eventId, outlineId: run.outlineId, actorId: run.ownerId, deviceId: `agent_${input.instanceId}`,
    type: 'agent.result_committed', eventVersion: replaces ? 2 : 1,
    documentVersion: head.documentVersion, schemaEpoch: head.schemaEpoch,
    baseRevision: head.currentRevision, revision, origin: 'agent',
    agentProvenance: {
      runId: run.id, skillId: run.skillId, ...(run.sourceNodeId ? { sourceNodeId: run.sourceNodeId } : {}),
      sourceUrls: result.sources.map((source) => source.url).slice(0, MAX_PROVENANCE_SOURCE_URLS),
    },
    changeGroupId: `run_${run.id}`.slice(0, 128), occurredAt: input.occurredAt,
    payload: { runId: run.id, targetNodeId: input.targetNodeId, nodes, sources: result.sources, ...(replaces ? { replaces } : {}) },
  })
  return { event, settled: { firstRevision: revision, lastRevision: revision, rootNoteIds } }
}

export type ResultCommitPlan =
  | { placement: 'unplaced'; reason: string }
  | { placement: 'placed'; event: EventEnvelope; settled: AgentRunResult; state: OutlineState }

/** A worker's commit: place under the run's target when it is live, otherwise retain the output unplaced. */
export function planResultCommit(input: {
  run: ResultRun
  result: StructuredResultV1
  targetNodeId: string
  head: OutlineHead
  instanceId: string
  eventId: string
  occurredAt: string
  completedAssetIds: ReadonlySet<string>
  replaces?: CallVersion | null
}): ResultCommitPlan {
  const target = queryCanonicalOutline(input.head.state).resolve(input.targetNodeId)
  if (target.state !== 'live') return { placement: 'unplaced', reason: `target_${target.state}` }
  const built = buildResultCommittedEvent(input)
  return { placement: 'placed', ...built, state: reduceOutlineEvent(input.head.state, built.event) }
}

export type PlacementPlan =
  | { kind: 'already_placed'; result: AgentRunResult }
  | { kind: 'place'; event: EventEnvelope; settled: AgentRunResult; state: OutlineState; resultIdentity: string }

/** A later, explicit placement of a retained result under a destination the owner chose. */
export function planPlacement(input: {
  run: ResultRun & { status: RunStatus | string; result: AgentRunResult | null }
  output: { resultIdentity: string; result: unknown } | null
  targetNodeId: string
  head: OutlineHead
  instanceId: string
  eventId: string
  occurredAt: string
  completedAssetIds: ReadonlySet<string>
}): PlacementPlan {
  const { run } = input
  if (run.result) return { kind: 'already_placed', result: structuredClone(run.result) }
  if (run.status !== 'completed_unplaced') throw new RepositoryError('conflict', 'Run output is not awaiting placement.')
  if (!input.output) throw new RepositoryError('conflict', 'Persisted run output is unavailable.')
  const result = placeableResult(input.output.result)
  requireLiveCanonicalNode(queryCanonicalOutline(input.head.state), input.targetNodeId, 'target')
  const built = buildResultCommittedEvent({ ...input, result })
  return {
    kind: 'place', ...built, resultIdentity: input.output.resultIdentity,
    state: reduceOutlineEvent(input.head.state, built.event),
  }
}
