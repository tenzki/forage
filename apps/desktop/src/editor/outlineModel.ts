import type { Editor } from '@tiptap/core'
import { Fragment, Slice, type Node as ProseMirrorNode } from '@tiptap/pm/model'
import { TextSelection, type Transaction } from '@tiptap/pm/state'
import { ReplaceAroundStep, ReplaceStep } from '@tiptap/pm/transform'
import { newNodeId, type BulletKind, type JsonValue, type TrashEntry } from '../types/tree'
import { findSystemNode, isCanonicalDailyDate, type SystemRole } from '@forage/document'
import {
  SYSTEM_MAINTENANCE_META,
  SYSTEM_NODE_TRASH_META,
  SYSTEM_TITLE_UPDATE_META,
  validateSystemNodeAction,
} from './systemNodeGuards'
import { DOMAIN_MUTATION_META, type EditorDomainMutation } from './eventCapture'
import { excludeFromHistory } from './transactionMeta'

export interface BulletEntry {
  id: string
  text: string
  noteText: string
  pos: number
  node: ProseMirrorNode
  parentListPos: number
  siblingIndex: number
  ancestorIds: string[]
  bulletKind: BulletKind
  completed: boolean
  systemRole: SystemRole | null
  dailyDate: string | null
}

export type MovePlacement = 'before' | 'after' | 'inside'

type PmJson = {
  type: string
  attrs?: Record<string, unknown>
  content?: PmJson[]
  text?: string
  marks?: unknown[]
}

interface JsonItemLocation {
  node: PmJson
  list: PmJson
  index: number
}

// Documents are immutable. Cache the linear index for selection-only updates
// and callers that inspect the same projection more than once.
const bulletIndexes = new WeakMap<ProseMirrorNode, BulletEntry[]>()
export function collectBullets(doc: ProseMirrorNode): BulletEntry[] {
  const cached = bulletIndexes.get(doc)
  if (cached) return cached
  const entries: BulletEntry[] = []
  function visit(parent: ProseMirrorNode, parentPos: number, ancestors: string[]) {
    parent.forEach((node, offset, siblingIndex) => {
      const pos = parent.type.name === 'doc' ? offset : parentPos + 1 + offset
      let descendants = ancestors
      if (node.type.name === 'listItem' && node.attrs.nodeId) {
        let noteText = ''
        node.forEach(child => {
          if (child.type.name === 'bulletNote') noteText = child.textBetween(0, child.content.size, '\n', '\n')
        })
        entries.push({
          id: node.attrs.nodeId, text: node.firstChild?.textContent ?? '', noteText,
          pos, node, parentListPos: parentPos, siblingIndex, ancestorIds: ancestors,
          bulletKind: node.attrs.bulletKind === 'todo' ? 'todo' : 'bullet',
          completed: Boolean(node.attrs.completed), systemRole: node.attrs.systemRole ?? null,
          dailyDate: node.attrs.dailyDate ?? null,
        })
        descendants = [...ancestors, node.attrs.nodeId]
      }
      if (!node.isLeaf) visit(node, pos, descendants)
    })
  }
  visit(doc, -1, [])
  bulletIndexes.set(doc, entries)
  return entries
}

export function findBullet(doc: ProseMirrorNode, nodeId: string): BulletEntry | null {
  return collectBullets(doc).find((entry) => entry.id === nodeId) ?? null
}

export function currentBulletId(editor: Editor): string | null {
  const { $from } = editor.state.selection
  for (let depth = $from.depth; depth > 0; depth -= 1) {
    const node = $from.node(depth)
    if (node.type.name === 'listItem') return node.attrs.nodeId ?? null
  }
  return null
}

function asPmJson(value: JsonValue): PmJson {
  return value as unknown as PmJson
}

function cloneDocument(editor: Editor): PmJson {
  return structuredClone(editor.state.doc.toJSON()) as PmJson
}

function findJsonItem(node: PmJson, nodeId: string): JsonItemLocation | null {
  if (node.type === 'bulletList') {
    const items = node.content ?? []
    for (let index = 0; index < items.length; index += 1) {
      const item = items[index]
      if (item.type === 'listItem' && item.attrs?.nodeId === nodeId) {
        return { node: item, list: node, index }
      }
      const nested = findJsonItem(item, nodeId)
      if (nested) return nested
    }
  } else {
    for (const child of node.content ?? []) {
      const nested = findJsonItem(child, nodeId)
      if (nested) return nested
    }
  }
  return null
}

function containsItem(node: PmJson, nodeId: string): boolean {
  if (node.type === 'listItem' && node.attrs?.nodeId === nodeId) return true
  return (node.content ?? []).some((child) => containsItem(child, nodeId))
}

function rootList(doc: PmJson): PmJson | null {
  return (doc.content ?? []).find((node) => node.type === 'bulletList') ?? null
}

function childList(item: PmJson, create: boolean): PmJson | null {
  const existing = (item.content ?? []).find((node) => node.type === 'bulletList')
  if (existing || !create) return existing ?? null
  const list: PmJson = { type: 'bulletList', content: [] }
  item.content = [...(item.content ?? []), list]
  return list
}

function insertAt(list: PmJson, item: PmJson, index: number): void {
  const content = list.content ?? []
  content.splice(Math.max(0, Math.min(index, content.length)), 0, item)
  list.content = content
}

function pruneEmptyNestedLists(node: PmJson): void {
  if (!node.content) return
  for (const child of node.content) pruneEmptyNestedLists(child)
  node.content = node.content.filter((child) => (
    child.type !== 'bulletList' || Boolean(child.content?.length)
  ))
}

function isBlankItem(node: PmJson): boolean {
  if (node.type !== 'listItem') return false
  const paragraph = node.content?.[0]
  return node.content?.length === 1 && paragraph?.type === 'paragraph' && !paragraph.content?.length
}

interface StructuralDispatchOptions {
  allowedSystemNodeTrashId?: string
  domainMutation?: EditorDomainMutation
}

