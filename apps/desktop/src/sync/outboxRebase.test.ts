import { describe, expect, it } from 'vitest'
import {
  canonicalJson, parseEventEnvelope, reduceOutlineEvent, replayOutlineEvents, sha256Hex,
  type EventEnvelope, type OutlineState,
} from '@forage/domain'
import { createOutlineSchema } from '@forage/document'
import { EditorState } from '@tiptap/pm/state'
import type { Node as ProseMirrorNode } from '@tiptap/pm/model'
import { OutlineSession, type OutlineSessionRepository } from '../application/OutlineSession'
import { captureDocumentEvent, finalizeDocumentEvent, type CapturedEditorEvent } from '../editor/eventCapture'
import { domainMutationMeta } from '../editor/transactionMeta'
import type { StoredEventRecord } from '../persistence/eventStore'
import { DesktopSyncEngine, type SyncTransport } from './syncEngine'

// These tests run the engine and the session against a stateful outbox and server, so a
// broken event chain shows up as a replay failure instead of passing against fixed replies.

const schema = createOutlineSchema()

function bullet(id: string, text: string) {
  return {
    type: 'listItem',
    attrs: { nodeId: id, nodeType: 'user', collapsed: false, bulletKind: 'bullet', completed: false },
    content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
  }
}

const initial: OutlineState = {
  doc: schema.nodeFromJSON({
    type: 'doc',
    content: [{ type: 'bulletList', content: [bullet('a', 'Alpha'), bullet('b', 'Bravo'), bullet('c', 'Charlie')] }],
  }).toJSON() as Record<string, unknown>,
  trash: [], shortcuts: [], schemaEpoch: 1,
}

const parse = (state: OutlineState) => schema.nodeFromJSON(state.doc)

function locate(doc: ProseMirrorNode, id: string): { node: ProseMirrorNode; pos: number } {
  let found: { node: ProseMirrorNode; pos: number } | null = null
  doc.descendants((node, pos) => {
    if (node.type.name === 'listItem' && node.attrs.nodeId === id) found = { node, pos }
  })
  if (!found) throw new Error(`No bullet ${id}`)
  return found
}

function texts(doc: ProseMirrorNode): Record<string, string> {
  const result: Record<string, string> = {}
  for (const id of ['a', 'b', 'c']) {
    try { result[id] = locate(doc, id).node.firstChild!.textContent } catch { /* removed */ }
  }
  return result
}

let nextId = 0

function capture(tr: EditorState['tr'], deviceId: string): CapturedEditorEvent {
  nextId += 1
  const id = `${deviceId}-event-${nextId}`
  return captureDocumentEvent(tr, [], {
    outlineId: 'outline-1', actorId: 'owner-1', deviceId, baseRevision: 0,
    nextEventId: () => id, nextChangeGroupId: () => `group-${id}`, now: () => '2026-12-01T12:00:00.000Z',
  })!
}

function typeInto(doc: ProseMirrorNode, id: string, text: string, deviceId = 'device-1') {
  const { node, pos } = locate(doc, id)
  const tr = EditorState.create({ schema, doc }).tr.insertText(text, pos + 2 + node.firstChild!.content.size)
  return { captured: capture(tr, deviceId), doc: tr.doc }
}

function removeBullet(doc: ProseMirrorNode, id: string, deviceId = 'device-1') {
  const { node, pos } = locate(doc, id)
  const tr = EditorState.create({ schema, doc }).tr.delete(pos, pos + node.nodeSize)
  return { captured: capture(tr, deviceId), doc: tr.doc }
}

class Server {
  revision = 0
  state = structuredClone(initial)
  log: EventEnvelope[] = []
  pushes = 0
  afterPush: (push: number) => void | Promise<void> = () => undefined
  beforePush: (push: number) => void | Promise<void> = () => undefined
  afterPull: (after: number) => void | Promise<void> = () => undefined

  accept(event: EventEnvelope): number {
    const accepted = parseEventEnvelope({ ...event, baseRevision: this.revision, revision: this.revision + 1 })
    this.state = reduceOutlineEvent(this.state, accepted)
    this.revision += 1
    this.log.push(accepted)
    return this.revision
  }

  async remoteEdit(id: string, text: string): Promise<void> {
    this.accept(await finalizeDocumentEvent(typeInto(parse(this.state), id, text, 'device-2').captured))
  }

  async remoteRemove(id: string): Promise<void> {
    this.accept(await finalizeDocumentEvent(removeBullet(parse(this.state), id, 'device-2').captured))
  }

