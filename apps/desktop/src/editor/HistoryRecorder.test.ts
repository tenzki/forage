// Undo grouping and history eligibility, tested against the canonical document
// alone: no component is rendered.

import { afterEach, describe, expect, it } from 'vitest'
import type { Editor } from '@tiptap/core'
import { insertExtensionSkillResult } from '../agent/insertIntoEditor'
import type { JsonValue } from '../types/tree'
import { DocumentCoordinator } from './DocumentCoordinator'
import { EMPTY_DOC, normalizeOutlinerDoc } from './emptyDoc'
import type { CapturedEditorEvent } from './eventCapture'
import { HistoryRecorder, TYPING_GROUP_WINDOW_MS } from './HistoryRecorder'
import { collectBullets, findBullet } from './outlineModel'
import { changeGroupMeta, excludeFromHistory, originMeta, systemMaintenanceMeta } from './transactionMeta'

const context = {
  outlineId: 'outline-1', actorId: 'owner-1', deviceId: 'device-1', baseRevision: 0,
  nextEventId: (() => { let next = 0; return () => `event-${next += 1}` })(),
}

let coordinator: DocumentCoordinator | null = null

afterEach(() => {
  coordinator?.destroy()
  coordinator = null
})

function setup() {
  let clock = 1_000
  let nextGroup = 0
  const recorder = new HistoryRecorder({ now: () => clock, nextId: () => `group-${nextGroup += 1}` })
  const captured: CapturedEditorEvent[] = []
  coordinator = new DocumentCoordinator(normalizeOutlinerDoc(EMPTY_DOC) as JsonValue, {
    onPaneSwitch: () => recorder.closeGroup(),
    onTransaction: (root, appended) => {
      const event = recorder.record(root, appended, context)
      if (event) captured.push(event)
    },
  })
  const view = coordinator.createView('a')
  const target = collectBullets(view.state.doc).find((entry) => entry.systemRole === null)!.id
  const end = (editor: Editor) => {
    const bullet = findBullet(editor.state.doc, target)!
    return bullet.pos + 2 + bullet.node.firstChild!.content.size
  }
  return {
    recorder, captured, view, target,
    canonical: coordinator.editor,
    advance: (ms: number) => { clock += ms },
    at: () => end(view),
    type: (text: string) => view.view.dispatch(view.state.tr.insertText(text, end(view))),
    texts: () => collectBullets(coordinator!.editor.state.doc).map((entry) => entry.text),
  }
}

describe('HistoryRecorder change groups', () => {
  it.each(['bold', 'italic', 'underline', 'strike', 'code'])('undoes and redoes %s as its own step', (mark) => {
    const { recorder, canonical, view, type, at, texts } = setup()
    type('Ship it')
    const plain = canonical.getJSON()
    view.chain().setTextSelection({ from: at() - 7, to: at() - 3 }).toggleMark(mark).run()
    const styled = canonical.getJSON()
    expect(styled).not.toEqual(plain)

    expect(recorder.undo(canonical)).toBe(true)
    expect(canonical.getJSON()).toEqual(plain)
    expect(view.getJSON()).toEqual(plain)
    expect(recorder.redo(canonical)).toBe(true)
    expect(canonical.getJSON()).toEqual(styled)
    expect(texts()).toContain('Ship it')
  })

  it('puts two keystrokes within the typing window in one change group', () => {
    const { recorder, captured, canonical, advance, type, texts } = setup()
    type('a')
    advance(TYPING_GROUP_WINDOW_MS)
    type('b')

    expect(captured.map((event) => event.changeGroupId)).toEqual(['group-1', 'group-1'])
    expect(recorder.state.undo).toHaveLength(1)
    expect(recorder.undo(canonical)).toBe(true)
    expect(texts()).not.toContain('ab')
    expect(texts()).not.toContain('a')
  })

  it('starts a new change group once the typing window has passed', () => {
    const { recorder, captured, canonical, advance, type, texts } = setup()
    type('a')
    advance(TYPING_GROUP_WINDOW_MS + 1)
    type('b')

    expect(captured.map((event) => event.changeGroupId)).toEqual(['group-1', 'group-2'])
    expect(recorder.undo(canonical)).toBe(true)
    expect(texts()).toContain('a')
  })

  it('keeps rapid typing and a structural edit as separate undo units', () => {
    const { recorder, view, canonical, type, target, texts } = setup()
    type('a')
    const bullet = findBullet(view.state.doc, target)!
    const afterBullet = bullet.pos + bullet.node.nodeSize
    const { listItem, paragraph } = view.schema.nodes
    view.view.dispatch(view.state.tr.insert(afterBullet, listItem.create(null, paragraph.create(null, view.schema.text('b')))))
    expect(texts()).toEqual(expect.arrayContaining(['a', 'b']))

    expect(recorder.undo(canonical)).toBe(true)
    expect(texts()).toContain('a')
    expect(texts()).not.toContain('b')
    expect(recorder.undo(canonical)).toBe(true)
    expect(texts()).not.toContain('a')
  })

  it('ends the active group when the pane changes or the caller closes it', () => {
    const { recorder, captured, type } = setup()
    type('a')
    recorder.closeGroup()
    type('b')
    expect(captured.map((event) => event.changeGroupId)).toEqual(['group-1', 'group-2'])
  })

  it('groups agent writes by their run regardless of time, and keeps them undoable', () => {
    const { recorder, captured, view, advance, at } = setup()
    const write = (text: string, group: string) => {
      const transaction = view.state.tr.insertText(text, at())
      originMeta.set(transaction, 'agent')
      changeGroupMeta.set(transaction, group)
      // Streaming writes stay out of ProseMirror history but remain one durable undo step.
      view.view.dispatch(excludeFromHistory(transaction))
    }
    write('one', 'run-1')
    advance(60_000)
    write('two', 'run-1')
    write('three', 'run-2')

    expect(captured.map((event) => event.changeGroupId)).toEqual(['group-1', 'group-1', 'group-2'])
    expect(recorder.state.undo.map((group) => group.events.length)).toEqual([2, 1])
  })

  it('undoes tags an extension added to a bullet', () => {
    const { recorder, view, canonical, type, target, texts } = setup()
    type('Ship it')
    insertExtensionSkillResult(view as never, target, 'run-tags', {
      version: 2, nodes: [], sources: [], tags: [{ nodeId: target, add: ['build', 'later'] }],
    }, [target])
    expect(texts()).toContain('Ship it #build #later')

    expect(recorder.undo(canonical)).toBe(true)
    expect(texts()).toContain('Ship it')
    expect(texts()).not.toContain('Ship it #build #later')
  })
})

