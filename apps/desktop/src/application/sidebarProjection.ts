import { reportBackgroundError } from '../lib/errors'
import type { JsonValue, OutlineShortcut, TrashEntry } from '../types/tree'

/** The part of a materialized outline state the sidebar shows. */
export interface SidebarProjection {
  trash: TrashEntry[]
  shortcuts: OutlineShortcut[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function trashEntry(value: unknown): TrashEntry | null {
  if (!isRecord(value)) return null
  const { id, deletedAt, originalParentId, originalIndex, node } = value
  if (typeof id !== 'string' || typeof deletedAt !== 'string' || typeof originalIndex !== 'number') return null
  if (originalParentId !== null && typeof originalParentId !== 'string') return null
  if (!isRecord(node)) return null
  return { id, deletedAt, originalParentId, originalIndex, node: node as JsonValue }
}

function shortcut(value: unknown): OutlineShortcut | null {
  if (!isRecord(value) || typeof value.target !== 'string') return null
  if (value.type === 'node' || value.type === 'tag') return { type: value.type, target: value.target }
  if (value.type !== 'search' || typeof value.label !== 'string') return null
  const scopeId = typeof value.scopeId === 'string' ? value.scopeId : null
  return { type: 'search', target: value.target, label: value.label, scopeId }
}

function collect<T>(values: readonly unknown[], parse: (value: unknown) => T | null, kind: string): T[] {
  const parsed: T[] = []
  let dropped = 0
  for (const value of values) {
    const item = parse(value)
    if (item) parsed.push(item)
    else dropped += 1
  }
  if (dropped) reportBackgroundError('outline-projection', new Error(`Ignored ${dropped} unreadable ${kind} in the stored outline state.`))
  return parsed
}

/**
 * Reads trash and shortcuts out of a materialized outline state. The domain reducer keeps
 * them as plain JSON, so they are checked here once instead of being cast where they are used.
 * An unreadable entry is skipped and reported; it stays in the event store untouched.
 */
export function sidebarProjection(state: { trash: readonly unknown[]; shortcuts: readonly unknown[] }): SidebarProjection {
  return {
    trash: collect(state.trash, trashEntry, 'trash entries'),
    shortcuts: collect(state.shortcuts, shortcut, 'shortcuts'),
  }
}
