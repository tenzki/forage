import type { PortableAgentConfiguration } from '@forage/agent-contracts'
import type { AgentDefinition, SkillDefinition } from './definitions'
import type { CustomHttpToolConfig } from './tools'
import { normalizeCustomToolReferences } from './runtimeToolReferences'
import { hasErrorCode } from '../native/invoke'

export interface LocalAgentConfiguration {
  agents: AgentDefinition[]
  skills: SkillDefinition[]
  customTools: CustomHttpToolConfig[]
  enabledToolIds: string[]
  modelId: string
}

export interface ServerConfigurationTransport {
  configuration(): Promise<{ configuration: PortableAgentConfiguration }>
  publishConfiguration(request: unknown): Promise<{ configuration: PortableAgentConfiguration }>
}

/** Server codes that mean no agent configuration has been published yet. */
const MISSING_CONFIGURATION_CODES = ['configuration_not_published', 'configuration_unavailable'] as const

export function isMissingServerAgentConfiguration(error: unknown): boolean {
  return MISSING_CONFIGURATION_CODES.some((code) => hasErrorCode(error, code))
}

export function buildServerAgentConfiguration(
  settings: LocalAgentConfiguration,
  revision: number,
  _credentialRef?: string,
): PortableAgentConfiguration {
  const { customTools, normalizeToolIds } = normalizeCustomToolReferences(settings.customTools)
  return {
    version: 3,
    revision,
    agents: settings.agents.map((agent) => ({
      id: agent.id, name: agent.name, description: agent.description, systemPrompt: agent.systemPrompt,
      toolIds: normalizeToolIds(agent.toolIds),
    })),
    skills: settings.skills.map((skill) => (
      'execution' in skill && skill.execution === 'extension'
        ? skill
        : { ...skill, execution: 'llm' as const, requiredToolIds: normalizeToolIds(skill.requiredToolIds) }
    )),
    customTools,
    globallyEnabledToolIds: normalizeToolIds(settings.enabledToolIds),
  }
}
