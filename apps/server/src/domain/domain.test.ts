// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { createInitialOutlineState, parseEventEnvelope, type EventEnvelope } from '@forage/domain'
import { queryCanonicalOutline, repairSystemNodes } from '@forage/document'
import type { AutomationPolicySet } from '@forage/protocol'
import { resolveMaxAttempts } from './admission'
import { planAutomationAdmissions, type AutomationContext, type AutomationEnvironment } from './automation'
import { planCapture, planCaptureReplay } from './capture'
import { planEventAcceptance } from './acceptance'
import { buildResultCommittedEvent, planPlacement, planResultCommit, requireCommitOwnership } from './result'

const MCP_TOOL = `mcp_s_${'a'.repeat(48)}`
const ASSET = 'c'.repeat(64)

function state() {
  const ids = ['note_inbox', 'note_daily']
  return createInitialOutlineState(repairSystemNodes({
    type: 'doc',
    content: [{ type: 'bulletList', content: [{
      type: 'listItem',
      attrs: { nodeId: 'note_bullet', nodeType: 'user', collapsed: false, bulletKind: 'bullet', completed: false, systemRole: null, dailyDate: null },
      content: [{ type: 'paragraph' }],
    }] }],
  }, () => ids.shift()!).doc)
}

const principal = { outlineId: 'outline', ownerId: 'owner', tokenId: 'token' }
const head = () => ({ state: state(), currentRevision: 4, documentVersion: 1, schemaEpoch: 1 })

function capture(request: { text: string; parentId?: string }) {
  return planCapture({
    ...head(), principal, request, noteId: 'note_new', eventId: 'event_new', createdAt: '2026-01-01T00:00:00.000Z',
  })
}

describe('planCapture', () => {
  it('places a capture in the canonical Inbox at the next revision', () => {
    const plan = capture({ text: 'Hello' })
    expect(plan).toMatchObject({ revision: 5, parentId: 'note_inbox', inboxCapture: true })
    expect(plan.event).toMatchObject({ type: 'note.created', baseRevision: 4, revision: 5, origin: 'notes_api', deviceId: 'api_token' })
    expect(plan.response).toEqual({ noteId: 'note_new', eventId: 'event_new', revision: 5, parentId: 'note_inbox', origin: 'notes_api', createdAt: '2026-01-01T00:00:00.000Z' })
    expect(queryCanonicalOutline(plan.state).resolve('note_new').state).toBe('live')
  })

  it('accepts another live parent without making it an Inbox capture, and refuses a missing one', () => {
    expect(capture({ text: 'Hello', parentId: 'note_bullet' })).toMatchObject({ parentId: 'note_bullet', inboxCapture: false })
    expect(() => capture({ text: 'Hello', parentId: 'note_gone' })).toThrowError(expect.objectContaining({ code: 'target_missing' }))
  })

  it('replays only identical input for a used idempotency key', () => {
    const response = capture({ text: 'Hello' }).response
    expect(planCaptureReplay(undefined, 'hash')).toBeNull()
    expect(planCaptureReplay({ requestHash: 'hash', response }, 'hash')).toEqual(response)
    expect(() => planCaptureReplay({ requestHash: 'hash', response }, 'other')).toThrowError(expect.objectContaining({ code: 'idempotency_conflict' }))
  })
})

describe('resolveMaxAttempts', () => {
  it('gives a run with MCP tools exactly one attempt and bounds every other run', () => {
    expect(resolveMaxAttempts({ effectiveToolIds: ['web_read', MCP_TOOL] }, 5)).toBe(1)
    expect(resolveMaxAttempts({ effectiveToolIds: ['web_read'] }, 5)).toBe(5)
    expect(resolveMaxAttempts({ effectiveToolIds: [] }, 0)).toBe(1)
    expect(resolveMaxAttempts({ effectiveToolIds: [] }, 99)).toBe(20)
  })
})

function automationContext(policy: Partial<AutomationPolicySet['policies'][number]>): AutomationContext {
  return {
    configuration: {
      version: 3, revision: 2,
      agents: [{ id: 'agent', name: 'Agent', description: '', systemPrompt: 'Work.', toolIds: ['web_read'] }],
      skills: [
        { id: 'summarize', label: 'summarize', description: '', systemPrompt: 'Summarize.', agentId: 'agent', requiredToolIds: [] },
        { id: 'research', label: 'research', description: '', systemPrompt: 'Research.', agentId: 'agent', requiredToolIds: [] },
        { id: 'needs_missing_tool', label: 'needs', description: '', systemPrompt: 'x', agentId: 'agent', requiredToolIds: ['not_supported'] },
      ],
      customTools: [], globallyEnabledToolIds: ['web_read'],
    } as unknown as AutomationContext['configuration'],
    policies: { version: 1, revision: 7, enabled: true, policies: [{
      id: 'policy', name: 'Policy', enabled: true, priority: 1, match: { urlTypes: ['webpage'] },
      skillIds: ['summarize', 'needs_missing_tool'], dispatcher: { enabled: false, allowedSkillIds: [] },
      ...policy,
    }] },
    compute: { version: 1, revision: 1, provider: 'openai', modelId: 'gpt-5', credentialRef: 'credential' },
  }
}

