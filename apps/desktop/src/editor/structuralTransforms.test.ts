// Structural edits are targeted ProseMirror transforms (OpenSpec change
// harden-architecture-boundaries, section 9). These tests assert what the
// document-level tests in outlineStructure.test.ts and outlineModel.test.ts
// cannot: the size of the recorded steps, that they rebase over a concurrent
// edit elsewhere, that they invert, and that every targeted transform produces
// exactly the document the original whole-document implementation produced.

import { afterEach, describe, expect, it, vi } from 'vitest'
import { Editor } from '@tiptap/core'
import type { Editor as ReactEditor } from '@tiptap/react'
import StarterKit from '@tiptap/starter-kit'
import type { Node as ProseMirrorNode } from '@tiptap/pm/model'
import { TextSelection, type Transaction } from '@tiptap/pm/state'
import { Transform } from '@tiptap/pm/transform'
import { applySerializedSteps, rebaseSerializedSteps, type SerializedStepBatch } from '@forage/document'

const ids = vi.hoisted(() => ({ next: 0 }))
vi.mock('../types/tree', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../types/tree')>()),
  newNodeId: () => `generated-${++ids.next}`,
}))

import type { TrashEntry } from '../types/tree'
import { BulletAttributes, OutlinerKeymap } from './extensions'
import { BulletNote } from './bulletNote'
import { captureDocumentEvent } from './eventCapture'
import { GeneratedImage, GeneratedImageItem, OutlineBulletList, OutlineListItem } from './generatedImage'
import { collectBacklinks, InternalLink } from './internalLinks'
import { OutlinerUi } from './outlinerUi'
import {
  collectBullets,
  duplicateBullet,
  findBullet,
  indentSelectedBullets,
  moveBulletById,
  moveBulletTo,
  onStructuralEditFallback,
  outdentSelectedBullets,
  restoreBullet,
  trashBullet,
  wholeDocumentReferenceEdits,
  type MovePlacement,
} from './outlineModel'
import {
  dispatchPersistentRedo,
  dispatchPersistentUndo,
  recordDocumentChange,
  type PersistentHistoryState,
} from './persistentHistory'

type Json = Record<string, unknown>

const editors: Editor[] = []
const fallbacks: string[] = []

afterEach(() => {
  for (const editor of editors.splice(0)) editor.destroy()
  onStructuralEditFallback(null)
  fallbacks.length = 0
})

function watchFallbacks(): void {
  onStructuralEditFallback((operation, error) => {
    fallbacks.push(`${operation}: ${error instanceof Error ? error.message : String(error)}`)
  })
}

function makeEditor(content: Json): Editor {
  const editor = new Editor({
    element: document.createElement('div'),
    extensions: [
      StarterKit.configure({ bulletList: false, listItem: false, trailingNode: false }),
      OutlineListItem,
      OutlineBulletList,
      GeneratedImageItem,
      GeneratedImage,
      BulletAttributes,
      BulletNote,
      InternalLink,
      OutlinerKeymap,
      OutlinerUi,
    ],
    content,
  })
  editors.push(editor)
  return editor
}

function item(id: string, text: string, children: Json[] = [], attrs: Json = {}): Json {
  return {
    type: 'listItem',
    attrs: {
      nodeId: id,
      nodeType: 'user',
      collapsed: false,
      bulletKind: 'bullet',
      completed: false,
      systemRole: null,
      dailyDate: null,
      ...attrs,
    },
    content: [
      { type: 'paragraph', ...(text ? { content: [{ type: 'text', text }] } : {}) },
      ...(children.length ? [{ type: 'bulletList', content: children }] : []),
    ],
  }
}

function outlineDoc(items: Json[]): Json {
  return { type: 'doc', content: [{ type: 'bulletList', content: items }] }
}

interface Recorded {
  root: Transaction
  appended: readonly Transaction[]
}

/** Record every document-changing dispatch as the capture pipeline sees it. */
function record(editor: Editor): Recorded[] {
  const recorded: Recorded[] = []
  editor.on('transaction', ({ transaction, appendedTransactions }) => {
    if ([transaction, ...appendedTransactions].some((candidate) => candidate.docChanged)) {
      recorded.push({ root: transaction, appended: appendedTransactions })
    }
  })
  return recorded
}

