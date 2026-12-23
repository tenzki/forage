import { describe, expect, it, vi } from 'vitest'
import { DesktopSyncEngine, type SyncRepository, type SyncTransport } from './syncEngine'
import type { EventEnvelope, OutlineState } from '@forage/domain'
import { canonicalJson, reduceOutlineEvent, replayOutlineEvents, sha256Hex, sha256HexSync } from '@forage/domain'
import { EditorState } from '@tiptap/pm/state'
import {
  captureStepBatch,
  createOutlineSchema,
  createReplayOutlineSchema,
  deserializeStep,
  documentChangeSteps,
  repairSystemNodes,
} from '@forage/document'

const initialState: OutlineState = {
  doc: {
    type: 'doc', content: [{ type: 'bulletList', content: [{
      type: 'listItem',
      attrs: { nodeId: 'inbox', nodeType: 'user', collapsed: false, bulletKind: 'bullet', completed: false },
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Inbox' }] }],
    }] }],
  },
  trash: [], shortcuts: [], schemaEpoch: 1,
}

function noteEvent(id: string, noteId: string, revision?: number): EventEnvelope {
  return {
    id, outlineId: 'outline-1', actorId: 'owner-1', deviceId: 'device-1',
    type: 'note.created', eventVersion: 1, documentVersion: 1, schemaEpoch: 1,
    baseRevision: revision ? revision - 1 : 0, revision, origin: 'desktop',
    occurredAt: '2026-08-30T12:00:00.000Z',
    payload: { noteId, parentId: 'inbox', text: noteId },
  }
}

function repository(mode: 'local' | 'server'): SyncRepository & { calls: Record<string, ReturnType<typeof vi.fn>> } {
  type TestCommit = {
    pulledEvents: EventEnvelope[]
    replacements: Array<{ originalId: string; event: EventEnvelope }>
    pulledRevision: number
    acknowledgements: Array<[string, number]>
  }
  const calls = {
    saveCheckpoint: vi.fn(async (_checkpoint: unknown) => undefined),
    append: vi.fn(async (_event: unknown) => 1),
    acknowledge: vi.fn(async (_outlineId: string, _acknowledgements: Array<[string, number]>) => undefined),
    supersede: vi.fn(async (_eventId: string, _replacementId: string) => undefined),
    recordPulled: vi.fn(async (_outlineId: string, _revision: number) => undefined),
    commitRebase: vi.fn(async (_outlineId: string, _commit: TestCommit) => undefined),
  }
  calls.commitRebase.mockImplementation(async (_outlineId: string, commit: TestCommit) => {
    for (const event of commit.pulledEvents) await calls.append(event)
    for (const replacement of commit.replacements) {
      await calls.append(replacement.event)
      await calls.supersede(replacement.originalId, replacement.event.id)
    }
    await calls.recordPulled('outline-1', commit.pulledRevision)
    await calls.acknowledge('outline-1', commit.acknowledgements)
  })
  return {
    calls,
    storageMode: async () => mode,
    loadReplayInput: async () => null,
    eventsAfter: async () => [],
    commitRebase: calls.commitRebase,
    saveCheckpoint: calls.saveCheckpoint,
    append: calls.append,
    pending: async () => [],
    acknowledge: calls.acknowledge,
    supersede: calls.supersede,
    syncState: async () => ({ lastAckedRevision: 0, lastPulledRevision: 0 }),
    recordPulled: calls.recordPulled,
  }
}

const status = {
  instanceId: 'instance-1', apiVersions: [1], eventVersions: { 'note.created': [1] },
  agentOriginVersions: [1], minimumAgentClientVersion: '0.1.0',
  documentSchemaVersion: 1, minimumClientVersion: '0.1.0',
}