describe('HistoryRecorder eligibility', () => {
  it('gives system maintenance its own group and clears history it would invalidate', () => {
    const { recorder, captured, view, type, at } = setup()
    type('a')
    const transaction = view.state.tr.insertText('maintained', at())
    systemMaintenanceMeta.set(transaction, true)
    view.view.dispatch(excludeFromHistory(transaction))

    expect(captured[1]!.changeGroupId).toBe('system:group-2')
    expect(recorder.state).toEqual({ undo: [], redo: [] })
  })

  it('clears history after a desktop change that is excluded from it', () => {
    const { recorder, view, type, at } = setup()
    type('a')
    view.view.dispatch(excludeFromHistory(view.state.tr.insertText('untracked', at())))
    expect(recorder.state.undo).toEqual([])
  })

  it('captures undo and redo as compensations without recording or clearing history', () => {
    const { recorder, captured, canonical, type, texts } = setup()
    type('a')
    expect(recorder.undo(canonical)).toBe(true)
    expect(captured.map((event) => event.type)).toEqual(['document.steps_applied', 'document.undo_applied'])
    expect(recorder.state.undo).toHaveLength(0)
    expect(recorder.state.redo).toHaveLength(1)

    expect(recorder.redo(canonical)).toBe(true)
    expect(captured[2]!.type).toBe('document.redo_applied')
    expect(texts()).toContain('a')
    expect(recorder.state.undo).toHaveLength(1)
  })

  it('reports nothing to undo instead of falling through to another history', () => {
    const { recorder, captured, canonical, type } = setup()
    type('x')
    expect(recorder.undo(canonical)).toBe(true)
    expect(recorder.undo(canonical)).toBe(false)
    expect(captured.filter((event) => event.type === 'document.undo_applied')).toHaveLength(1)
  })

  it('ignores transactions that do not change the document', () => {
    const { recorder, captured, view } = setup()
    view.view.dispatch(view.state.tr.setMeta('uiEvent', 'noop'))
    expect(captured).toEqual([])
    expect(recorder.state.undo).toEqual([])
  })

  it('resets to an empty or given history and merges loaded history beneath newer changes', () => {
    const { recorder, type } = setup()
    type('a')
    const recorded = recorder.state.undo[0]!
    const loaded = { id: 'loaded', events: [] }
    recorder.mergeLoaded({ undo: [loaded], redo: [] })
    expect(recorder.state.undo.map((group) => group.id)).toEqual(['loaded', recorded.id])

    recorder.reset()
    expect(recorder.state).toEqual({ undo: [], redo: [] })
    recorder.reset({ undo: [loaded], redo: [] })
    expect(recorder.state.undo).toEqual([loaded])
  })
})