  transport: SyncTransport = {
    status: async () => ({
      instanceId: 'instance-1', apiVersions: [1], eventVersions: {}, agentOriginVersions: [1],
      minimumAgentClientVersion: '0.1.0', documentSchemaVersion: 1, minimumClientVersion: '0.1.0',
    }),
    checkpoint: async () => ({ checkpoint: {
      id: 'checkpoint-server', outlineId: 'outline-1', documentVersion: 1, schemaEpoch: 1, revision: this.revision,
      integrityHash: await sha256Hex(canonicalJson(this.state)), state: this.state,
    } }),
    pull: async (after, limit = 100) => {
      const events = this.log.filter((event) => event.revision! > after).slice(0, limit)
      const last = events[events.length - 1]?.revision ?? after
      const page = { events, currentRevision: this.revision, nextAfterRevision: last < this.revision ? last : null }
      await this.afterPull(after)
      return page
    },
    push: async (baseRevision, events) => {
      this.pushes += 1
      const push = this.pushes
      expect(events.length).toBeLessThanOrEqual(100)
      await this.beforePush(push)
      const revisionOf = (id: string) => this.log.find((event) => event.id === id)?.revision
      const replayed = events.every((event) => revisionOf(event.id) !== undefined)
      if (!replayed && baseRevision !== this.revision) {
        return { status: 'rebase_required', currentRevision: this.revision, pullAfterRevision: baseRevision }
      }
      const acknowledgements = events.map((event) => ({
        eventId: event.id, revision: revisionOf(event.id) ?? this.accept(event),
      }))
      const currentRevision = this.revision
      await this.afterPush(push)
      return { status: 'accepted', acknowledgements, currentRevision }
    },
  }
}

/** The outbox rules of `persistence/events.rs`: insertion order, supersession, acknowledgement. */
class Outbox {
  rows: StoredEventRecord[] = []

  private insert(event: EventEnvelope): number {
    const existing = this.rows.find((row) => row.id === event.id)
    if (existing) return existing.localSequence
    this.rows.push({
      localSequence: this.rows.length + 1, id: event.id, outlineId: event.outlineId, baseRevision: event.baseRevision,
      serverRevision: event.revision ?? null, envelope: structuredClone(event),
      status: event.revision === undefined ? 'pending' : 'accepted', supersededBy: null, createdAt: event.occurredAt,
    })
    return this.rows.length
  }

  private settle(acknowledgements: Array<[string, number]>): void {
    for (const [id, revision] of acknowledgements) {
      const row = this.rows.find((candidate) => candidate.id === id)
      if (row) { row.status = 'accepted'; row.serverRevision = revision }
    }
  }

  repository: OutlineSessionRepository = {
    identity: async () => ({ outlineId: 'outline-1', actorId: 'owner-1', deviceId: 'device-1' }),
    serverConnection: async () => ({ origin: 'https://example.invalid', instanceId: 'instance-1', outlineId: 'outline-1' }),
    interruptUnfinishedAgentRuns: async () => 0, recentAgentRuns: async () => [], clearAgentRuns: async () => 0,
    agentRun: async () => null, placeAgentRunResult: async () => undefined,
    storageMode: async () => 'server', saveCheckpoint: async () => undefined, supersede: async () => undefined,
    recordPulled: async () => undefined, eventsBefore: async () => [],
    syncState: async () => ({ lastAckedRevision: 0, lastPulledRevision: 0 }),
    append: async (event) => this.insert(event as EventEnvelope),
    acknowledge: async (_outlineId, acknowledgements) => { this.settle(acknowledgements) },
    eventsAfter: async (_outlineId, sequence) => this.rows.filter((row) => row.localSequence > sequence),
    pending: async (_outlineId, limit = 100) => this.rows
      .filter((row) => row.status === 'pending' && !row.supersededBy).slice(0, Math.min(limit, 1_000)),
    commitRebase: async (_outlineId, commit) => {
      for (const event of commit.pulledEvents) this.insert(event)
      for (const { originalId, event } of commit.replacements) {
        this.insert(event)
        this.rows.find((row) => row.id === originalId)!.supersededBy = event.id
      }
      this.settle(commit.acknowledgements)
    },
    loadReplayInput: async () => ({
      checkpoint: {
        id: 'checkpoint-local', outlineId: 'outline-1', documentVersion: 1, schemaEpoch: 1, localSequence: 0,
        serverRevision: 0, stateJson: '', integrityHash: '', createdAt: '2026-12-01T12:00:00.000Z',
      },
      state: structuredClone(initial), latestLocalSequence: this.rows.length,
      events: this.rows.filter((row) => !row.supersededBy).map((row) => parseEventEnvelope({
        ...(row.envelope as EventEnvelope), ...(row.serverRevision === null ? {} : { revision: row.serverRevision }),
      })),
    }),
  }