function environment(overrides: Partial<AutomationEnvironment> = {}): AutomationEnvironment {
  let next = 0
  return {
    ownerId: 'owner', outlineId: 'outline', supportedToolIds: ['web_read'], mcpInventory: [], maxAttempts: 3,
    credentialConnected: true, newRunId: () => `run_${next += 1}`, ...overrides,
  }
}

const captured = { noteId: 'note_new', text: 'https://example.com/post' }

describe('planAutomationAdmissions', () => {
  it('admits each fixed skill once and skips skills the server cannot run', () => {
    const plan = planAutomationAdmissions({ context: automationContext({}), capture: captured, baseRevision: 5, environment: environment() })
    expect(plan.classification).toBeNull()
    expect(plan.admissions).toHaveLength(1)
    expect(plan.admissions[0]).toMatchObject({
      trigger: 'inbox_automation', triggerIdentity: 'capture:note_new:policy:7:skill:summarize', policyId: 'policy',
      maxAttempts: 3, ownerId: 'owner',
      input: { runtime: 'pi-durable', baseRevision: 5, source: { nodeId: 'note_new' }, target: { parentId: 'note_new' }, effectiveToolIds: ['web_read'] },
    })
  })

  it('admits nothing without published automation, a connected credential, an available model or a matching policy', () => {
    const base = { capture: captured, baseRevision: 5 }
    expect(planAutomationAdmissions({ ...base, context: null, environment: environment() }).admissions).toEqual([])
    expect(planAutomationAdmissions({ ...base, context: automationContext({}), environment: environment({ credentialConnected: false }) })).toEqual({ admissions: [], classification: null })
    const unknownModel = automationContext({})
    unknownModel.compute.modelId = 'no-such-model'
    expect(planAutomationAdmissions({ ...base, context: unknownModel, environment: environment() }).admissions).toEqual([])
    expect(planAutomationAdmissions({ ...base, capture: { noteId: 'n', text: 'no link here' }, context: automationContext({}), environment: environment() }).admissions).toEqual([])
  })

  it('asks for classification for a dispatcher policy and then holds the answer to the allowlist', () => {
    const context = automationContext({ skillIds: ['summarize', 'research', 'needs_missing_tool'], dispatcher: { enabled: true, agentId: 'agent', allowedSkillIds: ['research', 'summarize'] } })
    const request = planAutomationAdmissions({ context, capture: captured, baseRevision: 5, environment: environment() })
    expect(request).toEqual({ admissions: [], classification: { policyId: 'policy', policyRevision: 7, agentId: 'agent', allowedSkillIds: ['research', 'summarize'] } })

    const classified = planAutomationAdmissions({
      context, capture: captured, baseRevision: 5, environment: environment(),
      selectedSkillIds: ['research', 'research', 'needs_missing_tool', 'not_a_skill'], policyRevision: 6,
    })
    expect(classified.classification).toBeNull()
    // The identity uses the revision the capture matched, so a retried classification cannot admit twice.
    expect(classified.admissions.map((admission) => admission.triggerIdentity)).toEqual(['capture:note_new:policy:6:skill:research'])
  })

  it('requests no classification when the dispatcher agent is not published', () => {
    const context = automationContext({ skillIds: ['research'], dispatcher: { enabled: true, agentId: 'ghost', allowedSkillIds: ['research'] } })
    expect(planAutomationAdmissions({ context, capture: captured, baseRevision: 5, environment: environment() })).toEqual({ admissions: [], classification: null })
  })
})

function event(id: string, overrides: Partial<EventEnvelope> = {}): EventEnvelope {
  return parseEventEnvelope({
    id, outlineId: 'outline', actorId: 'owner', deviceId: 'device', type: 'shortcut.deleted', eventVersion: 1,
    documentVersion: 1, schemaEpoch: 1, baseRevision: 4, origin: 'desktop', occurredAt: '2026-01-01T00:00:00.000Z',
    payload: { shortcutId: id }, ...overrides,
  })
}

function acceptance(candidates: EventEnvelope[], overrides: Partial<Parameters<typeof planEventAcceptance>[0]> = {}) {
  return planEventAcceptance({
    outlineId: 'outline', ...head(), baseRevision: 4, candidates,
    existing: new Map(), completedAssetIds: new Set(), ...overrides,
  })
}

