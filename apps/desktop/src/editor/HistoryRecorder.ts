// The one undo authority. It decides which change group a committed transaction
// joins and whether the change can be undone, and it owns the durable history
// that undo and redo walk. It persists nothing: `record` returns the captured
// event for the caller to append.

import type { Editor } from '@tiptap/core'
import type { Transaction } from '@tiptap/pm/state'
import {
  captureDocumentEvent,
  type CapturedDocumentEvent,
  type CapturedEditorEvent,
  type DocumentEventContext,
} from './eventCapture'
import {
  dispatchPersistentRedo,
  dispatchPersistentUndo,
  mergeLoadedHistory,
  recordDocumentChange,
  type PersistentHistoryState,
} from './persistentHistory'
import {
  changeGroupMeta,
  compensationMeta,
  domainMutationMeta,
  isExcludedFromHistory,
  originMeta,
  systemMaintenanceMeta,
} from './transactionMeta'

/** Consecutive inline edits in one bullet within this window share an undo step. */
export const TYPING_GROUP_WINDOW_MS = 500

export type HistoryRecordContext = Omit<DocumentEventContext, 'nextChangeGroupId'>

export interface HistoryRecorderOptions {
  now?: () => number
  nextId?: () => string
}

interface ActiveChangeGroup {
  id: string
  at: number
  key: string
}

/**
 * Identifies the text block a single-step inline edit happens in, or null when
 * the transaction is anything other than typing or deleting inside one block.
 */
function inlineHistoryKey(transaction: Transaction): string | null {
  if (transaction.steps.length !== 1) return null
  const step = transaction.steps[0].toJSON() as {
    stepType?: string
    from?: number
    to?: number
    slice?: { content?: Array<{ type?: string }> }
  }
  if (step.stepType !== 'replace' || step.from === undefined || step.to === undefined) return null
  if (step.slice?.content?.some((node) => !['text', 'hardBreak'].includes(node.type ?? ''))) return null
  const from = transaction.before.resolve(step.from)
  const to = transaction.before.resolve(step.to)
  if (from.parent !== to.parent || !['paragraph', 'bulletNote'].includes(from.parent.type.name)) return null
  for (let depth = from.depth; depth >= 0; depth -= 1) {
    const node = from.node(depth)
    if (node.type.name === 'listItem') return `${String(node.attrs.nodeId)}:${from.parent.type.name}`
  }
  return null
}

export class HistoryRecorder {
  private history: PersistentHistoryState = { undo: [], redo: [] }
  private activeGroup: ActiveChangeGroup | null = null
  private readonly now: () => number
  private readonly nextId: () => string

  constructor(options: HistoryRecorderOptions = {}) {
    this.now = options.now ?? (() => Date.now())
    this.nextId = options.nextId ?? (() => crypto.randomUUID())
  }

  /** The durable history, for inspection. Mutate it only through this class. */
  get state(): PersistentHistoryState {
    return this.history
  }

  /**
   * Capture one canonical commit and account for it in history. Returns the
   * event to persist, or null when the commit carries no document change.
   */
  record(
    transaction: Transaction,
    appended: readonly Transaction[],
    context: HistoryRecordContext,
  ): CapturedEditorEvent | null {
    if (![transaction, ...appended].some((candidate) => candidate.docChanged)) return null
    const systemMaintenance = systemMaintenanceMeta.get(transaction) === true
    const origin = String(originMeta.get(transaction) ?? 'desktop')
    const compensation = compensationMeta.get(transaction)
    const domainMutation = domainMutationMeta.get(transaction)
    const explicitGroup = changeGroupMeta.get(transaction)
    const historyExcluded = isExcludedFromHistory(transaction)
    const now = this.now()
    const inlineKey = appended.some((candidate) => candidate.docChanged)
      ? null
      : inlineHistoryKey(transaction)
    const historyKey = origin === 'agent'
      ? `agent:${String(explicitGroup ?? 'unscoped')}`
      : inlineKey ? `desktop:${inlineKey}` : null
    const prior = this.activeGroup
    const canReuseGroup = !compensation && historyKey !== null && prior?.key === historyKey
      && (origin === 'agent' || now - prior.at <= TYPING_GROUP_WINDOW_MS)
    const changeGroupId = systemMaintenance
      ? `system:${this.nextId()}`
      : canReuseGroup ? prior.id : this.nextId()
    this.activeGroup = compensation || systemMaintenance || domainMutation || historyKey === null
      ? null
      : { id: changeGroupId, at: now, key: historyKey }
    const captured = captureDocumentEvent(transaction, appended, {
      ...context,
      nextChangeGroupId: () => changeGroupId,
    })
    if (!captured) return null
    const historyEligible = !systemMaintenance
      && !domainMutation
      && captured.type === 'document.steps_applied'
      && (!historyExcluded || origin === 'agent')
    if (historyEligible && captured.type === 'document.steps_applied') {
      recordDocumentChange(this.history, captured)
    } else if (!compensation) {
      // An untracked document rewrite invalidates positional inverse steps.
      this.history = { undo: [], redo: [] }
    }
    return captured
  }

  /**
   * Add a change the server already committed, such as an agent result, as its
   * own undo step.
   */
  recordCommitted(event: CapturedDocumentEvent): void {
    this.activeGroup = null
    recordDocumentChange(this.history, event)
  }

  undo(editor: Editor): boolean {
    this.activeGroup = null
    return dispatchPersistentUndo(editor, this.history) !== null
  }

  redo(editor: Editor): boolean {
    this.activeGroup = null
    return dispatchPersistentRedo(editor, this.history) !== null
  }

  /** End the active change group, so the next edit starts a new undo step. */
  closeGroup(): void {
    this.activeGroup = null
  }

  /** Drop the active group and replace history, by default with an empty one. */
  reset(history: PersistentHistoryState = { undo: [], redo: [] }): void {
    this.activeGroup = null
    this.history = history
  }

  /** Put history read from the event store beneath what was recorded meanwhile. */
  mergeLoaded(loaded: PersistentHistoryState): void {
    this.history = mergeLoadedHistory(loaded, this.history)
  }
}