let eventCounter = 0
function capture(recorded: Recorded) {
  const event = captureDocumentEvent(recorded.root, recorded.appended, {
    outlineId: 'outline',
    actorId: 'actor',
    deviceId: 'device',
    baseRevision: 0,
    nextEventId: () => `event-${++eventCounter}`,
    nextChangeGroupId: () => `group-${eventCounter}`,
  })
  if (!event) throw new Error('Expected a captured event')
  return event
}

function batchOf(recorded: Recorded): SerializedStepBatch {
  const event = capture(recorded)
  if (event.type === 'trash.entry_added' || event.type === 'trash.entry_restored') {
    return event.payload.document
  }
  return { steps: event.payload.steps, inverseSteps: event.payload.inverseSteps }
}

function serializedSize(batch: SerializedStepBatch): number {
  return JSON.stringify(batch.steps).length + JSON.stringify(batch.inverseSteps).length
}

function place(editor: Editor, id: string, offset = 0): void {
  const entry = findBullet(editor.state.doc, id)
  if (!entry) throw new Error(`No bullet ${id}`)
  editor.view.dispatch(editor.state.tr.setSelection(
    TextSelection.create(editor.state.doc, entry.pos + 2 + offset),
  ))
}

function render(doc: ProseMirrorNode): string {
  return collectBullets(doc)
    .map((entry) => `${'  '.repeat(entry.ancestorIds.length)}${entry.id}`)
    .join('\n')
}

interface Scenario {
  name: string
  /** Runs before the measured edit; its result is passed to `run`. */
  setup?: (editor: Editor) => unknown
  run: (editor: Editor, prepared: unknown) => unknown
}

// ---------------------------------------------------------------------------
// Step size
// ---------------------------------------------------------------------------

const SECTIONS = 100
const CHILDREN = 19

function largeOutline(): Json {
  const sections: Json[] = []
  for (let section = 0; section < SECTIONS; section += 1) {
    const children: Json[] = []
    for (let child = 0; child < CHILDREN; child += 1) {
      children.push(item(`s${section}c${child}`, `Section ${section} child ${child} with some text`))
    }
    sections.push(item(`s${section}`, `Section ${section}`, children))
  }
  return outlineDoc(sections)
}

const trashLeaf = (editor: Editor) => {
  const entry = trashBullet(editor, 's50c5')
  if (!entry) throw new Error('Expected a trash entry')
  return entry
}

const sizeScenarios: Scenario[] = [
  { name: 'indent', run: (editor) => { place(editor, 's50c10'); return indentSelectedBullets(editor) } },
  { name: 'outdent of a last child', run: (editor) => { place(editor, 's50c18'); return outdentSelectedBullets(editor) } },
  { name: 'outdent of a middle child', run: (editor) => { place(editor, 's50c5'); return outdentSelectedBullets(editor) } },
  { name: 'move across the outline', run: (editor) => moveBulletTo(editor, 's10c3', 's80', 'inside') },
  { name: 'move by one sibling', run: (editor) => moveBulletById(editor, 's50c5', 1) },
  { name: 'duplicate', run: (editor) => duplicateBullet(editor, 's50c5') },
  { name: 'trash', run: (editor) => Boolean(trashBullet(editor, 's50c5')) },
  { name: 'restore', setup: trashLeaf, run: (editor, entry) => restoreBullet(editor, entry as TrashEntry) },
]

/** Serialized forward plus inverse steps of one leaf edit; a leaf is about 300 characters. */
const LEAF_EDIT_BOUND = 2_500