/** Whole-document replacement: the reference path. Targeted edits build their own transaction. */
function dispatchDocument(
  editor: Editor,
  json: PmJson,
  selectedId?: string,
  history = true,
  options: StructuralDispatchOptions = {},
): void {
  const next = editor.schema.nodeFromJSON(json)
  const transaction = editor.state.tr.replaceWith(0, editor.state.doc.content.size, next.content)
  dispatchStructural(editor, transaction, selectedId, history, options)
}

/**
 * Finish and dispatch the one transaction of a structural edit: metadata, then
 * the caret in `selectedId` at the offset it had before the edit.
 */
function dispatchStructural(
  editor: Editor,
  transaction: Transaction,
  selectedId?: string,
  history = true,
  options: StructuralDispatchOptions = {},
): void {
  const selectedOffset = selectedId && currentBulletId(editor) === selectedId
    && editor.state.selection.$from.parent.type === editor.state.schema.nodes.paragraph
    ? editor.state.selection.$from.parentOffset
    : 0
  if (!history) excludeFromHistory(transaction)
  if (options.allowedSystemNodeTrashId) {
    transaction.setMeta(SYSTEM_NODE_TRASH_META, options.allowedSystemNodeTrashId)
  }
  if (options.domainMutation) transaction.setMeta(DOMAIN_MUTATION_META, options.domainMutation)
  if (selectedId) {
    const moved = findBullet(transaction.doc, selectedId)
    if (moved) {
      const textSize = moved.node.firstChild?.content.size ?? 0
      transaction.setSelection(TextSelection.create(
        transaction.doc,
        moved.pos + 2 + Math.min(selectedOffset, textSize),
      ))
    }
  }
  editor.view.dispatch(transaction.scrollIntoView())
}

function selectedBulletRoots(editor: Editor): BulletEntry[] {
  const entries = collectBullets(editor.state.doc)
  if (editor.state.selection.empty) {
    const id = currentBulletId(editor)
    const current = entries.find((entry) => entry.id === id)
    return current ? [current] : []
  }

  const { from, to } = editor.state.selection
  const selected = entries.filter((entry) => {
    const paragraphFrom = entry.pos + 1
    const paragraphTo = paragraphFrom + (entry.node.firstChild?.nodeSize ?? 0)
    return from < paragraphTo && to > paragraphFrom
  })
  const selectedIds = new Set(selected.map((entry) => entry.id))
  return selected.filter((entry) => (
    !entry.ancestorIds.some((ancestorId) => selectedIds.has(ancestorId))
  ))
}

interface JsonSelectionRoot {
  entry: BulletEntry
  location: JsonItemLocation
}

function jsonSelectionRoots(editor: Editor, doc: PmJson): JsonSelectionRoot[] | null {
  const roots = selectedBulletRoots(editor)
  if (!roots.length || roots.some((entry) => (
    !validateSystemNodeAction(editor.state.doc, 'move', entry.id).allowed
  ))) return null

  const located = roots.map((entry) => ({ entry, location: findJsonItem(doc, entry.id) }))
  if (located.some(({ location }) => !location)) return null
  return located as JsonSelectionRoot[]
}

function referenceIndentSelectedBullets(editor: Editor): boolean {
  const doc = cloneDocument(editor)
  const roots = jsonSelectionRoots(editor, doc)
  if (!roots) return false

  const groups: JsonSelectionRoot[][] = []
  for (const root of roots) {
    const previousGroup = groups[groups.length - 1]
    const previous = previousGroup?.[previousGroup.length - 1]
    if (
      previous
      && previous.location.list === root.location.list
      && previous.location.index + 1 === root.location.index
    ) groups[groups.length - 1].push(root)
    else groups.push([root])
  }
  if (groups.some(([first]) => first.location.index === 0)) return false

  for (const group of [...groups].reverse()) {
    const first = group[0]
    const target = first.location.list.content?.[first.location.index - 1]
    if (!target || target.type !== 'listItem') return false
    const moving = group.map(({ location }) => location.node)
    const movingSet = new Set(moving)
    first.location.list.content = (first.location.list.content ?? []).filter((item) => !movingSet.has(item))
    const destination = childList(target, true)
    if (!destination) return false
    destination.content = [...(destination.content ?? []), ...moving]
    target.attrs = { ...target.attrs, collapsed: false }
  }

  pruneEmptyNestedLists(doc)
  dispatchDocument(editor, doc, roots[0].entry.id)
  return true
}

function referenceOutdentSelectedBullets(editor: Editor): boolean {
  const doc = cloneDocument(editor)
  const roots = jsonSelectionRoots(editor, doc)
  if (!roots || roots.some(({ entry }) => entry.ancestorIds.length === 0)) return false

  const groups = new Map<string, JsonSelectionRoot[]>()
  for (const root of roots) {
    const parentId = root.entry.ancestorIds[root.entry.ancestorIds.length - 1]
    if (!parentId) return false
    const group = groups.get(parentId) ?? []
    group.push(root)
    groups.set(parentId, group)
  }

  for (const [parentId, group] of [...groups].reverse()) {
    const parent = findJsonItem(doc, parentId)
    if (!parent) return false
    const moving = group.map(({ location }) => location.node)
    const movingSet = new Set(moving)
    const sourceList = group[0].location.list
    if (group.some(({ location }) => location.list !== sourceList)) return false
    sourceList.content = (sourceList.content ?? []).filter((item) => !movingSet.has(item))
    const parentIndex = (parent.list.content ?? []).indexOf(parent.node)
    if (parentIndex < 0) return false
    parent.list.content?.splice(parentIndex + 1, 0, ...moving)
  }

  pruneEmptyNestedLists(doc)
  dispatchDocument(editor, doc, roots[0].entry.id)
  return true
}