  async replay(): Promise<OutlineState> {
    const input = await this.repository.loadReplayInput('outline-1')
    return replayOutlineEvents(input!.state, input!.events)
  }

  pendingCount(): number {
    return this.rows.filter((row) => row.status === 'pending' && !row.supersededBy).length
  }
}

describe('rebasing a durable outbox', () => {
  async function offlineEdits(count: number) {
    const server = new Server()
    const outbox = new Outbox()
    let doc = parse(initial)
    for (let index = 0; index < count; index += 1) {
      const edit = typeInto(doc, 'a', String(index % 10))
      await outbox.repository.append(await finalizeDocumentEvent(edit.captured))
      doc = edit.doc
    }
    const sync = async () => {
      const engine = new DesktopSyncEngine(outbox.repository, server.transport)
      await engine.sync()
      return engine.state
    }
    return { server, outbox, sync, typed: texts(doc).a }
  }

  it.each([1, 100, 101, 250, 1_001])('rebases all %i pending edits over a remote change', async (count) => {
    const { server, outbox, sync, typed } = await offlineEdits(count)
    await server.remoteEdit('b', '!')

    expect(await sync()).toEqual({ kind: 'up-to-date', revision: count + 1 })

    expect(texts(parse(server.state))).toEqual({ a: typed, b: 'Bravo!', c: 'Charlie' })
    expect(await outbox.replay()).toEqual(server.state)
    expect(outbox.pendingCount()).toBe(0)
  }, 60_000)

  it.each([1, 101])('applies %i edits once when the response to a rebased push is lost', async (count) => {
    const { server, outbox, sync, typed } = await offlineEdits(count)
    await server.remoteEdit('b', '!')
    server.afterPush = (push) => { if (push === 2) throw new Error('response lost') }

    expect((await sync()).kind).toBe('server-unavailable')
    await outbox.replay()
    expect((await sync()).kind).toBe('up-to-date')

    expect(texts(parse(server.state))).toEqual({ a: typed, b: 'Bravo!', c: 'Charlie' })
    expect(await outbox.replay()).toEqual(server.state)
  })

  it('refuses to rebase edits that the only local checkpoint already contains', async () => {
    const { server, outbox, sync } = await offlineEdits(2)
    const { loadReplayInput } = outbox.repository
    const state = await outbox.replay()
    outbox.repository.loadReplayInput = async (outlineId) => {
      const input = (await loadReplayInput(outlineId))!
      return { ...input, checkpoint: { ...input.checkpoint, localSequence: 2 }, state, events: [] }
    }
    await server.remoteEdit('b', '!')

    expect(await sync()).toMatchObject({ kind: 'conflict', message: expect.stringMatching(/still saved on this device/) })
    expect(outbox.rows).toHaveLength(2)
    expect(outbox.pendingCount()).toBe(2)
  })

  it('does not rebase onto a server that is behind this device', async () => {
    const { server, outbox, sync } = await offlineEdits(2)
    const { loadReplayInput } = outbox.repository
    outbox.repository.loadReplayInput = async (outlineId) => {
      const input = (await loadReplayInput(outlineId))!
      return { ...input, checkpoint: { ...input.checkpoint, serverRevision: 3 } }
    }

    expect(await sync()).toMatchObject({ kind: 'server-unavailable', message: expect.stringMatching(/older than/) })
    expect(server.pushes).toBe(1)
    expect(outbox.rows).toHaveLength(2)
  })

  it('recognizes its own accepted events when more edits follow a lost response', async () => {
    const { server, outbox, sync, typed } = await offlineEdits(1)
    server.afterPush = (push) => { if (push === 1) throw new Error('response lost') }
    expect((await sync()).kind).toBe('server-unavailable')
    const more = typeInto(parse(await outbox.replay()), 'a', '+more')
    await outbox.repository.append(await finalizeDocumentEvent(more.captured))
    await server.remoteEdit('b', '!')

    expect((await sync()).kind).toBe('up-to-date')

    expect(texts(parse(server.state))).toEqual({ a: `${typed}+more`, b: 'Bravo!', c: 'Charlie' })
    expect(await outbox.replay()).toEqual(server.state)
  })

  it('pulls changes that landed after a push whose response was lost', async () => {
    const { server, outbox, sync } = await offlineEdits(1)
    server.afterPush = (push) => { if (push === 1) throw new Error('response lost') }
    await sync()
    await server.remoteEdit('b', '!')

    expect(await sync()).toEqual({ kind: 'up-to-date', revision: 2 })
    expect(await outbox.replay()).toEqual(server.state)
  })

  it('keeps shortcut, Trash and asset changes made alongside a remote change', async () => {
    const { server, outbox, sync, typed } = await offlineEdits(1)
    const change = (id: string, type: string, payload: unknown) => outbox.repository.append(parseEventEnvelope({
      id, outlineId: 'outline-1', actorId: 'owner-1', deviceId: 'device-1', type, eventVersion: 1, documentVersion: 1,
      schemaEpoch: 1, baseRevision: 0, origin: 'desktop', occurredAt: '2026-12-01T12:00:00.000Z', payload,
    }))
    await change('created-1', 'shortcut.created', { shortcut: { id: 'shortcut-1', kind: 'node', nodeId: 'a' } })
    await change('created-2', 'shortcut.created', { shortcut: { id: 'shortcut-2', kind: 'tag', tag: 'work' } })
    await change('created-3', 'shortcut.created', { shortcut: { id: 'shortcut-3', kind: 'tag', tag: 'home' } })
    await change('updated', 'shortcut.updated', { shortcut: { id: 'shortcut-2', kind: 'tag', tag: 'play' } })
    await change('reordered', 'shortcuts.reordered', { shortcutIds: ['shortcut-2', 'shortcut-1', 'shortcut-3'] })
    await change('deleted', 'shortcut.deleted', { shortcutId: 'shortcut-3' })
    await change('purged', 'trash.entry_purged', { entryId: 'trash-1' })
    await change('asset', 'asset.reference_added', { assetId: 'a'.repeat(64), alt: 'Picture' })
    await server.remoteEdit('b', '!')

    expect(await sync()).toEqual({ kind: 'up-to-date', revision: 10 })

    expect(texts(parse(server.state))).toEqual({ a: typed, b: 'Bravo!', c: 'Charlie' })
    expect(server.state.shortcuts).toEqual([
      { id: 'shortcut-2', type: 'tag', target: 'play' }, { id: 'shortcut-1', type: 'node', target: 'a' },
    ])
    expect(await outbox.replay()).toEqual(server.state)
    expect(outbox.pendingCount()).toBe(0)
  })

  it('lists a shortcut once when two devices add it', async () => {
    const { server, outbox, sync } = await offlineEdits(0)
    const create = (id: string, deviceId: string) => parseEventEnvelope({
      id, outlineId: 'outline-1', actorId: 'owner-1', deviceId, type: 'shortcut.created', eventVersion: 1,
      documentVersion: 1, schemaEpoch: 1, baseRevision: 0, origin: 'desktop', occurredAt: '2026-12-01T12:00:00.000Z',
      payload: { shortcut: { id: 'node:a', kind: 'node', nodeId: 'a' } },
    })
    await outbox.repository.append(create('created-here', 'device-1'))
    server.accept(create('created-there', 'device-2'))

    expect((await sync()).kind).toBe('up-to-date')

    expect(server.state.shortcuts).toEqual([{ id: 'node:a', type: 'node', target: 'a' }])
    expect(await outbox.replay()).toEqual(server.state)
  })

  it('rebases again when the server changes during a rebase', async () => {
    const { server, outbox, sync, typed } = await offlineEdits(1)
    await server.remoteEdit('b', '!')
    server.beforePush = async (push) => { if (push === 2) await server.remoteEdit('c', '?') }

    expect((await sync()).kind).toBe('up-to-date')

    expect(texts(parse(server.state))).toEqual({ a: typed, b: 'Bravo!', c: 'Charlie?' })
    expect(await outbox.replay()).toEqual(server.state)
  })
})