describe('structural edit step size', () => {
  it('builds an outline of 2,000 bullets', () => {
    const editor = makeEditor(largeOutline())
    expect(collectBullets(editor.state.doc)).toHaveLength(SECTIONS * (CHILDREN + 1))
    expect(JSON.stringify(editor.state.doc.toJSON()).length).toBeGreaterThan(400_000)
  })

  it.each(sizeScenarios)('records steps proportional to the bullet for $name', (scenario) => {
    watchFallbacks()
    const editor = makeEditor(largeOutline())
    const prepared = scenario.setup?.(editor)
    const recorded = record(editor)

    expect(scenario.run(editor, prepared)).toBe(true)

    expect(recorded).toHaveLength(1)
    expect(serializedSize(batchOf(recorded[0]))).toBeLessThan(LEAF_EDIT_BOUND)
    expect(fallbacks).toEqual([])
  })

  it('records a move of a whole section in proportion to that section', () => {
    const editor = makeEditor(largeOutline())
    const documentSize = JSON.stringify(editor.state.doc.toJSON()).length
    const sectionSize = JSON.stringify(findBullet(editor.state.doc, 's10')!.node.toJSON()).length
    const recorded = record(editor)

    expect(moveBulletTo(editor, 's10', 's80', 'after')).toBe(true)

    const size = serializedSize(batchOf(recorded[0]))
    // The section is serialized once in the forward insert and once in the inverse of its removal.
    expect(size).toBeLessThan(sectionSize * 2 + LEAF_EDIT_BOUND)
    expect(size).toBeLessThan(documentSize / 20)
  })

  it('records an indent of a whole section without serializing the section', () => {
    const editor = makeEditor(largeOutline())
    const recorded = record(editor)
    place(editor, 's10')

    expect(indentSelectedBullets(editor)).toBe(true)

    expect(serializedSize(batchOf(recorded[0]))).toBeLessThan(LEAF_EDIT_BOUND)
  })

  it('undoes a move with a compensating event that leaves unrelated nodes untouched', () => {
    const editor = makeEditor(largeOutline())
    const before = editor.state.doc
    const recorded = record(editor)
    const history: PersistentHistoryState = { undo: [], redo: [] }

    expect(moveBulletTo(editor, 's10c3', 's80', 'inside')).toBe(true)
    const event = capture(recorded[0])
    if (event.type !== 'document.steps_applied') throw new Error('Expected a document event')
    recordDocumentChange(history, event)
    expect(dispatchPersistentUndo(editor as unknown as ReactEditor, history)).not.toBeNull()

    expect(recorded).toHaveLength(2)
    expect(serializedSize(batchOf(recorded[1]))).toBeLessThan(LEAF_EDIT_BOUND)
    expect(editor.state.doc.eq(before)).toBe(true)
    // Unrelated sections are the very same nodes, not equal copies.
    expect(editor.state.doc.firstChild!.child(40)).toBe(before.firstChild!.child(40))
  })
})

// ---------------------------------------------------------------------------
// Rebase, inversion, identity
// ---------------------------------------------------------------------------

function smallOutline(): Json {
  return outlineDoc([
    item('first', 'First'),
    item('a', 'A', [
      item('a1', 'A one'),
      item('a2', 'A two', [item('a2x', 'A two child')]),
      item('a3', 'A three'),
    ]),
    item('b', 'B', [item('b1', 'B one'), item('b2', 'B two')], { collapsed: true }),
    item('c', 'C', [item('c1', 'C one')]),
    item('last', 'Last'),
  ])
}

const trashA2 = (editor: Editor) => {
  const entry = trashBullet(editor, 'a2')
  if (!entry) throw new Error('Expected a trash entry')
  return entry
}

const scenarios: Scenario[] = [
  { name: 'indent', run: (editor) => { place(editor, 'a2', 2); return indentSelectedBullets(editor) } },
  { name: 'indent below a collapsed sibling', run: (editor) => { place(editor, 'c'); return indentSelectedBullets(editor) } },
  { name: 'outdent of a last child', run: (editor) => { place(editor, 'a3'); return outdentSelectedBullets(editor) } },
  { name: 'outdent of a middle child', run: (editor) => { place(editor, 'a2'); return outdentSelectedBullets(editor) } },
  { name: 'outdent of an only child', run: (editor) => { place(editor, 'c1'); return outdentSelectedBullets(editor) } },
  { name: 'move inside another branch', run: (editor) => moveBulletTo(editor, 'a2', 'b', 'inside') },
  { name: 'move before a bullet in another branch', run: (editor) => moveBulletTo(editor, 'b1', 'a1', 'before') },
  { name: 'move of an only child', run: (editor) => moveBulletTo(editor, 'c1', 'a3', 'after') },
  { name: 'move to the end of the outline root', run: (editor) => moveBulletTo(editor, 'a2', null) },
  { name: 'move by one sibling', run: (editor) => moveBulletById(editor, 'a1', 1) },
  { name: 'duplicate', run: (editor) => duplicateBullet(editor, 'a2') },
  { name: 'trash', run: (editor) => Boolean(trashBullet(editor, 'a2')) },
  { name: 'trash of an only child', run: (editor) => Boolean(trashBullet(editor, 'c1')) },
  { name: 'restore', setup: trashA2, run: (editor, entry) => restoreBullet(editor, entry as TrashEntry) },
]

