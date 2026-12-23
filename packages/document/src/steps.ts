import { Fragment, Slice, type Node as ProseMirrorNode, type Schema } from '@tiptap/pm/model'
import { ReplaceAroundStep, ReplaceStep, Step, Transform } from '@tiptap/pm/transform'

export type SerializedStep = Record<string, unknown>

export interface SerializedStepBatch {
  steps: SerializedStep[]
  /** Stored in the order in which undo applies them. */
  inverseSteps: SerializedStep[]
}

export function captureStepBatch(
  before: ProseMirrorNode,
  steps: readonly Step[],
): SerializedStepBatch {
  let doc = before
  const inverseSteps: SerializedStep[] = []
  const serialized: SerializedStep[] = []
  for (const step of steps) {
    const inverse = step.invert(doc)
    const result = step.apply(doc)
    if (result.failed || !result.doc) {
      throw new Error(`Cannot capture invalid ProseMirror step: ${result.failed ?? 'no document'}`)
    }
    serialized.push(step.toJSON() as SerializedStep)
    inverseSteps.unshift(inverse.toJSON() as SerializedStep)
    doc = result.doc
  }
  return { steps: serialized, inverseSteps }
}

export function deserializeStep(schema: Schema, value: SerializedStep): Step {
  return Step.fromJSON(schema, value)
}

export function applySerializedSteps(
  document: ProseMirrorNode,
  steps: readonly SerializedStep[],
): ProseMirrorNode {
  const transform = new Transform(document)
  for (const serialized of steps) transform.step(deserializeStep(document.type.schema, serialized))
  return transform.doc
}

export interface RebasedStepBatch extends SerializedStepBatch {
  doc: ProseMirrorNode
}

/** Build the smallest single replace step that changes one valid document into another. */
export function documentChangeSteps(
  before: ProseMirrorNode,
  after: ProseMirrorNode,
): SerializedStep[] {
  const start = before.content.findDiffStart(after.content)
  if (start === null) return []
  const end = before.content.findDiffEnd(after.content)
  if (!end) return []
  const step = new ReplaceStep(start, end.a, after.slice(start, end.b))
  const serialized = step.toJSON() as SerializedStep
  try {
    if (applySerializedSteps(before, [serialized]).eq(after)) return [serialized]
  } catch {
    // Some structural slices only retain their open depths in memory. A
    // serialized migration must instead use a closed document replacement.
  }
  const replacement = new ReplaceStep(0, before.content.size, new Slice(after.content, 0, 0))
  const replacementJson = replacement.toJSON() as SerializedStep
  const result = applySerializedSteps(before, [replacementJson])
  if (!result.eq(after)) throw new Error('Cannot derive a safe document change step: result differs')
  return [replacementJson]
}

/**
 * Build steps that change one valid document into another and touch only what differs, so
 * that positions between two changed bullets survive being mapped through them.
 */
export function documentRegionSteps(
  before: ProseMirrorNode,
  after: ProseMirrorNode,
): SerializedStep[] {
  try {
    const transform = new Transform(before)
    // Steps are collected last region first, so each one's positions still hold when it applies.
    for (const step of contentRegionSteps(before, after, 0)) transform.step(step)
    if (transform.doc.eq(after)) return transform.steps.map((step) => step.toJSON() as SerializedStep)
  } catch {
    // An intermediate document was invalid; one step covering every change is always possible.
  }
  return documentChangeSteps(before, after)
}

function contentRegionSteps(before: ProseMirrorNode, after: ProseMirrorNode, start: number): Step[] {
  if (before.content.eq(after.content)) return []
  if (before.inlineContent) {
    const from = before.content.findDiffStart(after.content)
    const end = before.content.findDiffEnd(after.content)
    if (from === null || !end) return []
    // Repeated characters make the common prefix and suffix overlap.
    const overlap = Math.max(0, from - Math.min(end.a, end.b))
    return [new ReplaceStep(start + from, start + end.a + overlap, after.slice(from, end.b + overlap))]
  }

  const beforeKeys = childKeys(before)
  const afterKeys = childKeys(after)
  const steps: Step[] = []
  let beforeIndex = 0
  let afterIndex = 0
  let position = start
  const replaceUntil = (beforeEnd: number, afterEnd: number): void => {
    let to = position
    for (; beforeIndex < beforeEnd; beforeIndex += 1) to += before.child(beforeIndex).nodeSize
    const inserted: ProseMirrorNode[] = []
    for (; afterIndex < afterEnd; afterIndex += 1) inserted.push(after.child(afterIndex))
    if (to > position || inserted.length) {
      steps.unshift(new ReplaceStep(position, to, new Slice(Fragment.from(inserted), 0, 0)))
    }
    position = to
  }
  for (let candidate = 0; candidate < afterKeys.length; candidate += 1) {
    const match = beforeKeys.indexOf(afterKeys[candidate], beforeIndex)
    if (match < 0 || before.child(match).type !== after.child(candidate).type) continue
    replaceUntil(match, candidate)
    const previous = before.child(match)
    const next = after.child(candidate)
    if (!previous.eq(next)) steps.unshift(...nodeRegionSteps(previous, next, position))
    position += previous.nodeSize
    beforeIndex = match + 1
    afterIndex = candidate + 1
  }
  replaceUntil(before.childCount, after.childCount)
  return steps
}

