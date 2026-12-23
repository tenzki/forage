import { z } from 'zod'
import { modelProviderSchema, providerModelIdSchema } from '../providers'
import {
  agentDefinitionSchema,
  customToolDefinitionSchema,
  legacySkillDefinitionSchema,
  portableAgentDefinitionSchema,
  skillDefinitionSchema,
} from './definitions'
import { runtimeIdSchema, uniqueToolIdsSchema } from './shared'

function duplicate(values: string[]): string | undefined {
  const seen = new Set<string>()
  return values.find((value) => seen.has(value) || !seen.add(value))
}

export const legacyAgentConfigurationSchema = z.object({
  version: z.literal(1),
  revision: z.number().int().nonnegative(),
  agents: z.array(agentDefinitionSchema).max(100),
  skills: z.array(legacySkillDefinitionSchema).max(200),
  customTools: z.array(customToolDefinitionSchema).max(100),
  globallyEnabledToolIds: uniqueToolIdsSchema,
}).strict().superRefine(validateConfiguration)

/** @deprecated Read-only compatibility shape for portable configuration version 2. */
export const portableAgentConfigurationV2Schema = z.object({
  version: z.literal(2),
  revision: z.number().int().nonnegative(),
  agents: z.array(portableAgentDefinitionSchema).max(100),
  skills: z.array(legacySkillDefinitionSchema).max(200),
  customTools: z.array(customToolDefinitionSchema).max(100),
  globallyEnabledToolIds: uniqueToolIdsSchema,
}).strict().superRefine(validateConfiguration)

export const portableAgentConfigurationSchema = z.object({
  version: z.literal(3),
  revision: z.number().int().nonnegative(),
  agents: z.array(portableAgentDefinitionSchema).max(100),
  skills: z.array(skillDefinitionSchema).max(200),
  customTools: z.array(customToolDefinitionSchema).max(100),
  globallyEnabledToolIds: uniqueToolIdsSchema,
}).strict().superRefine(validateConfiguration)

function validateConfiguration(
  configuration: {
    agents: Array<{ id: string }>
    skills: Array<{ id: string; execution?: 'llm' | 'extension'; agentId?: string }>
    customTools: Array<{ id: string }>
  },
  context: z.RefinementCtx,
) {
  const duplicateAgentId = duplicate(configuration.agents.map((agent) => agent.id))
  if (duplicateAgentId) {
    context.addIssue({ code: 'custom', path: ['agents'], message: `Duplicate agent id: ${duplicateAgentId}` })
  }
  const duplicateSkillId = duplicate(configuration.skills.map((skill) => skill.id))
  if (duplicateSkillId) {
    context.addIssue({ code: 'custom', path: ['skills'], message: `Duplicate skill id: ${duplicateSkillId}` })
  }
  const duplicateToolId = duplicate(configuration.customTools.map((tool) => tool.id))
  if (duplicateToolId) {
    context.addIssue({ code: 'custom', path: ['customTools'], message: `Duplicate tool id: ${duplicateToolId}` })
  }
  const agentIds = new Set(configuration.agents.map((agent) => agent.id))
  for (const [index, skill] of configuration.skills.entries()) {
    if (skill.execution === 'extension') continue
    if (!skill.agentId || !agentIds.has(skill.agentId)) {
      context.addIssue({
        code: 'custom',
        path: ['skills', index, 'agentId'],
        message: `Skill references missing agent: ${skill.agentId}`,
      })
    }
  }
}

/** @deprecated Version-1 configuration accepted only at migration boundaries. */
export const agentConfigurationSchema = legacyAgentConfigurationSchema
export type AgentConfiguration = z.infer<typeof legacyAgentConfigurationSchema>
export type PortableAgentConfigurationV2 = z.infer<typeof portableAgentConfigurationV2Schema>
export type PortableAgentConfiguration = z.infer<typeof portableAgentConfigurationSchema>
export type SupportedAgentConfiguration = AgentConfiguration | PortableAgentConfigurationV2 | PortableAgentConfiguration

export const supportedAgentConfigurationSchema = z.union([
  legacyAgentConfigurationSchema,
  portableAgentConfigurationV2Schema,
  portableAgentConfigurationSchema,
])

export const computeProfileSchema = z.object({
  version: z.literal(1),
  revision: z.number().int().positive(),
  provider: modelProviderSchema,
  modelId: providerModelIdSchema,
  credentialRef: runtimeIdSchema,
}).strict()

export type ComputeProfile = z.infer<typeof computeProfileSchema>

export const computeProfileMetadataSchema = computeProfileSchema.extend({
  credentialStatus: z.enum(['pending', 'connected', 'authentication_required', 'disconnected']),
  credentialLabel: z.string().trim().min(1).max(300).optional(),
}).strict()

export type ComputeProfileMetadata = z.infer<typeof computeProfileMetadataSchema>

export function migrateAgentConfiguration(configuration: SupportedAgentConfiguration): {
  configuration: PortableAgentConfiguration
  compute: Omit<ComputeProfile, 'revision'> | null
} {
  if (configuration.version === 3) {
    return { configuration: portableAgentConfigurationSchema.parse(configuration), compute: null }
  }
  const agents = configuration.version === 1
    ? configuration.agents.map(({ modelId: _modelId, credentialRef: _credentialRef, ...agent }) => agent)
    : configuration.agents
  const skills = configuration.skills.map((skill) => ({ ...skill, execution: 'llm' as const }))
  const modelId = configuration.version === 1
    ? configuration.agents.find((agent) => agent.modelId)?.modelId
    : undefined
  const credentialRef = configuration.version === 1
    ? configuration.agents.find((agent) => agent.credentialRef)?.credentialRef
    : undefined
  return {
    configuration: portableAgentConfigurationSchema.parse({ ...configuration, version: 3, agents, skills }),
    compute: modelId && credentialRef
      ? { version: 1, provider: 'openai', modelId, credentialRef }
      : null,
  }
}

/** @deprecated Use migrateAgentConfiguration for all supported historical versions. */
export function migrateLegacyAgentConfiguration(configuration: AgentConfiguration): ReturnType<typeof migrateAgentConfiguration> {
  return migrateAgentConfiguration(configuration)
}