describe('planEventAcceptance', () => {
  const accepted = (id: string, revision: number) => parseEventEnvelope({ ...event(id), baseRevision: revision - 1, revision })

  it('assigns contiguous revisions to a fresh batch', () => {
    const plan = acceptance([event('a'), event('b')])
    expect(plan).toMatchObject({ status: 'accepted', currentRevision: 6, acknowledgements: [{ eventId: 'a', revision: 5 }, { eventId: 'b', revision: 6 }] })
    expect(plan.status === 'accepted' && plan.accepted.map((entry) => [entry.baseRevision, entry.revision])).toEqual([[4, 5], [5, 6]])
  })

  it('reports a stale base as rebase_required', () => {
    expect(acceptance([event('a')], { baseRevision: 3 })).toEqual({ status: 'rebase_required', currentRevision: 4 })
    expect(acceptance([], { baseRevision: 3 })).toEqual({ status: 'rebase_required', currentRevision: 4 })
  })

  it('recognises a fully accepted batch before checking the revision', () => {
    const existing = new Map([['a', accepted('a', 2)], ['b', accepted('b', 3)]])
    expect(acceptance([event('a'), event('b')], { baseRevision: 1, existing })).toEqual({
      status: 'replayed', currentRevision: 4, acknowledgements: [{ eventId: 'a', revision: 2 }, { eventId: 'b', revision: 3 }],
    })
  })

  it('acknowledges the duplicates of a partially duplicated batch and accepts the rest', () => {
    const existing = new Map([['a', accepted('a', 4)]])
    const plan = acceptance([event('a'), event('b'), event('b')], { existing })
    expect(plan).toMatchObject({
      status: 'accepted', currentRevision: 5,
      acknowledgements: [{ eventId: 'a', revision: 4 }, { eventId: 'b', revision: 5 }, { eventId: 'b', revision: 5 }],
    })
    expect(plan.status === 'accepted' && plan.accepted.map((entry) => entry.id)).toEqual(['b'])
    // The partially duplicated batch is still stale when its base is.
    expect(acceptance([event('a'), event('b')], { existing, baseRevision: 3 })).toEqual({ status: 'rebase_required', currentRevision: 4 })
  })

  it('refuses a reused identifier, an unsupported version, another outline and an unfinished asset', () => {
    const existing = new Map([['a', accepted('a', 4)]])
    expect(() => acceptance([event('a', { payload: { shortcutId: 'different' } })], { existing })).toThrowError(expect.objectContaining({ code: 'conflict' }))
    expect(() => acceptance([event('a', { documentVersion: 2 })])).toThrowError(expect.objectContaining({ code: 'upgrade_required' }))
    expect(() => acceptance([event('a')], { schemaEpoch: 2 })).toThrowError(expect.objectContaining({ code: 'upgrade_required' }))
    expect(() => acceptance([event('a', { outlineId: 'other' })])).toThrowError(expect.objectContaining({ code: 'authorization_denied' }))
    const withAsset = event('a', { type: 'asset.reference_added', payload: { assetId: ASSET, alt: 'Alt' } })
    expect(() => acceptance([withAsset])).toThrowError(expect.objectContaining({ code: 'conflict', message: 'The event references an unavailable asset.' }))
    expect(acceptance([withAsset], { completedAssetIds: new Set([ASSET]) }).status).toBe('accepted')
  })
})

const run = { id: 'run-1', outlineId: 'outline', ownerId: 'owner', skillId: 'skill', sourceNodeId: 'note_bullet' }
const sources = (count: number) => Array.from({ length: count }, (_, index) => ({ url: `https://example.com/${index}`, label: `Source ${index}` }))
const build = (overrides: Record<string, unknown> = {}) => ({
  run, targetNodeId: 'note_inbox', instanceId: 'instance', eventId: 'event_result', occurredAt: '2026-01-01T00:00:00.000Z',
  completedAssetIds: new Set<string>(), ...overrides,
})

