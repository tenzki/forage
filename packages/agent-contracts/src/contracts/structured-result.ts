import { z } from 'zod'
import { MAX_NODE_TEXT_CHARS, runtimeIdSchema } from './shared'

const MAX_NODE_DEPTH = 8
const MAX_NODE_COUNT = 500
const MAX_RESULT_TEXT_CHARS = 100_000
const MAX_RESULT_SEGMENTS = 2_000

const sourceReferenceSchema = z.object({
  url: z.url().max(2_000),
  label: z.string().trim().min(1).max(300),
}).strict()

export type StructuredResultV1Node =
  | { type: 'text'; text: string; children?: StructuredResultNode[] }
  | { type: 'image'; assetId: string; alt: string }

/** @deprecated Alias retained for existing version-1 result producers. */
export type StructuredResultNode = StructuredResultV1Node

const structuredResultV1NodeSchema: z.ZodType<StructuredResultV1Node> = z.lazy(() => z.discriminatedUnion('type', [
  z.object({
    type: z.literal('text'),
    text: z.string().trim().min(1).max(MAX_NODE_TEXT_CHARS),
    children: z.array(structuredResultV1NodeSchema).max(MAX_NODE_COUNT, 'Structured result exceeds maximum node count').optional(),
  }).strict(),
  z.object({
    type: z.literal('image'),
    assetId: z.string().regex(/^[a-f0-9]{64}$/),
    alt: z.string().trim().min(1).max(500),
  }).strict(),
]))

export const structuredResultV1Schema = z.object({
  version: z.literal(1),
  nodes: z.array(structuredResultV1NodeSchema).min(1).max(MAX_NODE_COUNT, 'Structured result exceeds maximum node count'),
  sources: z.array(sourceReferenceSchema).max(100),
}).strict()

export const structuredResultInlineSegmentSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('text'),
    text: z.string().min(1).max(MAX_NODE_TEXT_CHARS),
  }).strict(),
  z.object({
    type: z.literal('internal-reference'),
    nodeId: runtimeIdSchema,
    label: z.string().trim().min(1).max(500),
  }).strict(),
])

export type StructuredResultV2Node =
  {
    type: 'text'
    segments: Array<z.infer<typeof structuredResultInlineSegmentSchema>>
    note?: string
    children?: StructuredResultV2Node[]
  }

const structuredResultV2NodeSchema: z.ZodType<StructuredResultV2Node> = z.lazy(() => z.object({
  type: z.literal('text'),
  segments: z.array(structuredResultInlineSegmentSchema).min(1).max(200),
  note: z.string().trim().min(1).max(MAX_NODE_TEXT_CHARS).optional(),
  children: z.array(structuredResultV2NodeSchema).max(MAX_NODE_COUNT, 'Structured result exceeds maximum node count').optional(),
}).strict().superRefine((node, context) => {
  const visibleTextLength = node.segments.reduce((length, segment) => (
    length + (segment.type === 'text' ? segment.text.length : segment.label.length)
  ), 0)
  if (visibleTextLength > MAX_NODE_TEXT_CHARS) {
    context.addIssue({ code: 'custom', path: ['segments'], message: `Text node exceeds ${MAX_NODE_TEXT_CHARS} visible characters` })
  }
}))

/** Sibling bullets to permute among the positions they already occupy. */
export const structuredResultReorderSchema = z.object({
  nodeIds: z.array(runtimeIdSchema).min(2).max(MAX_NODE_COUNT)
    .refine((nodeIds) => new Set(nodeIds).size === nodeIds.length, 'Reordered node IDs must be unique'),
}).strict()

/** An inline `#tag` name without its `#`, in the outline's tag alphabet. */
export const structuredResultTagNameSchema = z.string().regex(/^[\p{L}\p{N}_-]{1,64}$/u, 'Tags must be 1-64 letters, digits, underscores, or hyphens')

/** Inline tags to add to or remove from an existing bullet's text. */
export const structuredResultTagEditSchema = z.object({
  nodeId: runtimeIdSchema,
  add: z.array(structuredResultTagNameSchema).max(20),
  remove: z.array(structuredResultTagNameSchema).max(100).optional(),
}).strict()

export const structuredResultV2Schema = z.object({
  version: z.literal(2),
  nodes: z.array(structuredResultV2NodeSchema).max(MAX_NODE_COUNT, 'Structured result exceeds maximum node count'),
  sources: z.array(sourceReferenceSchema).max(100),
  reorder: structuredResultReorderSchema.optional(),
  tags: z.array(structuredResultTagEditSchema).min(1).max(MAX_NODE_COUNT)
    .refine((edits) => new Set(edits.map((edit) => edit.nodeId)).size === edits.length, 'Tagged node IDs must be unique')
    .optional(),
}).strict().refine((result) => result.nodes.length > 0 || Boolean(result.reorder) || Boolean(result.tags), {
  path: ['nodes'],
  message: 'Structured result must contain nodes, a reorder, or tags',
})