function placeItem(doc: PmJson, item: PmJson, targetId: string | null, placement: MovePlacement): boolean {
  if (!targetId) {
    const list = rootList(doc)
    if (!list) return false
    insertAt(list, item, list.content?.length ?? 0)
    return true
  }
  const target = findJsonItem(doc, targetId)
  if (!target) return false
  if (placement === 'inside') {
    const list = childList(target.node, true)
    if (!list) return false
    insertAt(list, item, list.content?.length ?? 0)
    target.node.attrs = { ...target.node.attrs, collapsed: false }
  } else {
    insertAt(target.list, item, target.index + (placement === 'after' ? 1 : 0))
  }
  return true
}

function referenceMoveBulletTo(
  editor: Editor,
  sourceId: string,
  targetId: string | null,
  placement: MovePlacement = 'inside',
): boolean {
  if (sourceId === targetId) return false
  if (!validateSystemNodeAction(editor.state.doc, 'move', sourceId, targetId).allowed) return false
  const doc = cloneDocument(editor)
  const source = findJsonItem(doc, sourceId)
  if (!source || (targetId && containsItem(source.node, targetId))) return false
  const [item] = (source.list.content ?? []).splice(source.index, 1)
  if (!item || !placeItem(doc, item, targetId, placement)) return false
  pruneEmptyNestedLists(doc)
  dispatchDocument(editor, doc, sourceId)
  return true
}

export function moveBulletById(editor: Editor, nodeId: string, direction: -1 | 1): boolean {
  const source = findBullet(editor.state.doc, nodeId)
  if (!source) return false
  const siblings = collectBullets(editor.state.doc).filter(
    (entry) => entry.parentListPos === source.parentListPos,
  )
  const sourceIndex = siblings.findIndex((entry) => entry.id === nodeId)
  const target = siblings[sourceIndex + direction]
  if (!target) {
    const parentId = source.ancestorIds[source.ancestorIds.length - 1]
    if (!parentId) return false
    return moveBulletTo(editor, nodeId, parentId, direction < 0 ? 'before' : 'after')
  }
  return moveBulletTo(editor, nodeId, target.id, direction < 0 ? 'before' : 'after')
}

export function moveCurrentBullet(editor: Editor, direction: -1 | 1): boolean {
  const id = currentBulletId(editor)
  return id ? moveBulletById(editor, id, direction) : false
}

export function setBulletKind(editor: Editor, nodeId: string, bulletKind: BulletKind): boolean {
  const entry = findBullet(editor.state.doc, nodeId)
  if (!entry || !validateSystemNodeAction(editor.state.doc, 'convert', nodeId).allowed) return false
  editor.view.dispatch(editor.state.tr.setNodeMarkup(entry.pos, undefined, {
    ...entry.node.attrs,
    bulletKind,
    completed: bulletKind === 'todo' ? Boolean(entry.node.attrs.completed) : false,
  }))
  return true
}

export function setTodoCompleted(editor: Editor, nodeId: string, completed: boolean): boolean {
  const entry = findBullet(editor.state.doc, nodeId)
  if (!entry || !validateSystemNodeAction(editor.state.doc, 'convert', nodeId).allowed) return false
  editor.view.dispatch(editor.state.tr.setNodeMarkup(entry.pos, undefined, {
    ...entry.node.attrs,
    bulletKind: 'todo',
    completed,
  }))
  return true
}

export function toggleBulletCompleted(editor: Editor, nodeId: string): boolean {
  const entry = findBullet(editor.state.doc, nodeId)
  if (!entry || entry.bulletKind !== 'todo'
    || !validateSystemNodeAction(editor.state.doc, 'convert', nodeId).allowed) return false
  editor.view.dispatch(editor.state.tr.setNodeMarkup(entry.pos, undefined, {
    ...entry.node.attrs,
    completed: !entry.completed,
  }))
  return true
}

export function toggleCurrentBulletCompleted(editor: Editor): boolean {
  const nodeId = currentBulletId(editor)
  if (!nodeId) return false
  const entry = findBullet(editor.state.doc, nodeId)
  if (!entry) return false
  if (entry.bulletKind === 'bullet') return setTodoCompleted(editor, nodeId, false)
  if (!entry.completed) return setTodoCompleted(editor, nodeId, true)
  return setBulletKind(editor, nodeId, 'bullet')
}

const COMPLETION_FILTERS = new Set(['is:todo', 'is:complete', 'is:completed', 'is:open'])

export function normalizeSearchText(value: string): string {
  return value.normalize('NFKD').replace(/\p{Mark}/gu, '').toLocaleLowerCase()
}

function inboundReferenceCounts(entries: BulletEntry[]): Map<string, number> {
  const counts = new Map<string, number>()
  for (const source of entries) {
    const targets = new Set<string>()
    source.node.descendants((node) => {
      if (node.type.name === 'listItem') return false
      if (!node.isText) return
      for (const mark of node.marks) {
        const targetId = mark.type.name === 'internalLink' ? mark.attrs.targetId : null
        if (typeof targetId === 'string' && targetId) targets.add(targetId)
      }
    })
    for (const targetId of targets) counts.set(targetId, (counts.get(targetId) ?? 0) + 1)
  }
  return counts
}

function searchProminence(entry: BulletEntry, referenceCounts: Map<string, number>): number {
  const referenceWeight = 4
  return (referenceCounts.get(entry.id) ?? 0) * referenceWeight - entry.ancestorIds.length
}

export function searchBullets(entries: BulletEntry[], query: string): BulletEntry[] {
  const tokens = query.trim().toLocaleLowerCase().split(/\s+/u).filter(Boolean)
  const filters = new Set(tokens.filter((token) => COMPLETION_FILTERS.has(token)))
  const terms = tokens
    .filter((token) => !COMPLETION_FILTERS.has(token))
    .map(normalizeSearchText)
  const referenceCounts = inboundReferenceCounts(entries)
  return entries
    .map((entry, documentIndex) => ({ entry, documentIndex }))
    .filter(({ entry }) => {
      if (filters.has('is:todo') && entry.bulletKind !== 'todo') return false
      if ((filters.has('is:complete') || filters.has('is:completed'))
        && (entry.bulletKind !== 'todo' || !entry.completed)) return false
      if (filters.has('is:open') && (entry.bulletKind !== 'todo' || entry.completed)) return false
      const searchableText = normalizeSearchText(`${entry.text}\n${entry.noteText}`)
      return terms.every((term) => searchableText.includes(term))
    })
    .sort((left, right) => (
      searchProminence(right.entry, referenceCounts)
      - searchProminence(left.entry, referenceCounts)
      || left.documentIndex - right.documentIndex
    ))
    .map(({ entry }) => entry)
}

