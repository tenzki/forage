import { describe, expect, it, vi } from 'vitest'
import { Node as ProseMirrorNode } from '@tiptap/pm/model'
import { EditorState, TextSelection } from '@tiptap/pm/state'
import { createOutlineSchema } from '@forage/document'
import { canonicalJson, sha256Hex } from '@forage/domain'
import {
  buildDocumentEvent,
  captureDocumentEvent,
  DOMAIN_MUTATION_META,
  documentHashMetrics,
  finalizeDocumentEvent,
} from './eventCapture'
import { remoteMeta } from './transactionMeta'

const docJson = {
  type: 'doc',
  content: [{
    type: 'bulletList',
    content: [{
      type: 'listItem',
      attrs: { nodeId: 'root', nodeType: 'user', collapsed: false, bulletKind: 'bullet', completed: false },
      content: [{ type: 'paragraph' }],
    }],
  }],
}

const context = {
  outlineId: 'outline-1',
  actorId: 'owner-1',
  deviceId: 'device-1',
  baseRevision: 0,
  nextEventId: () => 'event-1',
  nextChangeGroupId: () => 'change-1',
  now: () => '2026-08-30T12:00:00.000Z',
}

describe('editor event capture', () => {
  it('ignores a selection-only dispatch', async () => {
    const schema = createOutlineSchema()
    const state = EditorState.create({ schema, doc: schema.nodeFromJSON(docJson) })
    const selectionOnly = state.tr.setSelection(TextSelection.create(state.doc, 3))
    expect(await buildDocumentEvent(selectionOnly, [], context)).toBeNull()
  })

  it('ignores a remote projection replacement marked as non-emitting', async () => {
    const schema = createOutlineSchema()
    const state = EditorState.create({ schema, doc: schema.nodeFromJSON(docJson) })
    const transaction = state.tr.insertText('remote', 3).setMeta('preventUpdate', true)
    await expect(buildDocumentEvent(transaction, [], context)).resolves.toBeNull()
  })

  it('stores root and appended normalization steps as one reversible durable event', async () => {
    const schema = createOutlineSchema()
    const state = EditorState.create({ schema, doc: schema.nodeFromJSON(docJson) })
    const root = state.tr.insertText('A', 3)
    const afterRoot = state.apply(root)
    const appended = afterRoot.tr.setNodeMarkup(1, undefined, {
      ...afterRoot.doc.nodeAt(1)?.attrs,
      nodeId: 'normalized-id',
    })

    const event = await buildDocumentEvent(root, [appended], context)

    expect(event?.type).toBe('document.steps_applied')
    if (event?.type !== 'document.steps_applied') throw new Error('Expected a document event')
    expect(event.payload.steps).toHaveLength(2)
    expect(event.payload.inverseSteps).toHaveLength(2)
    expect(event?.changeGroupId).toBe('change-1')
  })

  it('captures ids and inverse steps synchronously before hashing', async () => {
    const schema = createOutlineSchema()
    const state = EditorState.create({ schema, doc: schema.nodeFromJSON(docJson) })
    const root = state.tr.insertText('A', 3)

    const captured = captureDocumentEvent(root, [], context)

    expect(captured).toMatchObject({
      id: 'event-1',
      type: 'document.steps_applied',
      changeGroupId: 'change-1',
      payload: { steps: expect.any(Array), inverseSteps: expect.any(Array) },
    })
    if (captured?.type !== 'document.steps_applied') throw new Error('Expected a document event')
    expect(captured.payload.inverseSteps).toHaveLength(1)
    await expect(finalizeDocumentEvent(captured!)).resolves.toMatchObject({ id: 'event-1' })
  })

  it('captures a trash move and its document removal as one durable event', async () => {
    const schema = createOutlineSchema()
    const state = EditorState.create({ schema, doc: schema.nodeFromJSON(docJson) })
    const root = state.tr.delete(1, state.doc.content.size - 1).setMeta(DOMAIN_MUTATION_META, {
      type: 'trash.entry_added',
      entry: {
        id: 'trash-1',
        deletedAt: '2026-08-30T12:00:00.000Z',
        originalParentId: null,
        originalIndex: 0,
        node: docJson.content[0].content[0],
      },
    })

    const captured = captureDocumentEvent(root, [], context)
    expect(captured).toMatchObject({
      type: 'trash.entry_added',
      payload: { entry: { id: 'trash-1' }, document: { steps: expect.any(Array) } },
    })
    const event = await finalizeDocumentEvent(captured!)
    if (event.type !== 'trash.entry_added') throw new Error('Expected a trash event')
    expect(event.payload.document).toMatchObject({
      beforeHash: expect.stringMatching(/^[a-f0-9]{64}$/),
      afterHash: expect.stringMatching(/^[a-f0-9]{64}$/),
      inverseSteps: expect.any(Array),
    })
  })

  describe('document hashing', () => {
    const hashOf = (doc: ProseMirrorNode) => sha256Hex(canonicalJson(doc.toJSON()))

    function documentHashes(event: Awaited<ReturnType<typeof buildDocumentEvent>>) {
      if (event?.type !== 'document.steps_applied') throw new Error('Expected a document event')
      return { beforeHash: event.payload.beforeHash, afterHash: event.payload.afterHash }
    }

    it('hashes the document once per transaction and chains consecutive events', async () => {
      const schema = createOutlineSchema()
      let state = EditorState.create({ schema, doc: schema.nodeFromJSON(docJson) })
      const documents = [state.doc]
      const captured = []
      for (const character of ['a', 'b', 'c']) {
        const root = state.tr.insertText(character, 3)
        captured.push(captureDocumentEvent(root, [], context)!)
        state = state.apply(root)
        // A selection-only dispatch between edits keeps the document and so the chain.
        state = state.apply(state.tr.setSelection(TextSelection.create(state.doc, 3)))
        documents.push(state.doc)
      }
      const hashedBefore = documentHashMetrics.computed

      const events = []
      for (const event of captured) events.push(documentHashes(await finalizeDocumentEvent(event)))

      // The starting document once, then one hash per transaction.
      expect(documentHashMetrics.computed - hashedBefore).toBe(4)
      expect(events[1].beforeHash).toBe(events[0].afterHash)
      expect(events[2].beforeHash).toBe(events[1].afterHash)
      const expected = await Promise.all(documents.map(hashOf))
      expect(events.map((event) => event.beforeHash)).toEqual(expected.slice(0, 3))
      expect(events.map((event) => event.afterHash)).toEqual(expected.slice(1))
    })

    it('computes one hash and serializes the document once for a typed character', async () => {
      const schema = createOutlineSchema()
      let state = EditorState.create({ schema, doc: schema.nodeFromJSON(docJson) })
      const first = state.tr.insertText('a', 3)
      await buildDocumentEvent(first, [], context)
      state = state.apply(first)
      const hashedBefore = documentHashMetrics.computed
      let serializations = 0
      const original = ProseMirrorNode.prototype.toJSON
      const spy = vi.spyOn(ProseMirrorNode.prototype, 'toJSON').mockImplementation(function (this: ProseMirrorNode) {
        if (this.type.name === 'doc') serializations += 1
        return original.call(this)
      })

      try {
        const typed = state.tr.insertText('b', 4)
        const captured = captureDocumentEvent(typed, [], context)!
        expect(serializations).toBe(0)
        await finalizeDocumentEvent(captured)
        expect(serializations).toBe(1)
        expect(documentHashMetrics.computed - hashedBefore).toBe(1)
        // The serialized documents stay available to callers that ask for them.
        expect(captured.before).toEqual(original.call(typed.before))
        expect(captured.after).toEqual(original.call(typed.doc))
      } finally {
        spy.mockRestore()
      }
    })

    it('chains across appended normalization and hashes the committed document', async () => {
      const schema = createOutlineSchema()
      let state = EditorState.create({ schema, doc: schema.nodeFromJSON(docJson) })
      const root = state.tr.insertText('A', 3)
      const afterRoot = state.apply(root)
      const appended = afterRoot.tr.setNodeMarkup(1, undefined, {
        ...afterRoot.doc.nodeAt(1)?.attrs,
        nodeId: 'normalized-id',
      })
      state = afterRoot.apply(appended)
      const next = state.tr.insertText('B', 4)
      const hashedBefore = documentHashMetrics.computed

      const first = documentHashes(await buildDocumentEvent(root, [appended], context))
      const second = documentHashes(await buildDocumentEvent(next, [], context))

      expect(documentHashMetrics.computed - hashedBefore).toBe(3)
      expect(first.afterHash).toBe(await hashOf(state.doc))
      expect(second.beforeHash).toBe(first.afterHash)
    })

    it('hashes the new starting document after an uncaptured change', async () => {
      const schema = createOutlineSchema()
      let state = EditorState.create({ schema, doc: schema.nodeFromJSON(docJson) })
      const local = state.tr.insertText('a', 3)
      const first = documentHashes(await buildDocumentEvent(local, [], context))
      state = state.apply(local)
      // A remote projection changes the document without a captured event.
      state = state.apply(state.tr.insertText('remote', 3).setMeta(remoteMeta.key, true))
      const next = state.tr.insertText('b', 3)

      const second = documentHashes(await buildDocumentEvent(next, [], context))

      expect(second.beforeHash).not.toBe(first.afterHash)
      expect(second.beforeHash).toBe(await hashOf(next.before))
      expect(second.afterHash).toBe(await hashOf(next.doc))
    })

    it('finalizes an event assembled elsewhere from its serialized documents', async () => {
      const schema = createOutlineSchema()
      const state = EditorState.create({ schema, doc: schema.nodeFromJSON(docJson) })
      const root = state.tr.insertText('A', 3)
      const captured = captureDocumentEvent(root, [], context)!

      const copied = documentHashes(await finalizeDocumentEvent({ ...captured }))

      expect(copied).toEqual(documentHashes(await finalizeDocumentEvent(captured)))
      expect(copied.afterHash).toBe(await hashOf(root.doc))
    })
  })
})