describe('editing during a synchronization', () => {
  /** A session whose editor document follows its projections, as `App` does. */
  async function openEditor() {
    const server = new Server()
    const outbox = new Outbox()
    const session = new OutlineSession(outbox.repository, server.transport)
    const opened = await session.open()
    const editor = { doc: parse(opened.state), trash: opened.state.trash }
    session.onProjection((projection) => {
      editor.doc = parse(projection.state)
      editor.trash = projection.state.trash
    })
    await session.synchronize()
    expect(session.getSnapshot().syncState.kind).toBe('up-to-date')
    const commit = (edit: { captured: CapturedEditorEvent; doc: ProseMirrorNode }) => {
      editor.doc = edit.doc
      return session.persistCaptured(edit.captured)
    }
    /** Run `edit` once, while the next pull is on its way back. */
    const duringPull = (edit: () => void) => {
      let done = false
      server.afterPull = () => { if (!done) { done = true; edit() } }
    }
    const settle = async () => {
      await session.synchronize()
      await session.acknowledgeEdits()
      expect(await outbox.replay()).toMatchObject({ doc: editor.doc.toJSON() })
      await session.synchronize()
      expect(session.getSnapshot().syncState.kind).toBe('up-to-date')
      expect(server.state.doc).toEqual(editor.doc.toJSON())
      await expect(new OutlineSession(outbox.repository, server.transport).open()).resolves.toBeDefined()
    }
    return { server, outbox, session, editor, commit, duringPull, settle }
  }

  it('keeps consecutive edits typed while a remote change is pulled', async () => {
    const { server, editor, commit, duringPull, settle } = await openEditor()
    await server.remoteEdit('a', ' remote')
    duringPull(() => { for (const letter of 'typed') void commit(typeInto(editor.doc, 'b', letter)) })

    await settle()

    expect(texts(editor.doc)).toEqual({ a: 'Alpha remote', b: 'Bravotyped', c: 'Charlie' })
  })

  it('keeps an edit made between two remotely changed bullets', async () => {
    const { server, editor, commit, duringPull, settle } = await openEditor()
    await server.remoteEdit('a', '1')
    await server.remoteEdit('c', '3')
    duringPull(() => { void commit(typeInto(editor.doc, 'b', '2')) })

    await settle()

    expect(texts(editor.doc)).toEqual({ a: 'Alpha1', b: 'Bravo2', c: 'Charlie3' })
  })

  it('keeps an edit typed while earlier edits are rebased', async () => {
    const { server, editor, commit, duringPull, settle } = await openEditor()
    await commit(typeInto(editor.doc, 'b', ' first'))
    await server.remoteEdit('a', ' remote')
    duringPull(() => { void commit(typeInto(editor.doc, 'b', ' second')) })

    await settle()

    expect(texts(editor.doc)).toEqual({ a: 'Alpha remote', b: 'Bravo first second', c: 'Charlie' })
  })

  it('keeps a bullet moved to Trash during a pull, with its remote text', async () => {
    const { server, editor, commit, duringPull, settle } = await openEditor()
    await server.remoteEdit('b', ' remote')
    duringPull(() => {
      const { node, pos } = locate(editor.doc, 'b')
      const tr = EditorState.create({ schema, doc: editor.doc }).tr.delete(pos, pos + node.nodeSize)
      domainMutationMeta.set(tr, { type: 'trash.entry_added', entry: {
        id: 'trash-1', deletedAt: '2026-12-01T12:00:00.000Z', originalParentId: null, originalIndex: 1, node: node.toJSON(),
      } } as Parameters<typeof domainMutationMeta.set>[1])
      void commit({ captured: capture(tr, 'device-1'), doc: tr.doc })
    })

    await settle()

    expect(texts(editor.doc)).toEqual({ a: 'Alpha', c: 'Charlie' })
    expect(editor.trash).toHaveLength(1)
    expect(JSON.stringify(editor.trash[0])).toContain('Bravo remote')
  })

  it('reports an edit whose bullet was removed remotely and stays usable', async () => {
    const { server, session, editor, commit, duringPull, settle } = await openEditor()
    await server.remoteRemove('b')
    duringPull(() => { void commit(typeInto(editor.doc, 'b', ' lost')) })

    await settle()

    expect(texts(editor.doc)).toEqual({ a: 'Alpha', c: 'Charlie' })
    expect(session.getSnapshot().discardedEditError).toMatch(/could not be kept/)
  })

  it('projects remote changes that were stored before a synchronization failed', async () => {
    const { server, session, editor, commit, settle } = await openEditor()
    for (let index = 0; index < 101; index += 1) await server.remoteEdit('a', '.')
    let pulls = 0
    server.afterPull = () => { pulls += 1; if (pulls === 2) throw new Error('offline') }

    await session.synchronize()

    expect(session.getSnapshot().syncState.kind).toBe('server-unavailable')
    expect(texts(editor.doc).a).toBe(`Alpha${'.'.repeat(100)}`)
    await commit(typeInto(editor.doc, 'b', '!'))
    await settle()
    expect(texts(editor.doc)).toEqual({ a: `Alpha${'.'.repeat(101)}`, b: 'Bravo!', c: 'Charlie' })
  })
})