export function searchText(query: string): string {
  return query.trim().split(/\s+/u)
    .filter((token) => !COMPLETION_FILTERS.has(token.toLocaleLowerCase()))
    .join(' ')
}

export function reorderBullet(
  editor: Editor,
  sourceId: string,
  targetId: string,
  placement: MovePlacement | boolean,
): boolean {
  const normalized = typeof placement === 'boolean' ? (placement ? 'after' : 'before') : placement
  return moveBulletTo(editor, sourceId, targetId, normalized)
}

function refreshIds(node: PmJson): void {
  if (node.type === 'listItem') node.attrs = { ...node.attrs, nodeId: newNodeId() }
  for (const child of node.content ?? []) refreshIds(child)
}

function referenceDuplicateBullet(editor: Editor, nodeId: string): boolean {
  if (!validateSystemNodeAction(editor.state.doc, 'duplicate', nodeId).allowed) return false
  const doc = cloneDocument(editor)
  const source = findJsonItem(doc, nodeId)
  if (!source) return false
  const copy = structuredClone(source.node) as PmJson
  refreshIds(copy)
  insertAt(source.list, copy, source.index + 1)
  dispatchDocument(editor, doc, String(copy.attrs?.nodeId ?? ''))
  return true
}

function blankItem(): PmJson {
  return {
    type: 'listItem',
    attrs: { nodeId: newNodeId(), nodeType: 'user', collapsed: false },
    content: [{ type: 'paragraph' }],
  }
}

function referenceTrashBullet(editor: Editor, nodeId: string): TrashEntry | null {
  if (!validateSystemNodeAction(editor.state.doc, 'trash', nodeId).allowed) return null
  const entry = findBullet(editor.state.doc, nodeId)
  const doc = cloneDocument(editor)
  const source = findJsonItem(doc, nodeId)
  if (!entry || !source) return null
  const [node] = (source.list.content ?? []).splice(source.index, 1)
  const root = rootList(doc)
  if (!node || !root) return null
  if (!(root.content?.length)) root.content = [blankItem()]
  pruneEmptyNestedLists(doc)
  const trash: TrashEntry = {
    id: newNodeId(),
    deletedAt: new Date().toISOString(),
    originalParentId: entry.ancestorIds[entry.ancestorIds.length - 1] ?? null,
    originalIndex: entry.siblingIndex,
    node: node as unknown as JsonValue,
  }
  dispatchDocument(editor, doc, undefined, false, {
    allowedSystemNodeTrashId: nodeId,
    domainMutation: { type: 'trash.entry_added', entry: trash },
  })
  return trash
}

function referenceRestoreBullet(editor: Editor, trash: TrashEntry): boolean {
  const doc = cloneDocument(editor)
  const node = structuredClone(asPmJson(trash.node))
  const nodeId = String(node.attrs?.nodeId ?? '')
  if (!nodeId || findJsonItem(doc, nodeId)) return false
  let dailyNotesParentId: string | null = null
  if (node.attrs?.systemRole === 'daily-note') {
    const dailyDate = node.attrs.dailyDate
    if (!isCanonicalDailyDate(dailyDate)) return false
    if (collectBullets(editor.state.doc).some((entry) => (
      entry.systemRole === 'daily-note' && entry.dailyDate === dailyDate
    ))) return false
    dailyNotesParentId = findSystemNode(editor.state.doc, 'daily-notes')?.id ?? null
    if (!dailyNotesParentId) return false
  }
  let list = rootList(doc)
  const parentId = dailyNotesParentId ?? trash.originalParentId
  if (parentId) {
    const parent = findJsonItem(doc, parentId)
    if (dailyNotesParentId && !parent) return false
    if (parent) list = childList(parent.node, true)
  }
  if (!list) return false
  if (list === rootList(doc) && list.content?.length === 1 && isBlankItem(list.content[0])) {
    list.content = []
  }
  insertAt(list, node, trash.originalIndex)
  dispatchDocument(editor, doc, nodeId, false, {
    domainMutation: { type: 'trash.entry_restored', entryId: trash.id },
  })
  return true
}

/**
 * The original whole-document implementations of the structural operations.
 * They rebuild the outline as JSON and replace the entire document range, so
 * their steps carry the whole outline. They remain as the oracle for the
 * structural transform tests and as the fallback for a targeted transform that
 * cannot be built. Do not call them from application code.
 */
export const wholeDocumentReferenceEdits = {
  indentSelectedBullets: referenceIndentSelectedBullets,
  outdentSelectedBullets: referenceOutdentSelectedBullets,
  moveBulletTo: referenceMoveBulletTo,
  duplicateBullet: referenceDuplicateBullet,
  trashBullet: referenceTrashBullet,
  restoreBullet: referenceRestoreBullet,
} as const

export type StructuralOperation = 'indent' | 'outdent' | 'move' | 'duplicate' | 'trash' | 'restore'

let structuralFallbackListener: ((operation: StructuralOperation, error: unknown) => void) | null = null

/** Test hook: observe a targeted transform falling back to whole-document replacement. */
export function onStructuralEditFallback(
  listener: ((operation: StructuralOperation, error: unknown) => void) | null,
): void {
  structuralFallbackListener = listener
}

// ---------------------------------------------------------------------------
// Targeted structural transforms
//
// Each operation builds one transaction whose steps cover only the nodes it
// moves, so a stored event stays proportional to the edit and rebases over a
// concurrent change elsewhere in the outline. The resulting document is the
// one the whole-document reference produces; structuralTransforms.test.ts
// holds the two together.
// ---------------------------------------------------------------------------

