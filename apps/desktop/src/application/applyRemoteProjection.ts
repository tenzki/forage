// Applies a synchronized outline to the canonical editor and reconciles undo
// history with it. Trash and shortcuts are not editor state; the caller takes
// them from the projection once this returns.

import type { Editor } from '@tiptap/core'
import { captureStepBatch, createOutlineSchema } from '@forage/document'
import type { CapturedDocumentEvent } from '../editor/eventCapture'
import { setEditorMutationLocked } from '../editor/extensions'
import type { HistoryRecorder } from '../editor/HistoryRecorder'
import { excludeFromHistory, remoteMeta, suppressUpdate } from '../editor/transactionMeta'
import type { SynchronizedOutline } from './OutlineSession'

/** The element made inert while the projection replaces the document. */
export interface InertSurface {
  inert: boolean
}

/**
 * Replace the editor's document with the projected one. Returns whether the
 * document changed. Throws when the projection is invalid or cannot be applied;
 * the editor is unlocked again either way.
 *
 * A projection that is exactly one committed agent result becomes an undo step.
 * Any other document change, or an invalidated history, clears undo history,
 * because its inverse steps no longer match the document.
 */
export function applyRemoteProjection(
  editor: Editor,
  projection: SynchronizedOutline,
  history: HistoryRecorder,
  surface: InertSurface | null = null,
): boolean {
  const { state: projected, historyInvalidated, appliedEvents } = projection
  const wasEditable = editor.isEditable
  setEditorMutationLocked(editor, true)
  if (surface) surface.inert = true
  try {
    const nextDoc = projected.doc
    createOutlineSchema().nodeFromJSON(nextDoc).check()
    const documentChanged = JSON.stringify(editor.getJSON()) !== JSON.stringify(nextDoc)
    let agentResultHistory: CapturedDocumentEvent | null = null
    if (documentChanged) {
      const projectedDoc = editor.schema.nodeFromJSON(nextDoc)
      const transaction = editor.state.tr.replaceWith(0, editor.state.doc.content.size, projectedDoc.content)
      excludeFromHistory(suppressUpdate(remoteMeta.set(transaction, true)))
      const remoteResult = appliedEvents.length === 1 && appliedEvents[0]?.type === 'agent.result_committed'
        ? appliedEvents[0]
        : null
      if (remoteResult) {
        agentResultHistory = {
          id: remoteResult.id,
          outlineId: remoteResult.outlineId,
          actorId: remoteResult.actorId,
          deviceId: remoteResult.deviceId,
          type: 'document.steps_applied', eventVersion: 1, documentVersion: 1, schemaEpoch: 1,
          baseRevision: remoteResult.baseRevision,
          origin: 'server', occurredAt: remoteResult.occurredAt,
          changeGroupId: remoteResult.changeGroupId ?? `run:${remoteResult.payload.runId}`,
          payload: captureStepBatch(editor.state.doc, transaction.steps),
          before: editor.state.doc.toJSON() as Record<string, unknown>,
          after: projectedDoc.toJSON() as Record<string, unknown>,
        }
      }
      editor.view.dispatch(transaction)
      if (!editor.state.doc.eq(projectedDoc)) {
        throw new Error('The synchronized outline projection could not be applied.')
      }
    }
    if ((documentChanged && !agentResultHistory) || historyInvalidated) history.reset()
    else if (agentResultHistory) history.recordCommitted(agentResultHistory)
    return documentChanged
  } finally {
    setEditorMutationLocked(editor, false)
    if (!editor.isDestroyed) editor.setEditable(wasEditable)
    if (surface) surface.inert = false
  }
}