export const structuredResultSchema = z.union([structuredResultV1Schema, structuredResultV2Schema])

export const MAX_ANSWER_CHARS = 20_000

/**
 * A follow-up turn that answered inline instead of emitting an outline, in either
 * execution mode. It is stored as the run's result and never placed, so it stays out
 * of the structured result union.
 */
export const localAnswerResultSchema = z.object({
  version: z.literal(1),
  type: z.literal('answer'),
  text: z.string().trim().min(1).max(MAX_ANSWER_CHARS),
}).strict()

export type LocalAnswerResult = z.infer<typeof localAnswerResultSchema>
export type LocalRunResult = StructuredResult | LocalAnswerResult

export function isLocalAnswerResult(result: LocalRunResult): result is LocalAnswerResult {
  return 'type' in result && result.type === 'answer'
}

export type StructuredResultV1 = z.infer<typeof structuredResultV1Schema>
export type StructuredResultV2 = z.infer<typeof structuredResultV2Schema>
export type StructuredResult = z.infer<typeof structuredResultSchema>

function measureNodes(
  nodes: StructuredResultV1Node[] | StructuredResultV2Node[],
  depth: number,
): { count: number; text: number; depth: number; segments: number } {
  let count = 0
  let text = 0
  let deepest = depth
  let segments = 0
  for (const node of nodes) {
    count += 1
    if (node.type === 'text') {
      if ('text' in node) text += node.text.length
      else {
        segments += node.segments.length
        text += node.segments.reduce((length, segment) => (
          length + (segment.type === 'text' ? segment.text.length : segment.label.length)
        ), node.note?.length ?? 0)
      }
      if (node.children?.length) {
        const childMeasurement = measureNodes(
          node.children as StructuredResultV1Node[] | StructuredResultV2Node[],
          depth + 1,
        )
        count += childMeasurement.count
        text += childMeasurement.text
        segments += childMeasurement.segments
        deepest = Math.max(deepest, childMeasurement.depth)
      }
    }
  }
  return { count, text, depth: deepest, segments }
}

export interface StructuredResultParseOptions {
  /** Host-admitted reference IDs. Omit only when reading an already admitted historical result. */
  allowedReferenceIds?: Iterable<string>
}

export function parseStructuredResult(
  value: unknown,
  options: StructuredResultParseOptions = {},
): StructuredResult {
  const result = structuredResultSchema.parse(value)
  if (result.version === 2 && options.allowedReferenceIds) {
    const allowed = new Set(options.allowedReferenceIds)
    const visit = (nodes: StructuredResultV2Node[]): void => nodes.forEach((node) => {
      const unknown = node.segments.find((segment) => segment.type === 'internal-reference' && !allowed.has(segment.nodeId))
      if (unknown?.type === 'internal-reference') throw new Error(`Structured result contains an unadmitted reference: ${unknown.nodeId}`)
      if (node.children) visit(node.children)
    })
    visit(result.nodes)
    const unadmitted = result.reorder?.nodeIds.find((nodeId) => !allowed.has(nodeId))
    if (unadmitted) throw new Error(`Structured result reorders an unadmitted node: ${unadmitted}`)
    const untaggable = result.tags?.find((edit) => !allowed.has(edit.nodeId))
    if (untaggable) throw new Error(`Structured result tags an unadmitted node: ${untaggable.nodeId}`)
  }
  const measurement = measureNodes(result.nodes, 1)
  if (measurement.depth > MAX_NODE_DEPTH) throw new Error(`Structured result exceeds maximum depth of ${MAX_NODE_DEPTH}`)
  if (measurement.count > MAX_NODE_COUNT) throw new Error(`Structured result exceeds maximum node count of ${MAX_NODE_COUNT}`)
  if (measurement.text > MAX_RESULT_TEXT_CHARS) throw new Error(`Structured result exceeds maximum text size of ${MAX_RESULT_TEXT_CHARS}`)
  if (measurement.segments > MAX_RESULT_SEGMENTS) throw new Error(`Structured result exceeds maximum segment count of ${MAX_RESULT_SEGMENTS}`)
  return result
}

export function parseLocalRunResult(
  value: unknown,
  options: StructuredResultParseOptions = {},
): LocalRunResult {
  if (value && typeof value === 'object' && (value as { type?: unknown }).type === 'answer') {
    return localAnswerResultSchema.parse(value)
  }
  return parseStructuredResult(value, options)
}

export function requireStructuredResultV1(result: StructuredResult): StructuredResultV1 {
  if (result.version !== 1) {
    throw new Error(`Structured result version ${result.version} requires reference-aware materialization`)
  }
  return result
}