describe('buildResultCommittedEvent', () => {
  it('assigns stable node identifiers and caps provenance sources', () => {
    const built = buildResultCommittedEvent({
      ...build(), head: head(),
      result: { version: 1, nodes: [{ type: 'text', text: 'Root', children: [{ type: 'text', text: 'Child' }] }], sources: sources(25) },
    })
    expect(built.settled).toEqual({ firstRevision: 5, lastRevision: 5, rootNoteIds: ['note_run-1_0'] })
    expect(built.event).toMatchObject({ type: 'agent.result_committed', eventVersion: 1, baseRevision: 4, revision: 5, actorId: 'owner', deviceId: 'agent_instance' })
    expect(built.event.agentProvenance?.sourceUrls).toHaveLength(20)
    expect((built.event.payload as { sources: unknown[] }).sources).toHaveLength(25)
  })

  it('marks a replacing revision as event version 2', () => {
    const built = buildResultCommittedEvent({
      ...build({ replaces: { runId: 'run-0', rootNoteIds: ['note_run-0_0'] } }), head: head(),
      result: { version: 1, nodes: [{ type: 'text', text: 'Root' }], sources: [] },
    })
    expect(built.event.eventVersion).toBe(2)
    expect(built.event.payload).toMatchObject({ replaces: { runId: 'run-0' } })
  })

  it('refuses an unfinished image asset and a result with no text root', () => {
    const image = { version: 1 as const, nodes: [{ type: 'text' as const, text: 'Root' }, { type: 'image' as const, assetId: ASSET, alt: 'Alt' }], sources: [] }
    expect(() => buildResultCommittedEvent({ ...build(), head: head(), result: image }))
      .toThrowError(expect.objectContaining({ code: 'conflict', message: 'Structured result references an unavailable asset.' }))
    expect(buildResultCommittedEvent({ ...build({ completedAssetIds: new Set([ASSET]) }), head: head(), result: image }).settled.rootNoteIds).toEqual(['note_run-1_0'])
    const onlyImage = { version: 1 as const, nodes: [{ type: 'image' as const, assetId: ASSET, alt: 'Alt' }], sources: [] }
    expect(() => buildResultCommittedEvent({ ...build({ completedAssetIds: new Set([ASSET]) }), head: head(), result: onlyImage }))
      .toThrowError(expect.objectContaining({ message: 'Structured result must contain a text root.' }))
  })
})

describe('planResultCommit and planPlacement', () => {
  const result = { version: 1 as const, nodes: [{ type: 'text' as const, text: 'Root' }], sources: sources(25) }

  it('retains output unplaced when the target is gone and places it when it is live', () => {
    expect(planResultCommit({ ...build({ targetNodeId: 'note_gone' }), head: head(), result })).toEqual({ placement: 'unplaced', reason: 'target_missing' })
    const placed = planResultCommit({ ...build(), head: head(), result })
    expect(placed.placement === 'placed' && queryCanonicalOutline(placed.state).resolve('note_run-1_0').state).toBe('live')
  })

  it('distinguishes a lost lease from a pending cancellation', () => {
    expect(() => requireCommitOwnership({ status: 'running', leaseOwner: 'other', cancelRequested: false }, 'worker')).toThrowError(expect.objectContaining({ code: 'lease_lost' }))
    expect(() => requireCommitOwnership({ status: 'retry_wait', leaseOwner: 'worker', cancelRequested: false }, 'worker')).toThrowError(expect.objectContaining({ code: 'lease_lost' }))
    expect(() => requireCommitOwnership({ status: 'running', leaseOwner: 'worker', cancelRequested: true }, 'worker')).toThrowError(expect.objectContaining({ code: 'run_cancelled' }))
    expect(() => requireCommitOwnership({ status: 'running', leaseOwner: 'worker', cancelRequested: false }, 'worker')).not.toThrow()
  })

  it('places a retained result once, with the same source cap as a worker commit', () => {
    const output = { resultIdentity: 'result:run-1', result }
    const waiting = { ...run, status: 'completed_unplaced', result: null }
    const plan = planPlacement({ ...build({ targetNodeId: 'note_bullet' }), head: head(), run: waiting, output })
    expect(plan).toMatchObject({ kind: 'place', resultIdentity: 'result:run-1', settled: { firstRevision: 5 } })
    expect(plan.kind === 'place' && plan.event.agentProvenance?.sourceUrls).toHaveLength(20)

    const settled = { firstRevision: 3, lastRevision: 3, rootNoteIds: ['note_run-1_0'] }
    expect(planPlacement({ ...build(), head: head(), run: { ...waiting, status: 'completed', result: settled }, output })).toEqual({ kind: 'already_placed', result: settled })
    expect(() => planPlacement({ ...build(), head: head(), run: { ...waiting, status: 'failed' }, output })).toThrowError(expect.objectContaining({ message: 'Run output is not awaiting placement.' }))
    expect(() => planPlacement({ ...build(), head: head(), run: waiting, output: null })).toThrowError(expect.objectContaining({ message: 'Persisted run output is unavailable.' }))
    expect(() => planPlacement({ ...build({ targetNodeId: 'note_gone' }), head: head(), run: waiting, output })).toThrowError(expect.objectContaining({ code: 'target_missing' }))
  })
})
