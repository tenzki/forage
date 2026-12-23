import { z } from 'zod'
import type { ExtensionSkillContextNode } from '@forage/extension-api'
import { extensionJsonObjectSchema, localExtensionExecutorSnapshotSchema } from '../extensions'
import { extensionSkillDefinitionSchema, extensionSkillExecutorReferenceSchema } from './definitions'
import { MAX_NODE_TEXT_CHARS, runSourceSchema, runTargetSchema, runtimeIdSchema } from './shared'

const MAX_EXTENSION_CONTEXT_CHARS = 40_000
const MAX_EXTENSION_CONTEXT_NODES = 100
const MAX_PREPARED_PLAN_IDS = 100
const MAX_PREVIEW_ANNOTATIONS = 200

export const extensionSkillContextNodeSchema: z.ZodType<ExtensionSkillContextNode> = z.lazy(() => z.object({
  id: runtimeIdSchema,
  text: z.string().max(MAX_NODE_TEXT_CHARS),
  documentOrder: z.number().int().nonnegative(),
  children: z.array(extensionSkillContextNodeSchema).max(MAX_EXTENSION_CONTEXT_NODES).optional(),
}).strict())

export const extensionSkillContextSnapshotSchema = z.object({
  prompt: z.string().max(20_000),
  invocation: z.object({
    id: runtimeIdSchema,
    text: z.string().max(MAX_NODE_TEXT_CHARS),
    parentId: runtimeIdSchema.optional(),
    documentOrder: z.number().int().nonnegative(),
  }).strict(),
  roots: z.array(extensionSkillContextNodeSchema)
    .max(MAX_EXTENSION_CONTEXT_NODES, `Extension context exceeds ${MAX_EXTENSION_CONTEXT_NODES} nodes`),
  provenance: z.object({
    ancestorPathIds: z.array(runtimeIdSchema).max(32),
    localParentId: runtimeIdSchema.optional(),
    localBranchRootId: runtimeIdSchema.optional(),
    explicitLinkedRootIds: z.array(runtimeIdSchema).max(MAX_EXTENSION_CONTEXT_NODES),
  }).strict(),
}).strict().superRefine((snapshot, context) => {
  const nodes = new Map<string, ExtensionSkillContextNode>()
  const orders = new Set<number>()
  let characters = snapshot.prompt.length + snapshot.invocation.text.length
  const visit = (entries: readonly ExtensionSkillContextNode[]): void => {
    for (const node of entries) {
      characters += node.text.length
      if (nodes.has(node.id)) context.addIssue({ code: 'custom', path: ['roots'], message: `Context node identifiers must be unique: ${node.id}` })
      nodes.set(node.id, node)
      if (orders.has(node.documentOrder)) context.addIssue({ code: 'custom', path: ['roots'], message: `Context document order must be unique: ${node.documentOrder}` })
      orders.add(node.documentOrder)
      if (node.children) visit(node.children)
    }
  }
  visit(snapshot.roots)
  if (nodes.size > MAX_EXTENSION_CONTEXT_NODES) context.addIssue({ code: 'custom', path: ['roots'], message: `Extension context exceeds ${MAX_EXTENSION_CONTEXT_NODES} nodes` })
  if (characters > MAX_EXTENSION_CONTEXT_CHARS) context.addIssue({ code: 'custom', message: `Extension context exceeds ${MAX_EXTENSION_CONTEXT_CHARS} characters including the prompt` })
  if (nodes.has(snapshot.invocation.id)) context.addIssue({ code: 'custom', path: ['invocation', 'id'], message: 'Invocation subtree must be excluded from the context tree' })
  const provenanceIds = [
    ...snapshot.provenance.ancestorPathIds,
    ...(snapshot.provenance.localParentId ? [snapshot.provenance.localParentId] : []),
    ...(snapshot.provenance.localBranchRootId ? [snapshot.provenance.localBranchRootId] : []),
    ...snapshot.provenance.explicitLinkedRootIds,
  ]
  provenanceIds.forEach((id) => {
    if (!nodes.has(id)) context.addIssue({ code: 'custom', path: ['provenance'], message: `Context provenance references an unknown node: ${id}` })
  })
})

export const extensionSkillPlanAnnotationSchema = z.object({
  nodeId: runtimeIdSchema,
  kind: z.enum(['selected', 'shared', 'excluded', 'information']),
  label: z.string().trim().min(1).max(300),
}).strict()

export const extensionSkillPreparedPlanSchema = z.object({
  selectedNodeIds: z.array(runtimeIdSchema).max(MAX_PREPARED_PLAN_IDS)
    .refine((ids) => new Set(ids).size === ids.length, 'Selected node identifiers must be unique'),
  requestedReferenceIds: z.array(runtimeIdSchema).max(MAX_PREPARED_PLAN_IDS)
    .refine((ids) => new Set(ids).size === ids.length, 'Requested reference identifiers must be unique'),
  annotations: z.array(extensionSkillPlanAnnotationSchema).max(MAX_PREVIEW_ANNOTATIONS),
  data: extensionJsonObjectSchema,
}).strict()