interface StructuralPlan<Result> {
  transaction: Transaction
  result: Result
  selectedId?: string
  history?: boolean
  options?: StructuralDispatchOptions
}

/**
 * Build a targeted transaction and dispatch it. A builder returns null to
 * reject the edit. A builder that throws could not express the edit as
 * targeted steps; nothing was dispatched, so the whole-document reference
 * performs it instead.
 */
function runStructuralEdit<Result>(
  editor: Editor,
  operation: StructuralOperation,
  rejected: Result,
  build: () => StructuralPlan<Result> | null,
  reference: () => Result,
): Result {
  let plan: StructuralPlan<Result> | null
  try {
    plan = build()
  } catch (error) {
    structuralFallbackListener?.(operation, error)
    return reference()
  }
  if (!plan) return rejected
  dispatchStructural(editor, plan.transaction, plan.selectedId, plan.history ?? true, plan.options)
  return plan.result
}

function insertionStep(pos: number, content: ProseMirrorNode | readonly ProseMirrorNode[]): ReplaceStep {
  return new ReplaceStep(pos, pos, new Slice(Fragment.from(content), 0, 0))
}

function removalStep(from: number, to: number): ReplaceStep {
  return new ReplaceStep(from, to, Slice.empty)
}

interface LocatedList {
  pos: number
  node: ProseMirrorNode
}

/** The first top-level bullet list, where root bullets live. */
function rootListOf(doc: ProseMirrorNode): LocatedList | null {
  let found: LocatedList | null = null
  doc.forEach((node, offset) => {
    if (!found && node.type.name === 'bulletList') found = { pos: offset, node }
  })
  return found
}

/** A bullet's child list, positioned relative to the start of the bullet's content. */
function nestedListOf(item: ProseMirrorNode): { offset: number; node: ProseMirrorNode } | null {
  let found: { offset: number; node: ProseMirrorNode } | null = null
  item.forEach((node, offset) => {
    if (!found && node.type.name === 'bulletList') found = { offset, node }
  })
  return found
}

function listOfEntry(doc: ProseMirrorNode, entry: BulletEntry): ProseMirrorNode {
  const list = doc.nodeAt(entry.parentListPos)
  if (!list || list.type.name !== 'bulletList') throw new Error('Bullet is not inside a bullet list')
  return list
}

function isBlankNode(node: ProseMirrorNode): boolean {
  return node.type.name === 'listItem'
    && node.childCount === 1
    && node.firstChild?.type.name === 'paragraph'
    && node.firstChild.childCount === 0
}

/** Position of child `index` in a list, clamped the way `Array.prototype.splice` clamps. */
function positionOfIndex(listPos: number, list: ProseMirrorNode, index: number): number {
  const clamped = Math.max(0, Math.min(index, list.childCount))
  const count = Number.isNaN(clamped) ? 0 : Math.trunc(clamped)
  let pos = listPos + 1
  for (let child = 0; child < count; child += 1) pos += list.child(child).nodeSize
  return pos
}

/** Append `content` as the last children of the bullet at `itemPos`, creating its child list if needed. */
function appendChildren(
  transaction: Transaction,
  itemPos: number,
  item: ProseMirrorNode,
  content: ProseMirrorNode | readonly ProseMirrorNode[],
): void {
  const nested = nestedListOf(item)
  if (nested) {
    transaction.step(insertionStep(itemPos + 1 + nested.offset + nested.node.nodeSize - 1, content))
  } else {
    const list = item.type.schema.nodes.bulletList.create(null, Fragment.from(content))
    transaction.step(insertionStep(itemPos + item.nodeSize - 1, list))
  }
}

function expand(transaction: Transaction, itemPos: number, item: ProseMirrorNode): void {
  if (item.attrs.collapsed === false) return
  transaction.setNodeMarkup(itemPos, undefined, { ...item.attrs, collapsed: false })
}

function movableSelectionRoots(editor: Editor): BulletEntry[] | null {
  const roots = selectedBulletRoots(editor)
  if (!roots.length || roots.some((entry) => (
    !validateSystemNodeAction(editor.state.doc, 'move', entry.id).allowed
  ))) return null
  return roots
}

function buildIndent(editor: Editor): StructuralPlan<boolean> | null {
  const { doc, schema } = editor.state
  const { listItem, bulletList } = schema.nodes
  const roots = movableSelectionRoots(editor)
  if (!roots) return null

  // Runs of adjacent siblings sink together below the sibling before the run.
  const groups: BulletEntry[][] = []
  for (const root of roots) {
    const group = groups[groups.length - 1]
    const previous = group?.[group.length - 1]
    if (
      previous
      && previous.parentListPos === root.parentListPos
      && previous.siblingIndex + 1 === root.siblingIndex
    ) group.push(root)
    else groups.push([root])
  }
  if (groups.some(([first]) => first.siblingIndex === 0)) return null
  const targets = groups.map(([first]) => listOfEntry(doc, first).child(first.siblingIndex - 1))
  if (targets.some((target) => target.type !== listItem)) return null

  const transaction = editor.state.tr
  // Last run first: a run only touches positions from the end of its target
  // onward, so the positions of earlier runs stay valid.
  for (let index = groups.length - 1; index >= 0; index -= 1) {
    const group = groups[index]
    const target = targets[index]
    const last = group[group.length - 1]
    const start = group[0].pos
    const end = last.pos + last.node.nodeSize
    const nested = nestedListOf(target)
    if (nested && target.lastChild !== nested.node) throw new Error('Child list is not the last child')
    // The run itself is the gap of the step and is never serialized: only the
    // closing tokens of the target (and of its child list) move behind it.
    const wrapper = Fragment.from(listItem.create(null, bulletList.create()))
    transaction.step(nested
      ? new ReplaceAroundStep(start - 2, end, start, end, new Slice(wrapper, 2, 0), 0, true)
      : new ReplaceAroundStep(start - 1, end, start, end, new Slice(wrapper, 1, 0), 1, true))
    expand(transaction, start - target.nodeSize, target)
  }
  return { transaction, result: true, selectedId: roots[0].id }
}