describe.each(scenarios)('structural edit: $name', (scenario) => {
  it.each(['first', 'last'])('rebases over a concurrent text edit in "%s"', (remoteBullet) => {
    watchFallbacks()
    const firstId = ids.next
    const local = makeEditor(smallOutline())
    const prepared = scenario.setup?.(local)
    const base = local.state.doc
    const recorded = record(local)
    const idsBeforeRun = ids.next
    expect(scenario.run(local, prepared)).toBe(true)
    const batch = batchOf(recorded[0])

    const remote = new Transform(base)
    remote.insert(findBullet(base, remoteBullet)!.pos + 2, base.type.schema.text('REMOTE '))
    const remoteSteps = remote.steps.map((step) => step.toJSON() as Record<string, unknown>)

    const rebased = rebaseSerializedSteps(base, batch, remoteSteps)

    // The same edit made after the remote change is the expected outcome.
    ids.next = idsBeforeRun
    const expected = makeEditor(remote.doc.toJSON() as Json)
    expect(scenario.run(expected, prepared)).toBe(true)
    ids.next = Math.max(ids.next, firstId)

    expect(rebased.steps).toHaveLength(batch.steps.length)
    expect(rebased.doc.toJSON()).toEqual(expected.state.doc.toJSON())
    expect(findBullet(rebased.doc, remoteBullet)!.text).toContain('REMOTE ')
    expect(fallbacks).toEqual([])
  })

  it('inverts and reapplies', () => {
    const editor = makeEditor(smallOutline())
    const prepared = scenario.setup?.(editor)
    const before = editor.state.doc
    const recorded = record(editor)

    expect(scenario.run(editor, prepared)).toBe(true)

    const after = editor.state.doc
    const batch = batchOf(recorded[0])
    const undone = applySerializedSteps(after, batch.inverseSteps)
    expect(undone.eq(before)).toBe(true)
    expect(applySerializedSteps(undone, batch.steps).eq(after)).toBe(true)
  })

  it('happens in one transaction and leaves a valid document', () => {
    const editor = makeEditor(smallOutline())
    const prepared = scenario.setup?.(editor)
    const recorded = record(editor)

    expect(scenario.run(editor, prepared)).toBe(true)

    expect(recorded).toHaveLength(1)
    // Identity needs no repair: the edit itself leaves every id present and unique.
    expect(recorded[0].appended.some((transaction) => transaction.docChanged)).toBe(false)
    const bulletIds = collectBullets(editor.state.doc).map((entry) => entry.id)
    expect(new Set(bulletIds).size).toBe(bulletIds.length)
    expect(() => editor.state.doc.check()).not.toThrow()
  })
})