describe('desktop synchronization state machine', () => {
  it('makes no network request in explicit local-only mode', async () => {
    const repo = repository('local')
    const transport = { status: vi.fn() } as unknown as SyncTransport
    const engine = new DesktopSyncEngine(repo, transport)
    await engine.sync()
    expect(engine.state.kind).toBe('local-only')
    expect(transport.status).not.toHaveBeenCalled()
  })

  it('bootstraps a new device from a compatible checkpoint and reaches up-to-date', async () => {
    const repo = repository('server')
    const transport: SyncTransport = {
      status: async () => status,
      checkpoint: async () => ({
        checkpoint: { id: 'checkpoint-1', outlineId: 'outline-1', documentVersion: 1,
          schemaEpoch: 1, revision: 0, integrityHash: await sha256Hex(canonicalJson(initialState)), state: initialState },
      }),
      pull: async () => ({ events: [], currentRevision: 0, nextAfterRevision: null }),
      push: async () => { throw new Error('no pending events') },
    }
    const states: string[] = []
    const engine = new DesktopSyncEngine(repo, transport, (state) => states.push(state.kind))
    await engine.sync()

    expect(states).toEqual(['connecting', 'syncing', 'up-to-date'])
    expect(repo.calls.saveCheckpoint).toHaveBeenCalledOnce()
  })

  it('learns from the status response whether the server offers a stream', async () => {
    const bootstrap = async () => ({
      checkpoint: { id: 'checkpoint-1', outlineId: 'outline-1', documentVersion: 1,
        schemaEpoch: 1, revision: 0, integrityHash: await sha256Hex(canonicalJson(initialState)), state: initialState },
    })
    const transport = (streamVersions?: number[]): SyncTransport => ({
      status: async () => ({ ...status, ...(streamVersions ? { streamVersions } : {}) }),
      checkpoint: bootstrap,
      pull: async () => ({ events: [], currentRevision: 0, nextAfterRevision: null }),
      push: async () => { throw new Error('no pending events') },
    })

    const streaming = new DesktopSyncEngine(repository('server'), transport([1]))
    expect(streaming.streamSupported).toBeNull()
    await streaming.sync()
    expect(streaming.streamSupported).toBe(true)

    const older = new DesktopSyncEngine(repository('server'), transport())
    await older.sync()
    expect(older.streamSupported).toBe(false)

    const future = new DesktopSyncEngine(repository('server'), transport([2]))
    await future.sync()
    expect(future.streamSupported).toBe(false)
  })

  it('exposes an atomic agent result pulled during the synchronization', async () => {
    const repo = repository('server')
    const resultEvent: EventEnvelope = {
      id: 'agent-result-1', outlineId: 'outline-1', actorId: 'owner-1', deviceId: 'agent-server-1',
      type: 'agent.result_committed', eventVersion: 1, documentVersion: 1, schemaEpoch: 1,
      baseRevision: 0, revision: 1, origin: 'agent', occurredAt: '2026-09-13T12:00:00.000Z',
      changeGroupId: 'run_run-1',
      agentProvenance: { runId: 'run-1', skillId: 'research', sourceNodeId: 'inbox', sourceUrls: [] },
      payload: {
        runId: 'run-1', targetNodeId: 'inbox',
        nodes: [{ type: 'text', nodeId: 'result-node-1', text: 'Agent result' }],
        sources: [],
      },
    }
    const transport: SyncTransport = {
      status: async () => ({ ...status, eventVersions: { 'agent.result_committed': [1] } }),
      checkpoint: async () => ({ checkpoint: {
        id: 'checkpoint-1', outlineId: 'outline-1', documentVersion: 1, schemaEpoch: 1,
        revision: 0, integrityHash: await sha256Hex(canonicalJson(initialState)), state: initialState,
      } }),
      pull: async () => ({ events: [resultEvent], currentRevision: 1, nextAfterRevision: null }),
      push: async () => { throw new Error('no pending events') },
    }

    const engine = new DesktopSyncEngine(repo, transport)
    await engine.sync()

    expect(engine.state).toEqual({ kind: 'up-to-date', revision: 1 })
    expect(engine.historyInvalidated).toBe(false)
    expect(engine.appliedEvents).toEqual([resultEvent])
  })

  it('accepts a replacing agent result as version 2 and refuses unknown agent versions', async () => {
    const replacing: EventEnvelope = {
      id: 'agent-result-2', outlineId: 'outline-1', actorId: 'owner-1', deviceId: 'agent-server-1',
      type: 'agent.result_committed', eventVersion: 2, documentVersion: 1, schemaEpoch: 1,
      baseRevision: 0, revision: 1, origin: 'agent', occurredAt: '2026-09-13T12:00:00.000Z',
      changeGroupId: 'run_run-2',
      agentProvenance: { runId: 'run-2', skillId: 'research', sourceNodeId: 'inbox', sourceUrls: [] },
      payload: {
        runId: 'run-2', targetNodeId: 'inbox',
        nodes: [{ type: 'text', nodeId: 'result-node-2', text: 'Version 2' }],
        sources: [], replaces: { runId: 'run-1', rootNoteIds: ['result-node-1'] },
      },
    }
    const transport = (event: EventEnvelope): SyncTransport => ({
      status: async () => ({ ...status, eventVersions: { 'agent.result_committed': [1, 2] } }),
      checkpoint: async () => ({ checkpoint: {
        id: 'checkpoint-1', outlineId: 'outline-1', documentVersion: 1, schemaEpoch: 1,
        revision: 0, integrityHash: await sha256Hex(canonicalJson(initialState)), state: initialState,
      } }),
      pull: async () => ({ events: [event], currentRevision: 1, nextAfterRevision: null }),
      push: async () => { throw new Error('no pending events') },
    })

    const engine = new DesktopSyncEngine(repository('server'), transport(replacing))
    await engine.sync()
    expect(engine.state).toEqual({ kind: 'up-to-date', revision: 1 })
    expect(engine.appliedEvents).toEqual([replacing])

    const future = new DesktopSyncEngine(repository('server'), transport({ ...replacing, eventVersion: 3 } as EventEnvelope))
    const failure = await future.sync().then(() => null, (error: unknown) => error)
    expect(future.state.kind).not.toBe('up-to-date')
    expect(String(failure ?? JSON.stringify(future.state))).toMatch(/version/i)
  })

  it('pushes nothing and pulls from revision 0 after a seed', async () => {
    const repo = repository('server')
    // After adoption the device already holds the seeded state at revision 0 and its
    // outbox is settled, so the first sync must not re-push the local history.
    repo.loadReplayInput = async () => ({
      checkpoint: {
        id: 'checkpoint-seed', outlineId: 'outline-1', documentVersion: 1, schemaEpoch: 1,
        localSequence: 7, serverRevision: 0, stateJson: JSON.stringify(initialState),
        integrityHash: await sha256Hex(canonicalJson(initialState)),
        createdAt: '2026-09-12T12:00:00.000Z',
      },
      state: initialState,
      events: [],
    })
    const pull = vi.fn(async () => ({ events: [], currentRevision: 0, nextAfterRevision: null }))
    const transport: SyncTransport = {
      status: async () => status,
      // The engine reads the server checkpoint to learn the outline id, then skips the
      // bootstrap branch because this device already has a replay for it.
      checkpoint: async () => ({
        checkpoint: {
          id: 'checkpoint-server', outlineId: 'outline-1', documentVersion: 1, schemaEpoch: 1,
          revision: 0, integrityHash: await sha256Hex(canonicalJson(initialState)), state: initialState,
        },
      }),
      pull,
      push: vi.fn(async () => { throw new Error('nothing may be pushed after a seed') }),
    } as unknown as SyncTransport

    const engine = new DesktopSyncEngine(repo, transport)
    await engine.sync()

    expect(engine.state.kind).toBe('up-to-date')
    expect(transport.push).not.toHaveBeenCalled()
    expect(pull).toHaveBeenCalledWith(0, 100)
    expect(repo.calls.saveCheckpoint).not.toHaveBeenCalled()
  })

  it('does not append or acknowledge an unknown agent-origin event version', async () => {
    const repo = repository('server')
    const incompatible: EventEnvelope = {
      ...noteEvent('agent-event', 'agent-note', 1),
      eventVersion: 2, origin: 'agent',
      agentProvenance: { runId: 'run-1', skillId: 'skill-1', sourceNodeId: 'inbox', sourceUrls: [] },
    }
    const transport: SyncTransport = {
      status: async () => status,
      checkpoint: async () => ({ checkpoint: {
        id: 'checkpoint-1', outlineId: 'outline-1', documentVersion: 1, schemaEpoch: 1,
        revision: 0, integrityHash: await sha256Hex(canonicalJson(initialState)), state: initialState,
      } }),
      pull: async () => ({ events: [incompatible], currentRevision: 1, nextAfterRevision: null }),
      push: async () => { throw new Error('no pending events') },
    }
    const engine = new DesktopSyncEngine(repo, transport)
    await engine.sync()
    expect(engine.state.kind).toBe('upgrade-required')
    expect(repo.calls.append).not.toHaveBeenCalled()
    expect(repo.calls.recordPulled).not.toHaveBeenCalled()
  })

  it('automatically supersedes and retries an independent pending note after a stale push', async () => {
    const repo = repository('server')
    const pending = noteEvent('local-event', 'local-note')
    repo.loadReplayInput = async () => ({
      checkpoint: { id: 'checkpoint-local', outlineId: 'outline-1', documentVersion: 1,
        schemaEpoch: 1, localSequence: 0, serverRevision: 0, stateJson: JSON.stringify(initialState),
        integrityHash: 'a'.repeat(64), createdAt: '2026-08-30T12:00:00.000Z' },
      state: initialState, events: [],
    })
    repo.pending = async () => [{ localSequence: 1, id: pending.id, outlineId: pending.outlineId,
      baseRevision: 0, serverRevision: null, envelope: pending, status: 'pending',
      supersededBy: null, createdAt: pending.occurredAt }]
    let pushes = 0
    const remote = noteEvent('remote-event', 'remote-note', 1)
    const transport: SyncTransport = {
      status: async () => status,
      checkpoint: async () => ({
        checkpoint: { id: 'checkpoint-1', outlineId: 'outline-1', documentVersion: 1,
          schemaEpoch: 1, revision: 0, integrityHash: await sha256Hex(canonicalJson(initialState)), state: initialState },
      }),
      pull: async (after) => after === 0
        ? { events: [remote], currentRevision: 1, nextAfterRevision: null }
        : { events: [], currentRevision: 1, nextAfterRevision: null },
      push: async (_base, events) => {
        pushes += 1
        if (pushes === 1) return { status: 'rebase_required', currentRevision: 1, pullAfterRevision: 0 }
        return { status: 'accepted', acknowledgements: [{ eventId: events[0].id, revision: 2 }], currentRevision: 2 }
      },
    }

    const engine = new DesktopSyncEngine(repo, transport)
    await engine.sync()

    expect(repo.calls.supersede).toHaveBeenCalledWith('local-event', expect.not.stringMatching('local-event'))
    expect(repo.calls.append).toHaveBeenCalledWith(expect.objectContaining({
      type: 'note.created', baseRevision: 1,
    }))
    expect(engine.state.kind).toBe('up-to-date')
  })

  it('rebases an independent pending document edit over a remote document edit', async () => {
    const repo = repository('server')
    const schema = createOutlineSchema()
    const base = schema.nodeFromJSON(initialState.doc)
    const editorState = EditorState.create({ schema, doc: base })
    const localTransaction = editorState.tr.insertText('L', 4)
    const remoteTransaction = editorState.tr.insertText('R', 8)
    const localBatch = captureStepBatch(base, localTransaction.steps)
    const remoteBatch = captureStepBatch(base, remoteTransaction.steps)
    const docEvent = (id: string, batch: typeof localBatch, after: typeof base, revision?: number): EventEnvelope => ({
      id, outlineId: 'outline-1', actorId: 'owner-1', deviceId: 'device-1',
      type: 'document.steps_applied', eventVersion: 1, documentVersion: 1, schemaEpoch: 1,
      baseRevision: revision ? revision - 1 : 0, revision, origin: 'desktop',
      occurredAt: '2026-08-30T12:00:00.000Z', changeGroupId: id,
      payload: {
        ...batch,
        beforeHash: sha256HexSync(canonicalJson(base.toJSON())),
        afterHash: sha256HexSync(canonicalJson(after.toJSON())),
      },
    })
    const pending = docEvent('local-doc', localBatch, localTransaction.doc)
    const remote = docEvent('remote-doc', remoteBatch, remoteTransaction.doc, 1)
    repo.loadReplayInput = async () => ({
      checkpoint: { id: 'checkpoint-local', outlineId: 'outline-1', documentVersion: 1,
        schemaEpoch: 1, localSequence: 0, serverRevision: 0, stateJson: JSON.stringify(initialState),
        integrityHash: 'a'.repeat(64), createdAt: '2026-08-30T12:00:00.000Z' },
      state: initialState, events: [],
    })
    repo.pending = async () => [{ localSequence: 1, id: pending.id, outlineId: pending.outlineId,
      baseRevision: 0, serverRevision: null, envelope: pending, status: 'pending',
      supersededBy: null, createdAt: pending.occurredAt }]
    let pushes = 0
    const transport: SyncTransport = {
      status: async () => ({ ...status, eventVersions: { 'document.steps_applied': [1] } }),
      checkpoint: async () => ({ checkpoint: { id: 'checkpoint', outlineId: 'outline-1', documentVersion: 1,
        schemaEpoch: 1, revision: 0, integrityHash: await sha256Hex(canonicalJson(initialState)), state: initialState } }),
      pull: async () => ({ events: [remote], currentRevision: 1, nextAfterRevision: null }),
      push: async (_base, events) => {
        pushes += 1
        if (pushes === 1) return { status: 'rebase_required', currentRevision: 1, pullAfterRevision: 0 }
        return { status: 'accepted', acknowledgements: [{ eventId: events[0].id, revision: 2 }], currentRevision: 2 }
      },
    }
    const engine = new DesktopSyncEngine(repo, transport)
    await engine.sync()
    expect(engine.state.kind).toBe('up-to-date')
    expect(engine.historyInvalidated).toBe(true)
    expect(repo.calls.supersede).toHaveBeenCalledWith('local-doc', expect.any(String))
  })

  it('does not store pulled events when a pending event cannot be rebased', async () => {
    const repo = repository('server')
    const schema = createOutlineSchema()
    const base = schema.nodeFromJSON(initialState.doc)
    const remoteTransaction = EditorState.create({ schema, doc: base }).tr.delete(3, 8)
    const remote: EventEnvelope = {
      id: 'remote-doc', outlineId: 'outline-1', actorId: 'owner-1', deviceId: 'device-2',
      type: 'document.steps_applied', eventVersion: 1, documentVersion: 1, schemaEpoch: 1,
      baseRevision: 0, revision: 1, origin: 'server', occurredAt: '2026-08-30T12:00:00.000Z',
      changeGroupId: 'remote-doc',
      payload: {
        ...captureStepBatch(base, remoteTransaction.steps),
        beforeHash: sha256HexSync(canonicalJson(base.toJSON())),
        afterHash: sha256HexSync(canonicalJson(remoteTransaction.doc.toJSON())),
      },
    }
    const localTransaction = EditorState.create({ schema, doc: base }).tr.insertText('L', 5)
    const pending: EventEnvelope = {
      id: 'local-doc', outlineId: 'outline-1', actorId: 'owner-1', deviceId: 'device-1',
      type: 'document.steps_applied', eventVersion: 1, documentVersion: 1, schemaEpoch: 1,
      baseRevision: 0, origin: 'desktop', occurredAt: '2026-08-30T12:00:00.000Z', changeGroupId: 'local-doc',
      payload: {
        ...captureStepBatch(base, localTransaction.steps),
        beforeHash: sha256HexSync(canonicalJson(base.toJSON())),
        afterHash: sha256HexSync(canonicalJson(localTransaction.doc.toJSON())),
      },
    }
    const record = {
      localSequence: 1, id: pending.id, outlineId: pending.outlineId,
      baseRevision: 0, serverRevision: null, envelope: pending, status: 'pending' as const,
      supersededBy: null, createdAt: pending.occurredAt,
    }
    repo.loadReplayInput = async () => ({
      checkpoint: { id: 'checkpoint-local', outlineId: 'outline-1', documentVersion: 1,
        schemaEpoch: 1, localSequence: 0, serverRevision: 0, stateJson: JSON.stringify(initialState),
        integrityHash: 'a'.repeat(64), createdAt: '2026-08-30T12:00:00.000Z' },
      state: initialState, events: [pending],
    })
    repo.eventsAfter = async () => [record]
    repo.pending = async () => [record]
    const transport: SyncTransport = {
      status: async () => ({ ...status, eventVersions: {
        'document.steps_applied': [1], 'shortcut.created': [1],
      } }),
      checkpoint: async () => ({ checkpoint: { id: 'checkpoint', outlineId: 'outline-1', documentVersion: 1,
        schemaEpoch: 1, revision: 0, integrityHash: await sha256Hex(canonicalJson(initialState)), state: initialState } }),
      pull: async () => ({ events: [remote], currentRevision: 1, nextAfterRevision: null }),
      push: async () => ({ status: 'rebase_required', currentRevision: 1, pullAfterRevision: 0 }),
    }

    const engine = new DesktopSyncEngine(repo, transport)
    await engine.sync()

    expect(engine.state.kind).toBe('conflict')
    expect(repo.calls.append).not.toHaveBeenCalled()
    expect(repo.calls.recordPulled).not.toHaveBeenCalled()
    expect(repo.calls.supersede).not.toHaveBeenCalled()
  })

  it('rebases pending records beyond the first push page', async () => {
    const repo = repository('server')
    const pending = Array.from({ length: 101 }, (_, index) => noteEvent(
      `local-note-${index}`,
      `note-${index}`,
    ))
    const records = pending.map((event, index) => ({
      localSequence: index + 1, id: event.id, outlineId: event.outlineId,
      baseRevision: 0, serverRevision: null, envelope: event, status: 'pending' as const,
      supersededBy: null, createdAt: event.occurredAt,
    }))
    repo.loadReplayInput = async () => ({
      checkpoint: { id: 'checkpoint-local', outlineId: 'outline-1', documentVersion: 1,
        schemaEpoch: 1, localSequence: 0, serverRevision: 0, stateJson: JSON.stringify(initialState),
        integrityHash: 'a'.repeat(64), createdAt: '2026-08-30T12:00:00.000Z' },
      state: initialState, events: pending,
    })
    repo.eventsAfter = async () => records
    repo.pending = async (_outlineId, limit = 100) => records.slice(0, limit)
    const schema = createOutlineSchema()
    const base = schema.nodeFromJSON(initialState.doc)
    const remoteTransaction = EditorState.create({ schema, doc: base }).tr.insertText('R', 8)
    const remote: EventEnvelope = {
      id: 'remote-doc', outlineId: 'outline-1', actorId: 'owner-1', deviceId: 'device-2',
      type: 'document.steps_applied', eventVersion: 1, documentVersion: 1, schemaEpoch: 1,
      baseRevision: 0, revision: 1, origin: 'server', occurredAt: '2026-08-30T12:00:00.000Z',
      changeGroupId: 'remote-doc',
      payload: {
        ...captureStepBatch(base, remoteTransaction.steps),
        beforeHash: sha256HexSync(canonicalJson(base.toJSON())),
        afterHash: sha256HexSync(canonicalJson(remoteTransaction.doc.toJSON())),
      },
    }
    let pushes = 0
    const transport: SyncTransport = {
      status: async () => ({ ...status, eventVersions: {
        'document.steps_applied': [1], 'note.created': [1],
      } }),
      checkpoint: async () => ({ checkpoint: { id: 'checkpoint', outlineId: 'outline-1', documentVersion: 1,
        schemaEpoch: 1, revision: 0, integrityHash: await sha256Hex(canonicalJson(initialState)), state: initialState } }),
      pull: async () => ({ events: [remote], currentRevision: 1, nextAfterRevision: null }),
      push: async (baseRevision, events) => {
        pushes += 1
        if (pushes === 1) return { status: 'rebase_required', currentRevision: 1, pullAfterRevision: 0 }
        return {
          status: 'accepted',
          acknowledgements: events.map((event, index) => ({ eventId: event.id, revision: baseRevision + index + 1 })),
          currentRevision: baseRevision + events.length,
        }
      },
    }

    const engine = new DesktopSyncEngine(repo, transport)
    await engine.sync()

    expect(engine.state.kind).toBe('up-to-date')
    expect(repo.calls.supersede).toHaveBeenCalledTimes(101)
    expect(engine.historyInvalidated).toBe(true)
  })

  it('rebases an atomic pending Trash move over an independent remote document edit', async () => {
    const repo = repository('server')
    const schema = createOutlineSchema()
    const state: OutlineState = {
      ...initialState,
      doc: {
        type: 'doc', content: [{ type: 'bulletList', content: [
          {
            type: 'listItem',
            attrs: { nodeId: 'keep', nodeType: 'user', collapsed: false, bulletKind: 'bullet', completed: false },
            content: [
              { type: 'paragraph', content: [{ type: 'text', text: 'Keep' }] },
              { type: 'bulletList', content: [{
                type: 'listItem',
                attrs: { nodeId: 'remove', nodeType: 'user', collapsed: false, bulletKind: 'bullet', completed: false },
                content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Remove' }] }],
              }] },
            ],
          },
        ] }],
      },
    }
    const base = schema.nodeFromJSON(state.doc)
    let keepPos = -1
    let removePos = -1
    base.descendants((node, pos) => {
      if (node.type.name !== 'listItem') return
      if (node.attrs.nodeId === 'keep') keepPos = pos
      if (node.attrs.nodeId === 'remove') {
        removePos = pos
      }
    })
    const removeResolved = base.resolve(removePos)
    const childListStart = removeResolved.before(removeResolved.depth)
    const localTransaction = EditorState.create({ schema, doc: base }).tr
      .delete(childListStart, childListStart + removeResolved.parent.nodeSize)
    const remoteTransaction = EditorState.create({ schema, doc: base }).tr
      .insertText(' remote', keepPos + 2 + 'Keep'.length)
    remoteTransaction.insertText(
      ' remote',
      remoteTransaction.mapping.map(removePos + 2 + 'Remove'.length),
    )
    const entry = {
      id: 'trash-1', deletedAt: '2026-08-30T12:00:00.000Z', originalParentId: 'keep',
      originalIndex: 0, node: base.nodeAt(removePos)!.toJSON(),
    }
    const pending: EventEnvelope = {
      id: 'local-trash', outlineId: 'outline-1', actorId: 'owner-1', deviceId: 'device-1',
      type: 'trash.entry_added', eventVersion: 1, documentVersion: 1, schemaEpoch: 1,
      baseRevision: 0, origin: 'desktop', occurredAt: '2026-08-30T12:00:00.000Z',
      payload: {
        entry,
        document: {
          ...captureStepBatch(base, localTransaction.steps),
          beforeHash: sha256HexSync(canonicalJson(base.toJSON())),
          afterHash: sha256HexSync(canonicalJson(localTransaction.doc.toJSON())),
        },
      },
    }
    const remote: EventEnvelope = {
      id: 'remote-doc', outlineId: 'outline-1', actorId: 'owner-1', deviceId: 'device-2',
      type: 'document.steps_applied', eventVersion: 1, documentVersion: 1, schemaEpoch: 1,
      baseRevision: 0, revision: 1, origin: 'server', occurredAt: '2026-08-30T12:00:00.000Z',
      changeGroupId: 'remote-doc',
      payload: {
        ...captureStepBatch(base, remoteTransaction.steps),
        beforeHash: sha256HexSync(canonicalJson(base.toJSON())),
        afterHash: sha256HexSync(canonicalJson(remoteTransaction.doc.toJSON())),
      },
    }
    repo.loadReplayInput = async () => ({
      checkpoint: { id: 'checkpoint-local', outlineId: 'outline-1', documentVersion: 1,
        schemaEpoch: 1, localSequence: 0, serverRevision: 0, stateJson: JSON.stringify(state),
        integrityHash: 'a'.repeat(64), createdAt: '2026-08-30T12:00:00.000Z' },
      state, events: [],
    })
    repo.pending = async () => [{
      localSequence: 1, id: pending.id, outlineId: pending.outlineId,
      baseRevision: 0, serverRevision: null, envelope: pending, status: 'pending',
      supersededBy: null, createdAt: pending.occurredAt,
    }]
    let pushes = 0
    let replacements: EventEnvelope[] = []
    const transport: SyncTransport = {
      status: async () => ({ ...status, eventVersions: {
        'document.steps_applied': [1], 'trash.entry_added': [1],
      } }),
      checkpoint: async () => ({ checkpoint: { id: 'checkpoint', outlineId: 'outline-1', documentVersion: 1,
        schemaEpoch: 1, revision: 0, integrityHash: await sha256Hex(canonicalJson(state)), state } }),
      pull: async () => ({ events: [remote], currentRevision: 1, nextAfterRevision: null }),
      push: async (_base, events) => {
        pushes += 1
        if (pushes === 1) return { status: 'rebase_required', currentRevision: 1, pullAfterRevision: 0 }
        replacements = events
        return { status: 'accepted', acknowledgements: [{ eventId: events[0].id, revision: 2 }], currentRevision: 2 }
      },
    }

    const engine = new DesktopSyncEngine(repo, transport)
    await engine.sync()

    const replayed = replayOutlineEvents(state, [remote, ...replacements])
    expect(engine.state.kind).toBe('up-to-date')
    expect(replacements).toHaveLength(1)
    expect(replacements[0]).toMatchObject({
      type: 'trash.entry_added',
      payload: { entry: { id: 'trash-1' }, document: { beforeHash: expect.any(String), afterHash: expect.any(String) } },
    })
    expect(repo.calls.supersede).toHaveBeenCalledWith('local-trash', replacements[0].id)
    expect(schema.nodeFromJSON(replayed.doc).textContent).toBe('Keep remote')
    expect(replayed.trash).toHaveLength(1)
    expect(replayed.trash[0]).toMatchObject({ id: 'trash-1', originalParentId: 'keep', originalIndex: 0 })
    expect(schema.nodeFromJSON({
      type: 'doc', content: [{ type: 'bulletList', content: [replayed.trash[0].node] }],
    }).textContent).toBe('Remove remote')
  })

  it('rejects a pulled document event before storing it when its hash chain is invalid', async () => {
    const repo = repository('server')
    repo.loadReplayInput = async () => ({
      checkpoint: { id: 'checkpoint-local', outlineId: 'outline-1', documentVersion: 1,
        schemaEpoch: 1, localSequence: 0, serverRevision: 0, stateJson: JSON.stringify(initialState),
        integrityHash: 'a'.repeat(64), createdAt: '2026-08-30T12:00:00.000Z' },
      state: initialState, events: [],
    })
    const schema = createOutlineSchema()
    const document = schema.nodeFromJSON(initialState.doc)
    const transaction = EditorState.create({ schema, doc: document }).tr.insertText('!', 8)
    const corrupt: EventEnvelope = {
      id: 'corrupt', outlineId: 'outline-1', actorId: 'owner-1', deviceId: 'device-1',
      type: 'document.steps_applied', eventVersion: 1, documentVersion: 1, schemaEpoch: 1,
      baseRevision: 0, revision: 1, origin: 'server', occurredAt: '2026-08-30T12:00:00.000Z',
      payload: {
        ...captureStepBatch(document, transaction.steps),
        beforeHash: '0'.repeat(64),
        afterHash: sha256HexSync(canonicalJson(transaction.doc.toJSON())),
      },
    }
    const transport: SyncTransport = {
      status: async () => ({ ...status, eventVersions: { 'document.steps_applied': [1] } }),
      checkpoint: async () => ({ checkpoint: { id: 'checkpoint', outlineId: 'outline-1', documentVersion: 1,
        schemaEpoch: 1, revision: 0, integrityHash: await sha256Hex(canonicalJson(initialState)), state: initialState } }),
      pull: async () => ({ events: [corrupt], currentRevision: 1, nextAfterRevision: null }),
      push: async () => { throw new Error('no pending events') },
    }

    const engine = new DesktopSyncEngine(repo, transport)
    await engine.sync()

    expect(engine.state).toMatchObject({ kind: 'server-unavailable', message: expect.stringContaining('integrity mismatch') })
    expect(repo.calls.append).not.toHaveBeenCalled()
  })

  it('rebases follow-up edits against the repaired projection of a pending legacy migration', async () => {
    const repo = repository('server')
    const schema = createOutlineSchema()
    const item = (id: string, text: string, role: string | null = null) => ({
      type: 'listItem',
      attrs: {
        nodeId: id, nodeType: 'user', collapsed: false, bulletKind: 'bullet', completed: false,
        systemRole: role, dailyDate: null,
      },
      content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
    })
    const legacyState: OutlineState = {
      doc: {
        type: 'doc', content: [
          { type: 'bulletList', content: [item('inbox', 'Inbox', 'inbox')] },
          { type: 'bulletList', content: [item('person', 'Nikola B')] },
        ],
      },
      trash: [], shortcuts: [], schemaEpoch: 1,
    }
    const beforeMigration = schema.nodeFromJSON(legacyState.doc)
    const oldMigrationProjection = schema.nodeFromJSON({
      type: 'doc', content: [
        { type: 'bulletList', content: [
          item('inbox', 'Inbox', 'inbox'),
          item('daily', 'Daily Notes', 'daily-notes'),
        ] },
        { type: 'bulletList', content: [item('person', 'Nikola B')] },
      ],
    })
    const migrationBatch = captureStepBatch(
      beforeMigration,
      documentChangeSteps(beforeMigration, oldMigrationProjection)
        .map((step) => deserializeStep(schema, step)),
    )
    const documentEvent = (
      id: string,
      batch: typeof migrationBatch,
      origin: EventEnvelope['origin'],
      before: typeof beforeMigration,
      after: typeof beforeMigration,
    ): EventEnvelope => ({
      id, outlineId: 'outline-1', actorId: 'owner-1', deviceId: 'device-1',
      type: 'document.steps_applied', eventVersion: 1, documentVersion: 1, schemaEpoch: 1,
      baseRevision: 0, origin, occurredAt: '2026-08-30T12:00:00.000Z', changeGroupId: id,
      payload: {
        ...batch,
        beforeHash: sha256HexSync(canonicalJson(before.toJSON())),
        afterHash: sha256HexSync(canonicalJson(after.toJSON())),
      },
    })
    const repairedOldMigration = schema.nodeFromJSON(repairSystemNodes(
      oldMigrationProjection.toJSON() as Record<string, unknown>,
      () => { throw new Error('Migration fixture unexpectedly needs an id.') },
    ).doc)
    const migration = documentEvent(
      'legacy-migration', migrationBatch, 'migration', beforeMigration, repairedOldMigration,
    )
    const repairedAfterMigration = reduceOutlineEvent(legacyState, migration)
    const repairedDocument = schema.nodeFromJSON(repairedAfterMigration.doc)
    let personPos = -1
    repairedDocument.descendants((node, pos) => {
      if (node.type.name === 'listItem' && node.attrs.nodeId === 'person') personPos = pos
    })
    const editTransaction = EditorState.create({ schema, doc: repairedDocument })
      .tr.insertText('!', personPos + 2 + 'Nikola B'.length)
    const edit = documentEvent(
      'follow-up-edit',
      captureStepBatch(repairedDocument, editTransaction.steps),
      'desktop',
      repairedDocument,
      editTransaction.doc,
    )
    const remoteTransaction = EditorState.create({ schema, doc: beforeMigration })
      .tr.insertText('R', 3 + 'Inbox'.length)
    const remote = {
      ...documentEvent(
        'remote-edit', captureStepBatch(beforeMigration, remoteTransaction.steps),
        'server', beforeMigration, remoteTransaction.doc,
      ),
      revision: 1,
    }
    repo.loadReplayInput = async () => ({
      checkpoint: { id: 'checkpoint-local', outlineId: 'outline-1', documentVersion: 1,
        schemaEpoch: 1, localSequence: 0, serverRevision: 0, stateJson: JSON.stringify(legacyState),
        integrityHash: 'a'.repeat(64), createdAt: '2026-08-30T12:00:00.000Z' },
      state: legacyState, events: [],
    })
    repo.pending = async () => [migration, edit].map((event, index) => ({
      localSequence: index + 1, id: event.id, outlineId: event.outlineId,
      baseRevision: 0, serverRevision: null, envelope: event, status: 'pending' as const,
      supersededBy: null, createdAt: event.occurredAt,
    }))
    let pushes = 0
    let replacements: EventEnvelope[] = []
    const transport: SyncTransport = {
      status: async () => ({ ...status, eventVersions: { 'document.steps_applied': [1] } }),
      checkpoint: async () => ({ checkpoint: { id: 'checkpoint', outlineId: 'outline-1', documentVersion: 1,
        schemaEpoch: 1, revision: 0, integrityHash: await sha256Hex(canonicalJson(legacyState)), state: legacyState } }),
      pull: async () => ({ events: [remote], currentRevision: 1, nextAfterRevision: null }),
      push: async (_base, events) => {
        pushes += 1
        if (pushes === 1) return { status: 'rebase_required', currentRevision: 1, pullAfterRevision: 0 }
        replacements = events
        return {
          status: 'accepted',
          acknowledgements: events.map((event, index) => ({ eventId: event.id, revision: index + 2 })),
          currentRevision: events.length + 1,
        }
      },
    }

    const engine = new DesktopSyncEngine(repo, transport)
    await engine.sync()
    const replayed = replayOutlineEvents(legacyState, [remote, ...replacements])
    const afterMigrationReplacement = replayOutlineEvents(legacyState, [remote, replacements[0]])
    const repairedMigrationHash = await sha256Hex(canonicalJson(
      schema.nodeFromJSON(afterMigrationReplacement.doc).toJSON(),
    ))

    const replayedDocument = schema.nodeFromJSON(replayed.doc)
    expect(engine.state.kind).toBe('up-to-date')
    expect(replacements[0].payload).toMatchObject({ afterHash: repairedMigrationHash })
    expect(replacements[1].payload).toMatchObject({ beforeHash: repairedMigrationHash })
    expect(replayedDocument.childCount).toBe(1)
    expect(replayedDocument.textContent).toContain('InboxR')
    expect(replayedDocument.textContent).toContain('Nikola B!')
  })

  it('rebases a legacy batch whose intermediate list-item shape is invalid under the current editor schema', async () => {
    const repo = repository('server')
    const schema = createReplayOutlineSchema(1)
    const state: OutlineState = {
      doc: {
        type: 'doc', content: [{ type: 'bulletList', content: [
          {
            type: 'listItem', attrs: { nodeId: 'inbox' },
            content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Inbox' }] }],
          },
          {
            type: 'listItem', attrs: { nodeId: 'daily', systemRole: 'daily-notes' },
            content: [
              { type: 'paragraph', content: [{ type: 'text', text: 'Daily Notes' }] },
              { type: 'bulletList', content: [{
                type: 'listItem', attrs: {
                  nodeId: 'date', systemRole: 'daily-note', dailyDate: '2026-08-14',
                },
                content: [
                  { type: 'paragraph', content: [{ type: 'text', text: 'August 14, 2026' }] },
                  { type: 'bulletList', content: [{
                    type: 'listItem', attrs: { nodeId: 'child' }, content: [{ type: 'paragraph' }],
                  }] },
                ],
              }] },
            ],
          },
        ] }],
      },
      trash: [], shortcuts: [], schemaEpoch: 1,
    }
    const base = schema.nodeFromJSON(state.doc)
    let datePos = -1
    let childTitle = -1
    let inboxEnd = -1
    base.descendants((node, pos) => {
      if (node.type.name !== 'listItem') return
      if (node.attrs.nodeId === 'date') datePos = pos
      if (node.attrs.nodeId === 'child') childTitle = pos + 2
      if (node.attrs.nodeId === 'inbox') inboxEnd = pos + 2 + node.firstChild!.content.size
    })
    const temporaryParagraphPos = datePos + 1 + base.nodeAt(datePos)!.firstChild!.nodeSize
    const localTransaction = EditorState.create({ schema, doc: base }).tr
      .insert(temporaryParagraphPos, schema.nodes.paragraph.create())
      .delete(temporaryParagraphPos, temporaryParagraphPos + 2)
      .insertText('L', childTitle)
    const remoteTransaction = EditorState.create({ schema, doc: base }).tr.insertText('R', inboxEnd)
    const documentEvent = (
      id: string,
      transaction: typeof localTransaction,
      origin: EventEnvelope['origin'],
      revision?: number,
    ): EventEnvelope => ({
      id, outlineId: 'outline-1', actorId: 'owner-1', deviceId: 'device-1',
      type: 'document.steps_applied', eventVersion: 1, documentVersion: 1, schemaEpoch: 1,
      baseRevision: 0, revision, origin, occurredAt: '2026-08-30T12:00:00.000Z',
      payload: {
        ...captureStepBatch(base, transaction.steps),
        beforeHash: sha256HexSync(canonicalJson(base.toJSON())),
        afterHash: sha256HexSync(canonicalJson(transaction.doc.toJSON())),
      },
    })
    const local = documentEvent('local-legacy', localTransaction, 'desktop')
    const remote = documentEvent('remote-edit', remoteTransaction, 'server', 1)
    repo.loadReplayInput = async () => ({
      checkpoint: { id: 'checkpoint-local', outlineId: 'outline-1', documentVersion: 1,
        schemaEpoch: 1, localSequence: 0, serverRevision: 0, stateJson: JSON.stringify(state),
        integrityHash: 'a'.repeat(64), createdAt: '2026-08-30T12:00:00.000Z' },
      state, events: [],
    })
    repo.pending = async () => [{
      localSequence: 1, id: local.id, outlineId: local.outlineId, baseRevision: 0,
      serverRevision: null, envelope: local, status: 'pending', supersededBy: null,
      createdAt: local.occurredAt,
    }]
    let pushes = 0
    let replacements: EventEnvelope[] = []
    const transport: SyncTransport = {
      status: async () => ({ ...status, eventVersions: { 'document.steps_applied': [1] } }),
      checkpoint: async () => ({ checkpoint: { id: 'checkpoint', outlineId: 'outline-1', documentVersion: 1,
        schemaEpoch: 1, revision: 0, integrityHash: await sha256Hex(canonicalJson(state)), state } }),
      pull: async () => ({ events: [remote], currentRevision: 1, nextAfterRevision: null }),
      push: async (_base, events) => {
        pushes += 1
        if (pushes === 1) return { status: 'rebase_required', currentRevision: 1, pullAfterRevision: 0 }
        replacements = events
        return {
          status: 'accepted', currentRevision: 2,
          acknowledgements: events.map((event) => ({ eventId: event.id, revision: 2 })),
        }
      },
    }

    const engine = new DesktopSyncEngine(repo, transport)
    await engine.sync()

    expect(engine.state.kind).toBe('up-to-date')
    const replayed = replayOutlineEvents(state, [remote, ...replacements])
    const document = createOutlineSchema().nodeFromJSON(replayed.doc)
    document.check()
    expect(document.textContent).toContain('InboxR')
    expect(document.textContent).toContain('L')
  })
})