function buildOutdent(editor: Editor): StructuralPlan<boolean> | null {
  const { listItem, bulletList } = editor.state.schema.nodes
  const roots = movableSelectionRoots(editor)
  if (!roots || roots.some((entry) => entry.ancestorIds.length === 0)) return null

  const groups = new Map<string, string[]>()
  for (const root of roots) {
    const parentId = root.ancestorIds[root.ancestorIds.length - 1]
    if (!parentId) return null
    const group = groups.get(parentId) ?? []
    group.push(root.id)
    groups.set(parentId, group)
  }

  const transaction = editor.state.tr
  for (const [parentId, memberIds] of [...groups].reverse()) {
    // Earlier groups moved nodes, so every group is located in the current document.
    const doc = transaction.doc
    const parent = findBullet(doc, parentId)
    if (!parent) return null
    const members = memberIds.map((id) => {
      const member = findBullet(doc, id)
      if (!member) throw new Error('Selected bullet disappeared during outdent')
      return member
    })
    const listPos = members[0].parentListPos
    if (members.some((member) => member.parentListPos !== listPos)) return null
    const list = listOfEntry(doc, members[0])
    const parentEnd = parent.pos + parent.node.nodeSize
    if (listPos + list.nodeSize !== parentEnd - 1) throw new Error('Selected bullets are not children of their parent')

    const selected = new Set(members.map((member) => member.siblingIndex))
    let suffixStart = list.childCount
    while (suffixStart > 0 && selected.has(suffixStart - 1)) suffixStart -= 1
    const listEnd = parentEnd - 2
    let insertAt = parentEnd

    // Selected bullets at the end of the list lift out as the gap of one step.
    if (suffixStart < list.childCount) {
      const first = members.find((member) => member.siblingIndex === suffixStart)
      if (!first) throw new Error('Selected suffix is not located')
      const start = first.pos
      if (suffixStart === 0) {
        // The whole list leaves: its opening token is dropped and the parent closes before it.
        transaction.step(new ReplaceAroundStep(
          start - 1, parentEnd, start, listEnd,
          new Slice(Fragment.from(listItem.create()), 1, 0), 1, true,
        ))
        insertAt = start
      } else {
        // The list and the parent close before the lifted bullets instead of after them.
        transaction.step(new ReplaceAroundStep(
          start, parentEnd, start, listEnd,
          new Slice(Fragment.from(listItem.create(null, bulletList.create())), 2, 0), 2, true,
        ))
        insertAt = start + 2
      }
    }

    // Selected bullets with an unselected sibling after them must jump over
    // it: remove them, then insert them right after the parent.
    const rest = members.filter((member) => member.siblingIndex < suffixStart)
    if (rest.length) {
      let removed = 0
      let last = rest.length - 1
      while (last >= 0) {
        let first = last
        while (first > 0 && rest[first - 1].siblingIndex + 1 === rest[first].siblingIndex) first -= 1
        const from = rest[first].pos
        const to = rest[last].pos + rest[last].node.nodeSize
        transaction.step(removalStep(from, to))
        removed += to - from
        last = first - 1
      }
      transaction.step(insertionStep(insertAt - removed, rest.map((member) => member.node)))
    }
  }
  return { transaction, result: true, selectedId: roots[0].id }
}

function buildMove(
  editor: Editor,
  sourceId: string,
  targetId: string | null,
  placement: MovePlacement,
): StructuralPlan<boolean> | null {
  if (sourceId === targetId) return null
  const { doc } = editor.state
  if (!validateSystemNodeAction(doc, 'move', sourceId, targetId).allowed) return null
  const source = findBullet(doc, sourceId)
  if (!source) return null
  const target = targetId ? findBullet(doc, targetId) : null
  if (targetId && (!target || target.ancestorIds.includes(sourceId))) return null
  const root = rootListOf(doc)
  if (!targetId && !root) return null

  const transaction = editor.state.tr
  const plan: StructuralPlan<boolean> = { transaction, result: true, selectedId: sourceId }
  const list = listOfEntry(doc, source)
  const onlyChild = list.childCount === 1
  // The only root bullet moved to the end of the root list stays where it is.
  if (!targetId && onlyChild && root?.pos === source.parentListPos) return plan

  // A list never stays empty: an only child takes its list with it.
  const from = onlyChild ? source.parentListPos : source.pos
  const to = onlyChild ? source.parentListPos + list.nodeSize : source.pos + source.node.nodeSize
  transaction.step(removalStep(from, to))

  if (!target) {
    // The root list starts before anything removed, so its position is unchanged.
    const rootNow = root ? transaction.doc.nodeAt(root.pos) : null
    if (!root || rootNow?.type.name !== 'bulletList') throw new Error('Root list moved during the edit')
    transaction.step(insertionStep(root.pos + rootNow.nodeSize - 1, source.node))
    return plan
  }

  // The target is outside the removed range: before it, or shifted by its size.
  const targetPos = target.pos <= from ? target.pos : target.pos - (to - from)
  const targetNow = transaction.doc.nodeAt(targetPos)
  if (targetNow?.type.name !== 'listItem' || targetNow.attrs.nodeId !== targetId) {
    throw new Error('Move target is not at its mapped position')
  }
  if (placement === 'inside') {
    appendChildren(transaction, targetPos, targetNow, source.node)
    expand(transaction, targetPos, targetNow)
  } else {
    transaction.step(insertionStep(
      placement === 'after' ? targetPos + targetNow.nodeSize : targetPos,
      source.node,
    ))
  }
  return plan
}

/** Copy a branch, giving every bullet in it a new id in document order. */
function copyWithFreshIds(node: ProseMirrorNode): ProseMirrorNode {
  if (node.isLeaf) return node
  const attrs = node.type.name === 'listItem' ? { ...node.attrs, nodeId: newNodeId() } : node.attrs
  const children: ProseMirrorNode[] = []
  node.forEach((child) => { children.push(copyWithFreshIds(child)) })
  return node.type.create(attrs, Fragment.fromArray(children), node.marks)
}