export const extensionSkillAdmittedPlanSchema = extensionSkillPreparedPlanSchema.extend({
  admittedReferenceIds: z.array(runtimeIdSchema).max(MAX_PREPARED_PLAN_IDS)
    .refine((ids) => new Set(ids).size === ids.length, 'Admitted reference identifiers must be unique'),
}).strict()

function contextNodeIds(snapshot: z.infer<typeof extensionSkillContextSnapshotSchema>): Set<string> {
  const ids = new Set<string>()
  const visit = (nodes: readonly ExtensionSkillContextNode[]): void => nodes.forEach((node) => {
    ids.add(node.id)
    if (node.children) visit(node.children)
  })
  visit(snapshot.roots)
  return ids
}

export function admitExtensionSkillPreparedPlan(
  value: unknown,
  contextSnapshot: unknown,
  hostAdmittedReferenceIds: Iterable<string>,
): z.infer<typeof extensionSkillAdmittedPlanSchema> {
  const snapshot = extensionSkillContextSnapshotSchema.parse(contextSnapshot)
  const plan = extensionSkillPreparedPlanSchema.parse(value)
  const available = contextNodeIds(snapshot)
  const validateId = (id: string, label: string): void => {
    if (!available.has(id)) throw new Error(`${label} references a node outside the host context snapshot: ${id}`)
  }
  plan.selectedNodeIds.forEach((id) => validateId(id, 'Prepared selection'))
  plan.requestedReferenceIds.forEach((id) => validateId(id, 'Prepared reference request'))
  plan.annotations.forEach(({ nodeId }) => validateId(nodeId, 'Preview annotation'))
  const hostAllowed = new Set(hostAdmittedReferenceIds)
  const unauthorized = plan.requestedReferenceIds.find((id) => !hostAllowed.has(id))
  if (unauthorized) throw new Error(`Prepared plan requested a reference not admitted by the host: ${unauthorized}`)
  return extensionSkillAdmittedPlanSchema.parse({ ...plan, admittedReferenceIds: [...plan.requestedReferenceIds] })
}

export const localExtensionExecutorAuthoritySchema = z.object({
  type: z.literal('local-extension-executor'),
  executor: extensionSkillExecutorReferenceSchema,
}).strict()

export const extensionSkillRunInputSchema = z.object({
  version: z.literal(2),
  execution: z.literal('extension'),
  runId: runtimeIdSchema,
  executionMode: z.literal('local'),
  outlineId: runtimeIdSchema,
  source: runSourceSchema,
  target: runTargetSchema,
  baseRevision: z.number().int().nonnegative(),
  configurationRevision: z.number().int().nonnegative(),
  authority: localExtensionExecutorAuthoritySchema,
  localExecutorSnapshot: localExtensionExecutorSnapshotSchema,
  skill: extensionSkillDefinitionSchema,
  context: extensionSkillContextSnapshotSchema,
  plan: extensionSkillAdmittedPlanSchema,
}).strict().superRefine((input, context) => {
  if (input.authority.executor.extensionId !== input.skill.executor.extensionId
    || input.authority.executor.executorId !== input.skill.executor.executorId) {
    context.addIssue({ code: 'custom', path: ['authority'], message: 'Executor authority does not match the snapshotted extension skill' })
  }
  if (input.localExecutorSnapshot.source.extensionId !== input.authority.executor.extensionId
    || input.localExecutorSnapshot.source.executorId !== input.authority.executor.executorId) {
    context.addIssue({ code: 'custom', path: ['localExecutorSnapshot'], message: 'Local executor snapshot does not match the admitted executor authority' })
  }
  const available = contextNodeIds(input.context)
  for (const id of [...input.plan.selectedNodeIds, ...input.plan.requestedReferenceIds, ...input.plan.admittedReferenceIds]) {
    if (!available.has(id)) context.addIssue({ code: 'custom', path: ['plan'], message: `Pinned plan references a node outside its context: ${id}` })
  }
  const requested = new Set(input.plan.requestedReferenceIds)
  if (input.plan.admittedReferenceIds.some((id) => !requested.has(id))) {
    context.addIssue({ code: 'custom', path: ['plan', 'admittedReferenceIds'], message: 'Host-admitted references must have been requested by the prepared plan' })
  }
})

export type LocalExtensionExecutorAuthority = z.infer<typeof localExtensionExecutorAuthoritySchema>
export type ExtensionSkillRunInput = z.infer<typeof extensionSkillRunInputSchema>