function streamRepository(options: {
  mode?: 'local' | 'server'
  localRevision?: number
  pending?: EventEnvelope[]
} = {}): SyncRepository & { appended: EventEnvelope[]; pulledRevisions: number[] } {
  const localRevision = options.localRevision ?? 4
  const appended: EventEnvelope[] = []
  const pulledRevisions: number[] = []
  return {
    appended,
    pulledRevisions,
    storageMode: async () => options.mode ?? 'server',
    loadReplayInput: async () => ({
      checkpoint: {
        id: 'checkpoint-1', outlineId: 'outline-1', documentVersion: 1, schemaEpoch: 1,
        localSequence: 0, serverRevision: localRevision,
        stateJson: JSON.stringify(initialState),
        integrityHash: 'unused', createdAt: '2026-09-13T12:00:00.000Z',
      },
      state: initialState,
      events: [],
    }),
    eventsAfter: async () => [],
    commitRebase: async () => undefined,
    saveCheckpoint: async () => undefined,
    append: async (event) => { appended.push(event as EventEnvelope); return appended.length },
    pending: async () => (options.pending ?? []).map((envelope, index) => ({
      id: envelope.id, outlineId: 'outline-1', localSequence: index + 1,
      status: 'pending' as const, envelope, supersededBy: null,
    })) as never,
    acknowledge: async () => undefined,
    supersede: async () => undefined,
    syncState: async () => ({ lastAckedRevision: localRevision, lastPulledRevision: localRevision }),
    recordPulled: async (_outlineId, revision) => { pulledRevisions.push(revision) },
  }
}

