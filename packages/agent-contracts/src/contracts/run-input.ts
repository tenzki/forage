import { z } from 'zod'
import { localExtensionSnapshotSchema } from '../extensions'
import { mcpSnapshotSchema } from '../mcp'
import { modelProviderSchema } from '../providers'
import { computeProfileSchema } from './configuration'
import {
  legacyAgentDefinitionSchema,
  customToolDefinitionSchema,
  legacySkillDefinitionSchema,
  llmSkillDefinitionSchema,
} from './definitions'
import { runSourceSchema, runTargetSchema, runtimeIdSchema, uniqueToolIdsSchema } from './shared'

export const credentialReferenceSchema = z.object({
  id: runtimeIdSchema,
  provider: modelProviderSchema,
}).strict()

/**
 * Call identity names a local conversation's session file, so it is limited to a
 * path-safe charset rather than the general runtime ID shape.
 */
export const callIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/, 'Call IDs must be 1-128 letters, digits, underscores, or hyphens')

/** A skill call's conversation turn. The first run of a call uses its own run ID as the call ID and turn 1. */
export const runThreadSchema = z.object({
  callId: callIdSchema,
  turn: z.number().int().positive(),
}).strict()

export type RunThread = z.infer<typeof runThreadSchema>

export const runInputSchema = z.object({
  runtime: z.literal('pi-durable').optional(),
  version: z.literal(1),
  runId: runtimeIdSchema,
  executionMode: z.enum(['local', 'server']),
  outlineId: runtimeIdSchema,
  source: runSourceSchema,
  target: runTargetSchema,
  baseRevision: z.number().int().nonnegative(),
  configurationRevision: z.number().int().nonnegative(),
  credentialRef: runtimeIdSchema,
  agent: legacyAgentDefinitionSchema,
  computeProfile: computeProfileSchema.optional(),
  skill: z.union([legacySkillDefinitionSchema, llmSkillDefinitionSchema]),
  effectiveToolIds: uniqueToolIdsSchema,
  prompt: z.string().trim().min(1).max(20_000),
  context: z.array(z.string().max(20_000)).max(100),
  customTools: z.array(customToolDefinitionSchema).max(100).optional(),
  outlineSnapshot: z.string().max(500_000).optional(),
  localExtensionSnapshot: localExtensionSnapshotSchema.optional(),
  mcpSnapshot: mcpSnapshotSchema.optional(),
  thread: runThreadSchema.optional(),
  invocationOutline: z.array(z.string().max(40_000)).max(100).optional(),
}).strict().superRefine((input, context) => {
  if (input.computeProfile && (input.computeProfile.credentialRef !== input.credentialRef || input.computeProfile.modelId !== input.agent.modelId)) {
    context.addIssue({ code: 'custom', path: ['computeProfile'], message: 'Compute snapshot does not match the admitted selection' })
  }
  if (input.skill.agentId !== input.agent.id) {
    context.addIssue({ code: 'custom', path: ['skill', 'agentId'], message: 'Skill does not reference the snapshotted agent' })
  }
  const effectiveTools = new Set(input.effectiveToolIds)
  if (input.mcpSnapshot?.some((connection) => connection.environment !== input.executionMode)) {
    context.addIssue({ code: 'custom', path: ['mcpSnapshot'], message: 'MCP connections belong to the execution environment' })
  }
  for (const requiredToolId of input.skill.requiredToolIds) {
    if (!effectiveTools.has(requiredToolId)) {
      context.addIssue({
        code: 'custom',
        path: ['effectiveToolIds'],
        message: `Required tool is unavailable: ${requiredToolId}`,
      })
    }
  }
  if (input.invocationOutline && (input.thread?.turn ?? 1) < 2) {
    context.addIssue({
      code: 'custom',
      path: ['invocationOutline'],
      message: 'Only conversation replies carry the invocation outline',
    })
  }
  if (input.executionMode === 'server' && input.localExtensionSnapshot) {
    context.addIssue({
      code: 'custom',
      path: ['localExtensionSnapshot'],
      message: 'Local extension snapshots cannot be sent to the server executor',
    })
  }
})

export type RunInput = z.infer<typeof runInputSchema>