function buildDuplicate(editor: Editor, nodeId: string): StructuralPlan<boolean> | null {
  const { doc } = editor.state
  if (!validateSystemNodeAction(doc, 'duplicate', nodeId).allowed) return null
  const source = findBullet(doc, nodeId)
  if (!source) return null
  // The copy carries its new ids into the same transaction, so the identity
  // plugin finds every id present and unique at the commit boundary.
  const copy = copyWithFreshIds(source.node)
  const transaction = editor.state.tr
  transaction.step(insertionStep(source.pos + source.node.nodeSize, copy))
  return { transaction, result: true, selectedId: String(copy.attrs.nodeId ?? '') }
}

function buildTrash(editor: Editor, nodeId: string): StructuralPlan<TrashEntry | null> | null {
  const { doc, schema } = editor.state
  if (!validateSystemNodeAction(doc, 'trash', nodeId).allowed) return null
  const entry = findBullet(doc, nodeId)
  const root = rootListOf(doc)
  if (!entry || !root) return null

  const transaction = editor.state.tr
  const list = listOfEntry(doc, entry)
  const itemEnd = entry.pos + entry.node.nodeSize
  if (list.childCount > 1) {
    transaction.step(removalStep(entry.pos, itemEnd))
  } else if (root.pos === entry.parentListPos) {
    // The outline always keeps one editable bullet.
    const blank = schema.nodeFromJSON(blankItem())
    transaction.step(new ReplaceStep(entry.pos, itemEnd, new Slice(Fragment.from(blank), 0, 0)))
  } else {
    transaction.step(removalStep(entry.parentListPos, entry.parentListPos + list.nodeSize))
  }

  const trash: TrashEntry = {
    id: newNodeId(),
    deletedAt: new Date().toISOString(),
    originalParentId: entry.ancestorIds[entry.ancestorIds.length - 1] ?? null,
    originalIndex: entry.siblingIndex,
    node: entry.node.toJSON() as JsonValue,
  }
  return {
    transaction,
    result: trash,
    history: false,
    options: {
      allowedSystemNodeTrashId: nodeId,
      domainMutation: { type: 'trash.entry_added', entry: trash },
    },
  }
}

function buildRestore(editor: Editor, trash: TrashEntry): StructuralPlan<boolean> | null {
  const { doc, schema } = editor.state
  const json = asPmJson(trash.node)
  const nodeId = String(json.attrs?.nodeId ?? '')
  if (!nodeId || findBullet(doc, nodeId)) return null
  let dailyNotesParentId: string | null = null
  if (json.attrs?.systemRole === 'daily-note') {
    const dailyDate = json.attrs.dailyDate
    if (!isCanonicalDailyDate(dailyDate)) return null
    if (collectBullets(doc).some((entry) => (
      entry.systemRole === 'daily-note' && entry.dailyDate === dailyDate
    ))) return null
    dailyNotesParentId = findSystemNode(doc, 'daily-notes')?.id ?? null
    if (!dailyNotesParentId) return null
  }
  const parentId = dailyNotesParentId ?? trash.originalParentId
  const parent = parentId ? findBullet(doc, parentId) : null
  if (dailyNotesParentId && !parent) return null
  const root = rootListOf(doc)
  if (!parent && !root) return null

  const node = schema.nodeFromJSON(json)
  const transaction = editor.state.tr
  if (parent) {
    const nested = nestedListOf(parent.node)
    if (nested) {
      const listPos = parent.pos + 1 + nested.offset
      transaction.step(insertionStep(positionOfIndex(listPos, nested.node, trash.originalIndex), node))
    } else {
      appendChildren(transaction, parent.pos, parent.node, node)
    }
  } else if (root) {
    const only = root.node.childCount === 1 ? root.node.firstChild : null
    if (only && isBlankNode(only)) {
      // The placeholder of an emptied outline gives way to the restored bullet.
      transaction.step(new ReplaceStep(
        root.pos + 1, root.pos + 1 + only.nodeSize, new Slice(Fragment.from(node), 0, 0),
      ))
    } else {
      transaction.step(insertionStep(positionOfIndex(root.pos, root.node, trash.originalIndex), node))
    }
  }
  return {
    transaction,
    result: true,
    selectedId: nodeId,
    history: false,
    options: { domainMutation: { type: 'trash.entry_restored', entryId: trash.id } },
  }
}

/** Indent all selection roots below the preceding sibling in one transaction. */
export function indentSelectedBullets(editor: Editor): boolean {
  return runStructuralEdit(editor, 'indent', false,
    () => buildIndent(editor),
    () => referenceIndentSelectedBullets(editor))
}

/** Logically outdent selection roots without adopting their following siblings. */
export function outdentSelectedBullets(editor: Editor): boolean {
  return runStructuralEdit(editor, 'outdent', false,
    () => buildOutdent(editor),
    () => referenceOutdentSelectedBullets(editor))
}

/** Move a complete branch anywhere in one history transaction. */
export function moveBulletTo(
  editor: Editor,
  sourceId: string,
  targetId: string | null,
  placement: MovePlacement = 'inside',
): boolean {
  return runStructuralEdit(editor, 'move', false,
    () => buildMove(editor, sourceId, targetId, placement),
    () => referenceMoveBulletTo(editor, sourceId, targetId, placement))
}

export function duplicateBullet(editor: Editor, nodeId: string): boolean {
  return runStructuralEdit(editor, 'duplicate', false,
    () => buildDuplicate(editor, nodeId),
    () => referenceDuplicateBullet(editor, nodeId))
}

/** Remove a branch without adding the operation to history; Trash is its recovery path. */
export function trashBullet(editor: Editor, nodeId: string): TrashEntry | null {
  return runStructuralEdit<TrashEntry | null>(editor, 'trash', null,
    () => buildTrash(editor, nodeId),
    () => referenceTrashBullet(editor, nodeId))
}