describe('structural edit undo and redo', () => {
  const undoable = scenarios.filter((scenario) => !/trash|restore/u.test(scenario.name))

  it.each(undoable)('round-trips $name through persistent history', (scenario) => {
    const editor = makeEditor(smallOutline())
    const before = editor.state.doc
    const recorded = record(editor)
    const history: PersistentHistoryState = { undo: [], redo: [] }

    expect(scenario.run(editor, undefined)).toBe(true)
    const after = editor.state.doc
    const event = capture(recorded[0])
    if (event.type !== 'document.steps_applied') throw new Error('Expected a document event')
    recordDocumentChange(history, event)

    expect(dispatchPersistentUndo(editor as unknown as ReactEditor, history)).not.toBeNull()
    expect(editor.state.doc.eq(before)).toBe(true)
    expect(dispatchPersistentRedo(editor as unknown as ReactEditor, history)).not.toBeNull()
    expect(editor.state.doc.eq(after)).toBe(true)
    expect(dispatchPersistentUndo(editor as unknown as ReactEditor, history)).not.toBeNull()
    expect(editor.state.doc.eq(before)).toBe(true)
  })

  it('round-trips trash and restore through their recorded steps', () => {
    const editor = makeEditor(smallOutline())
    const original = editor.state.doc
    const recorded = record(editor)

    const entry = trashBullet(editor, 'a2')
    expect(entry).not.toBeNull()
    const trashed = editor.state.doc
    expect(restoreBullet(editor, entry!)).toBe(true)
    const restored = editor.state.doc

    expect(restored.eq(original)).toBe(true)
    const trashBatch = batchOf(recorded[0])
    const restoreBatch = batchOf(recorded[1])
    // Undo of the restore, undo of the trash, then redo of both.
    const undoRestore = applySerializedSteps(restored, restoreBatch.inverseSteps)
    expect(undoRestore.eq(trashed)).toBe(true)
    const undoTrash = applySerializedSteps(undoRestore, trashBatch.inverseSteps)
    expect(undoTrash.eq(original)).toBe(true)
    const redoTrash = applySerializedSteps(undoTrash, trashBatch.steps)
    expect(redoTrash.eq(trashed)).toBe(true)
    expect(applySerializedSteps(redoTrash, restoreBatch.steps).eq(original)).toBe(true)
  })

  it('keeps trash and restore out of undo history and carries the trash mutation', () => {
    const editor = makeEditor(smallOutline())
    const recorded = record(editor)

    const entry = trashBullet(editor, 'a2')
    restoreBullet(editor, entry!)

    expect(recorded.map(({ root }) => root.getMeta('addToHistory'))).toEqual([false, false])
    expect(capture(recorded[0])).toMatchObject({ type: 'trash.entry_added', payload: { entry: { id: entry!.id } } })
    expect(capture(recorded[1])).toMatchObject({ type: 'trash.entry_restored', payload: { entryId: entry!.id } })
  })
})

