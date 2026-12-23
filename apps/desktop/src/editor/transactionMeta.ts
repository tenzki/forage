// Every string transaction metadata key the desktop sets or reads, with the type
// of its value. Use these accessors instead of a literal key, so a key cannot be
// misspelled and a value cannot be read as the wrong type.
//
// Plugin state changes addressed by a ProseMirror `PluginKey` stay with their plugin.

import type { Transaction } from '@tiptap/pm/state'
import type { DecorationSet } from '@tiptap/pm/view'
import type { TrashEntry } from '../types/tree'
import type { OutlinerUiState } from './outlinerUi'

export interface TransactionMeta<Value> {
  /** The raw key, for code that must enumerate or forward metadata. */
  readonly key: string
  get(transaction: Transaction): Value | undefined
  set(transaction: Transaction, value: Value): Transaction
}

function meta<Value>(key: string): TransactionMeta<Value> {
  return {
    key,
    get: (transaction) => transaction.getMeta(key) as Value | undefined,
    set: (transaction, value) => transaction.setMeta(key, value),
  }
}

export interface CompensationMetadata {
  type: 'document.undo_applied' | 'document.redo_applied'
  targetEventIds: string[]
}

export type EditorDomainMutation =
  | { type: 'trash.entry_added'; entry: TrashEntry }
  | { type: 'trash.entry_restored'; entryId: string }

export type PaneNavigationMeta = Pick<OutlinerUiState, 'zoomId' | 'backStack' | 'forwardStack'>

/** A projection from the server; it bypasses the mutation lock and is never captured. */
export const remoteMeta = meta<boolean>('forageRemote')
/** Who made the change. Absent means the desktop user. */
export const originMeta = meta<'agent' | 'desktop'>('forageOrigin')
/** Changes of one agent run share this identifier and undo together. */
export const changeGroupMeta = meta<string>('forageChangeGroup')
/** Marks an undo or redo, naming the events it compensates. */
export const compensationMeta = meta<CompensationMetadata>('forageCompensation')
/** A trash operation carried by the document change that performs it. */
export const domainMutationMeta = meta<EditorDomainMutation>('forageDomainMutation')
/** A pane catching up with the canonical document; never captured. */
export const projectionMeta = meta<boolean>('forageProjection')
/** The pane a canonical commit came from. */
export const paneIdMeta = meta<string>('foragePaneId')
/** Decoration-only change that carries no document meaning. */
export const transientMeta = meta<boolean>('forageTransient')
/** Streaming decorations copied from the canonical editor into a pane. */
export const streamingProjectionMeta = meta<DecorationSet>('forageStreamingProjection')
/** Agent activity copied from the canonical editor into a pane. */
export const sharedActivityMeta = meta<OutlinerUiState['agentActivity']>('forageSharedActivity')
/** A pane's own zoom and navigation stacks. */
export const paneNavigationMeta = meta<PaneNavigationMeta>('foragePaneNavigation')
/** The protected node whose title this transaction may change. */
export const systemTitleUpdateMeta = meta<string | null>('forageSystemTitleUpdate')
/** Maintenance of system nodes: its own change group, never in undo history. */
export const systemMaintenanceMeta = meta<boolean>('forageSystemMaintenance')
/** The protected daily note this transaction may move to the trash. */
export const systemNodeTrashMeta = meta<string | null>('forageSystemNodeTrash')

// Keys owned by ProseMirror and TipTap that the application also sets.
const ADD_TO_HISTORY = 'addToHistory'
const PREVENT_UPDATE = 'preventUpdate'

/** Keep the change out of undo history. */
export function excludeFromHistory(transaction: Transaction): Transaction {
  return transaction.setMeta(ADD_TO_HISTORY, false)
}

export function isExcludedFromHistory(transaction: Transaction): boolean {
  return transaction.getMeta(ADD_TO_HISTORY) === false
}

/** Suppress TipTap's `update` event for the change. */
export function suppressUpdate(transaction: Transaction): Transaction {
  return transaction.setMeta(PREVENT_UPDATE, true)
}

export function isUpdateSuppressed(transaction: Transaction): boolean {
  return transaction.getMeta(PREVENT_UPDATE) === true
}

/**
 * Metadata the two-view prototype forwards from a pane transaction to its
 * canonical commit: the application keys plus the ProseMirror and TipTap ones.
 */
export const PROTOTYPE_FORWARDED_META_KEYS: readonly string[] = [
  compensationMeta.key, domainMutationMeta.key, remoteMeta.key,
  ADD_TO_HISTORY, PREVENT_UPDATE, 'composition', 'uiEvent', 'paste',
]