export function restoreBullet(editor: Editor, trash: TrashEntry): boolean {
  return runStructuralEdit(editor, 'restore', false,
    () => buildRestore(editor, trash),
    () => referenceRestoreBullet(editor, trash))
}

export function updateBulletText(
  editor: Editor,
  nodeId: string,
  text: string,
  options: { allowProtectedTitle?: boolean } = {},
): boolean {
  const entry = findBullet(editor.state.doc, nodeId)
  const paragraph = entry?.node.firstChild
  if (!entry || !paragraph) return false
  const from = entry.pos + 2
  const transaction = editor.state.tr
  if (options.allowProtectedTitle) {
    transaction.setMeta(SYSTEM_TITLE_UPDATE_META, nodeId)
    transaction.setMeta(SYSTEM_MAINTENANCE_META, true)
    excludeFromHistory(transaction)
  }
  if (text) transaction.replaceWith(from, from + paragraph.content.size, editor.schema.text(text))
  else transaction.delete(from, from + paragraph.content.size)
  editor.view.dispatch(transaction)
  return true
}

/** Focus an existing first direct child, or create one when a container is empty. */
export function focusFirstChildOrCreate(editor: Editor, parentId: string, nextId: () => string): string | null {
  const parent = findBullet(editor.state.doc, parentId)
  if (!parent) return null
  const childPath = [...parent.ancestorIds, parent.id]
  const existing = collectBullets(editor.state.doc).find((entry) => (
    entry.ancestorIds.length === childPath.length
    && entry.ancestorIds.every((id, index) => id === childPath[index])
  ))
  if (existing && !parent.node.attrs.collapsed) {
    selectBullet(editor, existing.id)
    return existing.id
  }

  const childId = existing?.id ?? nextId()
  const transaction = editor.state.tr
  transaction.setMeta(SYSTEM_MAINTENANCE_META, true)
  excludeFromHistory(transaction)
  if (parent.node.attrs.collapsed) {
    transaction.setNodeMarkup(parent.pos, undefined, { ...parent.node.attrs, collapsed: false })
  }
  if (!existing) {
    const paragraph = editor.schema.nodes.paragraph.create()
    const child = editor.schema.nodes.listItem.create({
      nodeId: childId,
      nodeType: 'user',
      collapsed: false,
      bulletKind: 'bullet',
      completed: false,
      systemRole: null,
      dailyDate: null,
    }, paragraph)
    let nestedListOffset = -1
    let childOffset = 0
    parent.node.forEach((node) => {
      if (nestedListOffset < 0 && node.type === editor.schema.nodes.bulletList) nestedListOffset = childOffset
      childOffset += node.nodeSize
    })
    if (nestedListOffset < 0) {
      transaction.insert(
        parent.pos + parent.node.nodeSize - 1,
        editor.schema.nodes.bulletList.create(null, child),
      )
    } else {
      transaction.insert(parent.pos + 2 + nestedListOffset, child)
    }
  }
  editor.view.dispatch(transaction.scrollIntoView())
  selectBullet(editor, childId)
  return childId
}

/** A run of bullet text, optionally linked. */
export interface BulletTextSegment {
  text: string
  href?: string
}

/**
 * Append a new user bullet as the last child of `parentId` and put the cursor
 * at its end. `content` is plain text, or segments some of which are links.
 * Returns the new bullet's id.
 */
export function appendChildBullet(
  editor: Editor,
  parentId: string,
  content: string | BulletTextSegment[],
): string | null {
  const parent = findBullet(editor.state.doc, parentId)
  if (!parent) return null
  const { schema } = editor
  const childId = newNodeId()
  const segments: BulletTextSegment[] = typeof content === 'string' ? [{ text: content }] : content
  const inline = segments.filter((segment) => segment.text).map((segment) => {
    const mark = segment.href ? schema.marks.link?.create({ href: segment.href }) : null
    return schema.text(segment.text, mark ? [mark] : undefined)
  })
  const child = schema.nodes.listItem.create({
    nodeId: childId,
    nodeType: 'user',
    collapsed: false,
    bulletKind: 'bullet',
    completed: false,
    systemRole: null,
    dailyDate: null,
  }, schema.nodes.paragraph.create(null, inline))
  const transaction = editor.state.tr
  if (parent.node.attrs.collapsed) {
    transaction.setNodeMarkup(parent.pos, undefined, { ...parent.node.attrs, collapsed: false })
  }
  let nestedListOffset = -1
  let nestedListSize = 0
  let childOffset = 0
  parent.node.forEach((node) => {
    if (nestedListOffset < 0 && node.type === schema.nodes.bulletList) {
      nestedListOffset = childOffset
      nestedListSize = node.nodeSize
    }
    childOffset += node.nodeSize
  })
  if (nestedListOffset < 0) {
    transaction.insert(parent.pos + parent.node.nodeSize - 1, schema.nodes.bulletList.create(null, child))
  } else {
    // Just inside the end of the existing child list.
    transaction.insert(parent.pos + 1 + nestedListOffset + nestedListSize - 1, child)
  }
  editor.view.dispatch(transaction.scrollIntoView())
  const inserted = findBullet(editor.state.doc, childId)
  if (inserted) {
    editor.commands.setTextSelection(inserted.pos + 2 + inserted.node.firstChild!.content.size)
    editor.commands.focus()
  }
  return childId
}

export function selectBullet(editor: Editor, nodeId: string): boolean {
  const entry = findBullet(editor.state.doc, nodeId)
  if (!entry) return false
  editor.commands.setTextSelection(entry.pos + 2)
  editor.commands.focus()
  return true
}

export function breadcrumbFor(doc: ProseMirrorNode, nodeId: string | null): BulletEntry[] {
  if (!nodeId) return []
  const entries = collectBullets(doc)
  const byId = new Map(entries.map((entry) => [entry.id, entry]))
  const target = byId.get(nodeId)
  if (!target) return []
  return [...target.ancestorIds, target.id]
    .map((id) => byId.get(id))
    .filter((entry): entry is BulletEntry => Boolean(entry))
}