describe('structural edit identity', () => {
  function linkedOutline(): Json {
    const linked = item('linker', 'see target')
    ;(linked.content as Json[])[0] = {
      type: 'paragraph',
      content: [{ type: 'text', text: 'see target', marks: [{ type: 'internalLink', attrs: { targetId: 'a2' } }] }],
    }
    const doc = smallOutline()
    ;((doc.content as Json[])[0].content as Json[]).push(linked)
    return doc
  }

  it.each<[string, (editor: Editor) => boolean]>([
    ['move', (editor) => moveBulletTo(editor, 'a2', 'c', 'inside')],
    ['move to root', (editor) => moveBulletTo(editor, 'a2', null)],
    ['indent', (editor) => { place(editor, 'a2'); return indentSelectedBullets(editor) }],
    ['outdent', (editor) => { place(editor, 'a2'); return outdentSelectedBullets(editor) }],
  ])('keeps the ids of a moved branch and its inbound links through %s', (_name, run) => {
    const editor = makeEditor(linkedOutline())
    const branch = findBullet(editor.state.doc, 'a2')!.node

    expect(run(editor)).toBe(true)

    const moved = findBullet(editor.state.doc, 'a2')!
    expect(moved.node.eq(branch)).toBe(true)
    expect(findBullet(editor.state.doc, 'a2x')!.ancestorIds.slice(-1)).toEqual(['a2'])
    expect(collectBacklinks(editor.state.doc, 'a2').map((backlink) => backlink.source.id)).toEqual(['linker'])
  })

  it('gives every duplicated bullet a new id in the same transaction and keeps the original', () => {
    const editor = makeEditor(linkedOutline())
    const idsBefore = collectBullets(editor.state.doc).map((entry) => entry.id)
    const recorded = record(editor)

    expect(duplicateBullet(editor, 'a')).toBe(true)

    const entries = collectBullets(editor.state.doc)
    const fresh = entries.filter((entry) => !idsBefore.includes(entry.id))
    expect(fresh.map((entry) => entry.text)).toEqual(['A', 'A one', 'A two', 'A two child', 'A three'])
    expect(new Set(entries.map((entry) => entry.id)).size).toBe(entries.length)
    expect(entries.filter((entry) => idsBefore.includes(entry.id))).toHaveLength(idsBefore.length)
    // The ids are part of the one committed transaction; the identity plugin has nothing to repair.
    expect(recorded).toHaveLength(1)
    expect(recorded[0].appended.some((transaction) => transaction.docChanged)).toBe(false)
    // The link still resolves to the original, not to the copy.
    expect(findBullet(editor.state.doc, 'a2')!.ancestorIds).toEqual(['a'])
    expect(collectBacklinks(editor.state.doc, 'a2')).toHaveLength(1)
    // The caret lands in the copy.
    expect(editor.state.selection.from).toBe(fresh[0].pos + 2)
  })

  it('lets the identity plugin replace a restored descendant id that is live again', () => {
    const editor = makeEditor(smallOutline())
    const entry = trashBullet(editor, 'a2')!
    // A new live bullet takes the id of the trashed child before the restore.
    const duplicateId = item('a2x', 'Impostor')
    editor.view.dispatch(editor.state.tr.insert(1, editor.schema.nodeFromJSON(duplicateId)))
    const recorded = record(editor)

    expect(restoreBullet(editor, entry)).toBe(true)

    const entries = collectBullets(editor.state.doc)
    expect(new Set(entries.map((candidate) => candidate.id)).size).toBe(entries.length)
    expect(entries.filter((candidate) => candidate.text === 'A two child')).toHaveLength(1)
    expect(recorded).toHaveLength(1)
    expect(recorded[0].appended.some((transaction) => transaction.docChanged)).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// Property: targeted transforms equal the whole-document reference
// ---------------------------------------------------------------------------

function mulberry32(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let value = state
    value = Math.imul(value ^ (value >>> 15), value | 1)
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61)
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296
  }
}

function randomOutline(random: () => number): Json {
  let counter = 0
  const made: string[] = []
  const int = (bound: number) => Math.floor(random() * bound)

  function image(): Json {
    return {
      type: 'generatedImageItem',
      content: [{ type: 'generatedImage', attrs: { assetId: 'a'.repeat(64), alt: `image ${counter++}` } }],
    }
  }

  function bullet(depth: number, attrs: Json = {}): Json {
    const id = `n${counter++}`
    const text = random() < 0.1 ? '' : `Text ${id} ${'x'.repeat(int(6))}`
    const marks = made.length && random() < 0.12
      ? [{ type: 'internalLink', attrs: { targetId: made[int(made.length)] } }]
      : undefined
    made.push(id)
    const children: Json[] = []
    if (depth < 4 && random() < 0.45) {
      const count = 1 + int(4)
      for (let index = 0; index < count; index += 1) {
        children.push(random() < 0.07 ? image() : bullet(depth + 1))
      }
    }
    return {
      type: 'listItem',
      attrs: {
        nodeId: id,
        nodeType: random() < 0.2 ? 'ai' : 'user',
        collapsed: children.length > 0 && random() < 0.25,
        bulletKind: random() < 0.2 ? 'todo' : 'bullet',
        completed: random() < 0.1,
        systemRole: null,
        dailyDate: null,
        ...attrs,
      },
      content: [
        { type: 'paragraph', ...(text ? { content: [{ type: 'text', text, ...(marks ? { marks } : {}) }] } : {}) },
        ...(random() < 0.12 ? [{ type: 'bulletNote', content: [{ type: 'text', text: `note ${id}` }] }] : []),
        ...(children.length ? [{ type: 'bulletList', content: children }] : []),
      ],
    }
  }

  const top: Json[] = []
  if (random() < 0.3) {
    top.push(bullet(3, { systemRole: 'inbox' }))
    const days: Json[] = []
    const dayCount = int(3)
    for (let day = 0; day < dayCount; day += 1) {
      days.push(bullet(2, { systemRole: 'daily-note', dailyDate: `2026-08-${10 + day}` }))
    }
    const container = bullet(4, { systemRole: 'daily-notes' }) as { content: Json[] }
    if (days.length) container.content.push({ type: 'bulletList', content: days })
    top.push(container)
  }
  const count = 1 + int(5)
  for (let index = 0; index < count; index += 1) {
    top.push(bullet(0))
    if (random() < 0.05) top.push(image())
  }
  const content: Json[] = [{ type: 'bulletList', content: top }]
  if (random() < 0.08) content.push({ type: 'bulletList', content: [bullet(2)] })
  return { type: 'doc', content }
}

type Operation =
  | { kind: 'indent' | 'outdent' }
  | { kind: 'move'; sourceId: string; targetId: string | null; placement: MovePlacement }
  | { kind: 'moveBy'; id: string; direction: -1 | 1 }
  | { kind: 'duplicate'; id: string }
  | { kind: 'trash'; id: string }
  | { kind: 'restore'; entry: TrashEntry }

function applyOperation(editor: Editor, operation: Operation, reference: boolean): unknown {
  const edits = reference
    ? wholeDocumentReferenceEdits
    : { indentSelectedBullets, outdentSelectedBullets, moveBulletTo, duplicateBullet, trashBullet, restoreBullet }
  switch (operation.kind) {
    case 'indent': return edits.indentSelectedBullets(editor)
    case 'outdent': return edits.outdentSelectedBullets(editor)
    case 'move': return edits.moveBulletTo(editor, operation.sourceId, operation.targetId, operation.placement)
    case 'moveBy': {
      if (!reference) return moveBulletById(editor, operation.id, operation.direction)
      // moveBulletById resolves its target and delegates; mirror it onto the reference.
      const entries = collectBullets(editor.state.doc)
      const source = entries.find((entry) => entry.id === operation.id)
      if (!source) return false
      const siblings = entries.filter((entry) => entry.parentListPos === source.parentListPos)
      const target = siblings[siblings.findIndex((entry) => entry.id === operation.id) + operation.direction]
      const placement = operation.direction < 0 ? 'before' : 'after'
      if (target) return edits.moveBulletTo(editor, operation.id, target.id, placement)
      const parentId = source.ancestorIds[source.ancestorIds.length - 1]
      return parentId ? edits.moveBulletTo(editor, operation.id, parentId, placement) : false
    }
    case 'duplicate': return edits.duplicateBullet(editor, operation.id)
    case 'trash': {
      const entry = edits.trashBullet(editor, operation.id)
      return entry ? { ...entry, deletedAt: 'normalized' } : null
    }
    case 'restore': return edits.restoreBullet(editor, operation.entry)
  }
}

describe('targeted structural transforms match the whole-document reference', () => {
  it('produces identical documents, results and selections for seeded random edits', () => {
    watchFallbacks()
    // STRUCTURAL_PROPERTY_CASES and STRUCTURAL_PROPERTY_FIRST_SEED run a longer or
    // different soak; seeds are stable, so a failure reproduces.
    const CASES = Number(process.env.STRUCTURAL_PROPERTY_CASES) || 300
    const FIRST_SEED = Number(process.env.STRUCTURAL_PROPERTY_FIRST_SEED) || 1
    /** Compare cheaply; build the failure context only for a mismatch. */
    const same = (actual: unknown, expected: unknown, context: () => string) => {
      if (JSON.stringify(actual) !== JSON.stringify(expected)) expect(actual, context()).toEqual(expected)
    }
    const OPERATIONS_PER_CASE = 8
    const applied: Record<string, number> = {}
    const rejected: Record<string, number> = {}

    for (let seed = FIRST_SEED; seed < FIRST_SEED + CASES; seed += 1) {
      const random = mulberry32(seed * 7919)
      const int = (bound: number) => Math.floor(random() * bound)
      const content = randomOutline(random)
      const targeted = makeEditor(content)
      const reference = makeEditor(content)
      const trash: TrashEntry[] = []
      const log: string[] = []

      for (let step = 0; step < OPERATIONS_PER_CASE; step += 1) {
        const entries = collectBullets(targeted.state.doc)
        if (!entries.length) break
        const pick = () => entries[int(entries.length)]
        const anyId = () => (random() < 0.04 ? 'missing-id' : pick().id)

        // The same selection in both editors: a caret, or a range across bullets.
        const first = pick()
        const second = pick()
        const caret = first.pos + 2 + int((first.node.firstChild?.content.size ?? 0) + 1)
        const ranged = random() < 0.35
        const [from, to] = [first, second].sort((left, right) => left.pos - right.pos)
        const anchor = ranged ? from.pos + 2 : caret
        const head = ranged ? to.pos + 2 + (to.node.firstChild?.content.size ?? 0) : caret
        for (const editor of [targeted, reference]) {
          editor.view.dispatch(editor.state.tr.setSelection(
            TextSelection.create(editor.state.doc, anchor, head),
          ))
        }

        const roll = random()
        let operation: Operation
        if (roll < 0.2) operation = { kind: 'indent' }
        else if (roll < 0.4) operation = { kind: 'outdent' }
        else if (roll < 0.6) {
          operation = {
            kind: 'move',
            sourceId: anyId(),
            targetId: random() < 0.12 ? null : anyId(),
            placement: (['before', 'after', 'inside'] as const)[int(3)],
          }
        } else if (roll < 0.68) operation = { kind: 'moveBy', id: anyId(), direction: random() < 0.5 ? -1 : 1 }
        else if (roll < 0.78) operation = { kind: 'duplicate', id: anyId() }
        else if (roll < 0.9 || !trash.length) operation = { kind: 'trash', id: anyId() }
        else {
          const entry = { ...trash[int(trash.length)] }
          if (random() < 0.2) entry.originalIndex = int(7)
          if (random() < 0.2) entry.originalParentId = random() < 0.5 ? anyId() : null
          operation = { kind: 'restore', entry }
        }
        log.push(`${JSON.stringify(operation).slice(0, 160)} @ ${anchor}-${head}`)
        const outlineBefore = targeted.state.doc
        const context = () => `seed ${seed}, step ${step}\n${log.join('\n')}\n${render(outlineBefore)}`

        const idsBefore = ids.next
        const targetedResult = applyOperation(targeted, operation, false)
        const idsAfterTargeted = ids.next
        ids.next = idsBefore
        const referenceResult = applyOperation(reference, operation, true)

        same(targetedResult, referenceResult, context)
        same(ids.next, idsAfterTargeted, context)
        same(targeted.state.doc.toJSON(), reference.state.doc.toJSON(), context)
        targeted.state.doc.check()
        if (operation.kind !== 'trash') {
          // Trash sets no selection; see the dedicated test below.
          same(targeted.state.selection.toJSON(), reference.state.selection.toJSON(), context)
        }
        const counts = targetedResult ? applied : rejected
        counts[operation.kind] = (counts[operation.kind] ?? 0) + 1
        if (operation.kind === 'trash' && targetedResult) {
          trash.push({ ...(targetedResult as TrashEntry), deletedAt: '2026-08-30T12:00:00.000Z' })
        }
      }
      for (const editor of editors.splice(0)) editor.destroy()
    }

    // The run must exercise every operation both ways to mean anything.
    for (const kind of ['indent', 'outdent', 'move', 'moveBy', 'duplicate', 'trash', 'restore']) {
      expect(applied[kind] ?? 0, `applied ${kind}`).toBeGreaterThan(20)
    }
    for (const kind of ['indent', 'outdent', 'move', 'moveBy', 'restore']) {
      expect(rejected[kind] ?? 0, `rejected ${kind}`).toBeGreaterThan(5)
    }
    expect(fallbacks).toEqual([])
  }, 600_000)

  it('keeps the caret where it was when another bullet is trashed', () => {
    const editor = makeEditor(smallOutline())
    place(editor, 'a1', 3)

    expect(trashBullet(editor, 'c')).not.toBeNull()

    const caret = findBullet(editor.state.doc, 'a1')!
    expect(editor.state.selection.empty).toBe(true)
    expect(editor.state.selection.from).toBe(caret.pos + 2 + 3)
  })
})
