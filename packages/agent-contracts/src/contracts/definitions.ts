import { z } from 'zod'
import { extensionExecutorIdSchema, extensionIdSchema, extensionJsonObjectSchema } from '../extensions'
import { definitionIdSchema, runtimeIdSchema, uniqueToolIdsSchema } from './shared'

const MAX_AGENT_PROMPT_CHARS = 20_000

export const portableAgentDefinitionSchema = z.object({
  id: definitionIdSchema,
  name: z.string().trim().min(1).max(80),
  description: z.string().trim().max(300),
  systemPrompt: z.string().trim().min(1).max(MAX_AGENT_PROMPT_CHARS),
  toolIds: uniqueToolIdsSchema,
}).strict()

/** @deprecated Read-only compatibility shape for configuration version 1. */
export const legacyAgentDefinitionSchema = portableAgentDefinitionSchema.extend({
  modelId: z.string().trim().max(128).refine(
    (value) => !value || /^[A-Za-z0-9~._:/-]+$/.test(value),
    'Invalid model identifier',
  ),
  credentialRef: runtimeIdSchema.optional(),
}).strict()

export const agentDefinitionSchema = legacyAgentDefinitionSchema
export type AgentDefinition = z.infer<typeof legacyAgentDefinitionSchema>
export type PortableAgentDefinition = z.infer<typeof portableAgentDefinitionSchema>

const skillBaseShape = {
  id: definitionIdSchema,
  label: z.string().trim().regex(/^[a-z][a-z0-9-]{1,31}$/),
  description: z.string().trim().max(300),
}

/** @deprecated Read-only compatibility shape for configuration versions 1 and 2. */
export const legacySkillDefinitionSchema = z.object({
  ...skillBaseShape,
  systemPrompt: z.string().trim().min(1).max(MAX_AGENT_PROMPT_CHARS),
  agentId: definitionIdSchema,
  requiredToolIds: uniqueToolIdsSchema,
}).strict()

export const llmSkillDefinitionSchema = z.object({
  ...skillBaseShape,
  execution: z.literal('llm'),
  systemPrompt: z.string().trim().min(1).max(MAX_AGENT_PROMPT_CHARS),
  agentId: definitionIdSchema,
  requiredToolIds: uniqueToolIdsSchema,
}).strict()

export const extensionSkillExecutorReferenceSchema = z.object({
  extensionId: extensionIdSchema,
  executorId: extensionExecutorIdSchema,
}).strict()

export const extensionSkillDefinitionSchema = z.object({
  ...skillBaseShape,
  execution: z.literal('extension'),
  executor: extensionSkillExecutorReferenceSchema,
  configuration: extensionJsonObjectSchema,
}).strict()

export const skillDefinitionSchema = z.discriminatedUnion('execution', [
  llmSkillDefinitionSchema,
  extensionSkillDefinitionSchema,
])

export type LegacySkillDefinition = z.infer<typeof legacySkillDefinitionSchema>
export type LlmSkillDefinition = z.infer<typeof llmSkillDefinitionSchema>
export type ExtensionSkillExecutorReference = z.infer<typeof extensionSkillExecutorReferenceSchema>
export type ExtensionSkillDefinition = z.infer<typeof extensionSkillDefinitionSchema>
export type SkillDefinition = z.infer<typeof skillDefinitionSchema>

export const customToolDefinitionSchema = z.object({
  id: definitionIdSchema,
  name: z.string().trim().min(1).max(80),
  description: z.string().trim().min(1).max(500),
  urlTemplate: z.string().trim().min(1).max(2_000).superRefine((value, context) => {
    let url: URL
    try {
      url = new URL(value.replace(/\{\{[A-Za-z][A-Za-z0-9_]*\}\}/g, 'value'))
    } catch {
      context.addIssue({ code: 'custom', message: 'Tool URL template is invalid' })
      return
    }
    if (url.username || url.password) {
      context.addIssue({ code: 'custom', message: 'Tool URL cannot contain credentials' })
    }
    if (url.protocol !== 'https:') {
      context.addIssue({ code: 'custom', message: 'Tool URL must use HTTPS' })
    }
  }),
}).strict()

export type CustomToolDefinition = z.infer<typeof customToolDefinitionSchema>