function nodeRegionSteps(before: ProseMirrorNode, after: ProseMirrorNode, position: number): Step[] {
  const end = position + before.nodeSize
  if (before.isLeaf) return [new ReplaceStep(position, end, new Slice(Fragment.from(after), 0, 0))]
  const content = contentRegionSteps(before, after, position + 1)
  if (before.sameMarkup(after)) return content
  // Changing the wrapper keeps the node's size, so the content positions still hold after it.
  const wrapper = after.type.create(after.attrs, null, after.marks)
  return [
    new ReplaceAroundStep(position, end, position + 1, end - 1, new Slice(Fragment.from(wrapper), 0, 0), 1, true),
    ...content,
  ]
}

/** Bullets are matched by identity, other blocks by type and order. */
function childKeys(node: ProseMirrorNode): string[] {
  const seen = new Map<string, number>()
  const keys: string[] = []
  node.forEach((child) => {
    const id = child.attrs.nodeId
    const name = typeof id === 'string' && id ? `${child.type.name}:${id}` : child.type.name
    const occurrence = seen.get(name) ?? 0
    seen.set(name, occurrence + 1)
    keys.push(`${name}#${occurrence}`)
  })
  return keys
}

/** Rebase unaccepted local steps over accepted remote steps using ProseMirror mappings. */
export function rebaseSerializedSteps(
  base: ProseMirrorNode,
  local: SerializedStepBatch,
  remote: readonly SerializedStep[],
): RebasedStepBatch {
  return rebaseStepBatches(base, [local], remote)[0]
}

/**
 * Rebase consecutive local batches over remote steps. They share one mapping, so text typed
 * across several batches keeps its order.
 */
export function rebaseStepBatches(
  base: ProseMirrorNode,
  local: readonly SerializedStepBatch[],
  remote: readonly SerializedStep[],
): RebasedStepBatch[] {
  const schema = base.type.schema
  let localDocument = base
  for (const batch of local) localDocument = applySerializedSteps(localDocument, batch.steps)
  const transform = new Transform(localDocument)

  for (const batch of [...local].reverse()) {
    for (const inverse of batch.inverseSteps) transform.step(deserializeStep(schema, inverse))
  }
  let mapFrom = transform.steps.length
  for (const step of remote) transform.step(deserializeStep(schema, step))

  return local.map((batch) => {
    const steps: SerializedStep[] = []
    const inverseSteps: SerializedStep[] = []
    for (const serialized of batch.steps) {
      const mapped = deserializeStep(schema, serialized).map(transform.mapping.slice(mapFrom))
      mapFrom -= 1
      if (!mapped) continue
      const before = transform.doc
      const result = transform.maybeStep(mapped)
      if (result.failed) continue
      // setMirror is present in prosemirror-transform at runtime and used by its
      // collab package, but is accidentally omitted from the distributed Mapping declaration.
      ;(transform.mapping as typeof transform.mapping & { setMirror: (left: number, right: number) => void })
        .setMirror(mapFrom, transform.steps.length - 1)
      steps.push(mapped.toJSON() as SerializedStep)
      inverseSteps.unshift(mapped.invert(before).toJSON() as SerializedStep)
    }
    return { doc: transform.doc, steps, inverseSteps }
  })
}

export interface NormalizedBulletIds {
  doc: ProseMirrorNode
  steps: SerializedStep[]
}

export function normalizeStableBulletIds(
  document: ProseMirrorNode,
  nextId: () => string,
): NormalizedBulletIds {
  const transform = new Transform(document)
  const seen = new Set<string>()
  document.descendants((node, pos) => {
    if (node.type.name !== 'listItem') return
    const id = typeof node.attrs.nodeId === 'string' ? node.attrs.nodeId : ''
    if (id && !seen.has(id)) {
      seen.add(id)
      return
    }
    const replacement = nextId()
    if (!replacement || seen.has(replacement)) throw new Error('Stable bullet id source returned a duplicate or empty id')
    transform.setNodeMarkup(pos, undefined, { ...node.attrs, nodeId: replacement })
    seen.add(replacement)
  })
  return {
    doc: transform.doc,
    steps: transform.steps.map((step) => step.toJSON() as SerializedStep),
  }
}