function unreachableTransport(): SyncTransport {
  const fail = () => { throw new Error('the streamed batch should not have contacted the server') }
  return { status: fail, checkpoint: fail, pull: fail, push: fail } as unknown as SyncTransport
}

function pullingTransport(): SyncTransport & { pulls: number; pushes: number } {
  const transport = {
    pulls: 0,
    pushes: 0,
    status: async () => status,
    checkpoint: async () => ({ checkpoint: {
      id: 'checkpoint-1', outlineId: 'outline-1', documentVersion: 1, schemaEpoch: 1,
      revision: 4, integrityHash: await sha256Hex(canonicalJson(initialState)), state: initialState,
    } }),
    pull: async () => {
      transport.pulls += 1
      return { events: [], currentRevision: 4, nextAfterRevision: null }
    },
    push: async (_baseRevision: number, events: EventEnvelope[]) => {
      transport.pushes += 1
      return {
        status: 'accepted' as const,
        acknowledgements: events.map((event, index) => ({ eventId: event.id, revision: 5 + index })),
        currentRevision: 4 + events.length,
      }
    },
  }
  return transport as unknown as SyncTransport & { pulls: number; pushes: number }
}

describe('streamed event ingest', () => {
  it('applies a contiguous batch without contacting the server', async () => {
    const repo = streamRepository({ localRevision: 4 })
    const states: string[] = []
    const engine = new DesktopSyncEngine(repo, unreachableTransport(), (state) => states.push(state.kind))

    await engine.sync({
      outlineId: 'outline-1', fromRevision: 4, toRevision: 6,
      events: [noteEvent('event-5', 'note-5', 5), noteEvent('event-6', 'note-6', 6)],
    })

    expect(states).toEqual(['syncing', 'up-to-date'])
    expect(engine.state).toEqual({ kind: 'up-to-date', revision: 6 })
    expect(repo.appended.map((event) => event.id)).toEqual(['event-5', 'event-6'])
    expect(repo.pulledRevisions).toEqual([6])
    expect(engine.appliedEvents.map((event) => event.id)).toEqual(['event-5', 'event-6'])
    expect(engine.historyInvalidated).toBe(true)
  })

  it('pulls instead of applying when the batch leaves a gap', async () => {
    const repo = streamRepository({ localRevision: 4 })
    const transport = pullingTransport()
    const engine = new DesktopSyncEngine(repo, transport)

    await engine.sync({
      outlineId: 'outline-1', fromRevision: 7, toRevision: 8,
      events: [noteEvent('event-8', 'note-8', 8)],
    })

    expect(transport.pulls).toBeGreaterThan(0)
    expect(repo.appended).toEqual([])
  })

  it('pulls instead of applying when the batch was already seen', async () => {
    const repo = streamRepository({ localRevision: 6 })
    const transport = pullingTransport()
    const engine = new DesktopSyncEngine(repo, transport)

    await engine.sync({
      outlineId: 'outline-1', fromRevision: 4, toRevision: 6,
      events: [noteEvent('event-5', 'note-5', 5), noteEvent('event-6', 'note-6', 6)],
    })

    expect(transport.pulls).toBeGreaterThan(0)
    expect(repo.appended).toEqual([])
  })

  it('pulls instead of applying while a local edit is still unacknowledged', async () => {
    const repo = streamRepository({ localRevision: 4, pending: [noteEvent('local-1', 'note-local')] })
    const transport = pullingTransport()
    const engine = new DesktopSyncEngine(repo, transport)

    await engine.sync({
      outlineId: 'outline-1', fromRevision: 4, toRevision: 5,
      events: [noteEvent('event-5', 'note-5', 5)],
    })

    expect(transport.pushes).toBe(1)
    expect(repo.appended.map((event) => event.id)).not.toContain('event-5')
  })

  it('ignores a streamed batch entirely in local-only mode', async () => {
    const repo = streamRepository({ mode: 'local', localRevision: 4 })
    const engine = new DesktopSyncEngine(repo, unreachableTransport())

    await engine.sync({
      outlineId: 'outline-1', fromRevision: 4, toRevision: 5,
      events: [noteEvent('event-5', 'note-5', 5)],
    })

    expect(engine.state).toEqual({ kind: 'local-only' })
    expect(repo.appended).toEqual([])
  })
})
