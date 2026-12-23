// Remote projection application, tested against the canonical document alone.

import { afterEach, describe, expect, it } from 'vitest'
import { parseEventEnvelope, type EventEnvelope, type OutlineState } from '@forage/domain'
import { DocumentCoordinator } from '../editor/DocumentCoordinator'
import { EMPTY_DOC, normalizeOutlinerDoc } from '../editor/emptyDoc'
import type { CapturedEditorEvent } from '../editor/eventCapture'
import { HistoryRecorder } from '../editor/HistoryRecorder'
import { collectBullets, findBullet } from '../editor/outlineModel'
import type { JsonValue } from '../types/tree'
import { applyRemoteProjection } from './applyRemoteProjection'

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
  const history = new HistoryRecorder()
  const captured: CapturedEditorEvent[] = []
  coordinator = new DocumentCoordinator(normalizeOutlinerDoc(EMPTY_DOC) as JsonValue, {
    onTransaction: (root, appended) => {
      const event = history.record(root, appended, context)
      if (event) captured.push(event)
    },
  })
  const editor = coordinator.editor
  const view = coordinator.createView('a')
  const target = collectBullets(editor.state.doc).find((entry) => entry.systemRole === null)!.id
  const type = (text: string) => view.view.dispatch(view.state.tr.insertText(text, findBullet(view.state.doc, target)!.pos + 2))
  /** The current document with the user's bullet text replaced, as a server would project it. */
  const projected = (text: string): OutlineState => {
    const doc = editor.getJSON() as Record<string, unknown>
    const rewrite = (node: Record<string, unknown>): void => {
      const attrs = node.attrs as { nodeId?: string } | undefined
      if (node.type === 'listItem' && attrs?.nodeId === target) {
        const paragraph = (node.content as Array<Record<string, unknown>>)[0]!
        paragraph.content = [{ type: 'text', text }]
      }
      for (const child of (node.content as Array<Record<string, unknown>> | undefined) ?? []) rewrite(child)
    }
    rewrite(doc)
    return { doc, trash: [], shortcuts: [], schemaEpoch: 1 }
  }
  const texts = () => collectBullets(editor.state.doc).map((entry) => entry.text)
  return { history, captured, editor, view, type, projected, texts, target }
}

function agentResult(runId: string, targetNodeId: string): EventEnvelope {
  return parseEventEnvelope({
    id: `event-${runId}`, outlineId: 'outline-1', actorId: 'owner-1', deviceId: 'agent-instance',
    type: 'agent.result_committed', eventVersion: 1, documentVersion: 1, schemaEpoch: 1,
    baseRevision: 0, revision: 1, origin: 'agent', occurredAt: '2026-09-26T12:00:00.000Z',
    changeGroupId: `run_${runId}`,
    agentProvenance: { runId, skillId: 'research', sourceNodeId: targetNodeId, sourceUrls: [] },
    payload: { runId, targetNodeId, nodes: [{ type: 'text', nodeId: 'result-1', text: 'Result' }], sources: [] },
  })
}

describe('applyRemoteProjection', () => {
  it('replaces the document without capturing an event, and clears undo history', () => {
    const { history, captured, editor, view, type, projected, texts } = setup()
    type('local')
    expect(history.state.undo).toHaveLength(1)
    const before = captured.length
    const surface = { inert: false }

    const changed = applyRemoteProjection(editor, {
      state: projected('from the server'), historyInvalidated: false, appliedEvents: [],
    }, history, surface)

    expect(changed).toBe(true)
    expect(texts()).toContain('from the server')
    expect(collectBullets(view.state.doc).map((entry) => entry.text)).toContain('from the server')
    expect(captured).toHaveLength(before)
    expect(history.state).toEqual({ undo: [], redo: [] })
    expect(surface.inert).toBe(false)
    expect(editor.isEditable).toBe(true)
    // The mutation lock is released: the next local edit is accepted and captured.
    type('!')
    expect(captured).toHaveLength(before + 1)
  })

  it('keeps undo history when the projection matches the document', () => {
    const { history, editor, type, projected } = setup()
    type('local')
    const changed = applyRemoteProjection(editor, {
      state: projected('local'), historyInvalidated: false, appliedEvents: [],
    }, history)
    expect(changed).toBe(false)
    expect(history.state.undo).toHaveLength(1)
  })

  it('clears undo history when synchronization invalidated it, even without a document change', () => {
    const { history, editor, type, projected } = setup()
    type('local')
    applyRemoteProjection(editor, {
      state: projected('local'), historyInvalidated: true, appliedEvents: [],
    }, history)
    expect(history.state.undo).toEqual([])
  })

  it('records a single committed agent result as one undo step', () => {
    const { history, editor, type, projected, texts, target } = setup()
    type('local')

    applyRemoteProjection(editor, {
      state: projected('agent wrote this'), historyInvalidated: false, appliedEvents: [agentResult('run-1', target)],
    }, history)

    expect(history.state.undo.map((group) => group.id)).toEqual([expect.any(String), 'run_run-1'])
    expect(history.undo(editor)).toBe(true)
    expect(texts()).toContain('local')
    expect(texts()).not.toContain('agent wrote this')
  })

  it('rejects an invalid projection and leaves the editor unlocked and unchanged', () => {
    const { history, captured, editor, type, texts } = setup()
    type('local')
    const surface = { inert: false }
    const invalid: OutlineState = {
      doc: { type: 'doc', content: [{ type: 'notAnOutlineNode' }] }, trash: [], shortcuts: [], schemaEpoch: 1,
    }

    expect(() => applyRemoteProjection(editor, {
      state: invalid, historyInvalidated: false, appliedEvents: [],
    }, history, surface)).toThrow()

    expect(texts()).toContain('local')
    expect(history.state.undo).toHaveLength(1)
    expect(surface.inert).toBe(false)
    const before = captured.length
    type('!')
    expect(captured).toHaveLength(before + 1)
  })
})
