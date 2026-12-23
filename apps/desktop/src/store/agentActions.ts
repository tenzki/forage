import { skillDefinitionSchema } from '@forage/agent-contracts'
import {
  copyDefaultAgents,
  copyDefaultSkills,
  DEFAULT_AGENT_ID,
  isExtensionSkill,
  validateAgentDraft,
  validateSkillDraft,
  type AgentDefinition,
  type AgentDraft,
  type SkillDefinition,
  type SkillDraft,
} from '../agent/definitions'
import {
  BUILTIN_TOOL_OPTIONS,
  validateCustomToolDraft,
  type CustomHttpToolConfig,
  type ToolOption,
} from '../agent/tools'
import {
  AGENTS_FIELD, CUSTOM_TOOLS_FIELD, ENABLED_TOOLS_FIELD, SKILLS_FIELD, errorMessage,
  type AgentActions, type SettingsActionContext,
} from './settingsState'

export function toolOptions(customTools: CustomHttpToolConfig[]): ToolOption[] {
  return [...BUILTIN_TOOL_OPTIONS, ...customTools.map(({ id, name, description }) => ({ id, name, description }))]
}

export function validCustomTools(value: unknown): CustomHttpToolConfig[] {
  if (!Array.isArray(value)) return []
  const names = new Set<string>()
  return value.flatMap((candidate) => {
    if (!candidate || typeof candidate !== 'object') return []
    const tool = candidate as Partial<CustomHttpToolConfig>
    if (typeof tool.id !== 'string') return []
    try {
      const valid = validateCustomToolDraft({
        name: tool.name ?? '',
        description: tool.description ?? '',
        urlTemplate: tool.urlTemplate ?? '',
      })
      if (names.has(valid.name)) return []
      names.add(valid.name)
      return [{ ...valid, id: tool.id }]
    } catch (error) {
      console.warn('[settings] ignored invalid custom tool:', error)
      return []
    }
  })
}

export function validAgents(value: unknown, tools: ToolOption[]): AgentDefinition[] {
  if (!Array.isArray(value)) return copyDefaultAgents()
  const agents = value.flatMap((candidate) => {
    if (!candidate || typeof candidate !== 'object') return []
    try {
      return [validateAgentDraft(candidate as AgentDraft, tools)]
    } catch (error) {
      console.warn('[settings] ignored invalid agent:', error)
      return []
    }
  })
  return agents.length ? agents : copyDefaultAgents()
}

export function validSkills(value: unknown, agents: AgentDefinition[]): SkillDefinition[] {
  if (!Array.isArray(value)) {
    const defaultAgentId = agents.some((agent) => agent.id === DEFAULT_AGENT_ID)
      ? DEFAULT_AGENT_ID
      : agents[0]?.id
    return defaultAgentId
      ? copyDefaultSkills().map((skill) => ({ ...skill, agentId: defaultAgentId }))
      : []
  }
  const labels = new Set<string>()
  return value.flatMap((candidate) => {
    if (!candidate || typeof candidate !== 'object') return []
    try {
      const raw = candidate as Record<string, unknown>
      const skill = raw.execution === 'extension'
        ? skillDefinitionSchema.parse(candidate)
        : validateSkillDraft(candidate as SkillDraft, agents)
      if (labels.has(skill.label)) return []
      labels.add(skill.label)
      return [skill]
    } catch (error) {
      console.warn('[settings] ignored invalid skill:', error)
      return []
    }
  })
}

/** Agent, skill and tool actions. Each applies optimistically and restores the previous state when saving fails. */
export function createAgentActions({ set, get, repository }: SettingsActionContext): AgentActions {
  async function saveField<T>(field: string, value: T): Promise<void> {
    const store = await repository.disk()
    await store.set(field, value)
    await store.save()
  }

  return {
    setToolEnabled: async (toolId, enabled) => {
      const previous = get().enabledToolIds
      const enabledToolIds = enabled
        ? [...new Set([...previous, toolId])]
        : previous.filter((id) => id !== toolId)
      set({ enabledToolIds, error: null })
      try {
        await saveField(ENABLED_TOOLS_FIELD, enabledToolIds)
      } catch (error) {
        set({ enabledToolIds: previous, error: errorMessage(error) })
        throw error
      }
    },

    grantMcpToolAccess: async (toolIds, agentIds, reviewedToolIds) => {
      const previous = { agents: get().agents, enabledToolIds: get().enabledToolIds }
      if ((!reviewedToolIds && !toolIds.length) || [...toolIds, ...(reviewedToolIds ?? [])].some((id) => !/^mcp_[ls]_[a-f0-9]{48}$/.test(id))
        || (reviewedToolIds && toolIds.some((id) => !reviewedToolIds.includes(id)))) throw new Error('Choose MCP tools to enable.')
      if ((!reviewedToolIds && !agentIds.length) || agentIds.some((id) => !previous.agents.some((agent) => agent.id === id))) throw new Error('Choose an existing agent.')
      const agents = previous.agents.map((agent) => agentIds.includes(agent.id) ? { ...agent, toolIds: [...new Set([...agent.toolIds, ...toolIds])] } : agent)
      const enabledToolIds = [...new Set([...previous.enabledToolIds.filter((id) => !reviewedToolIds?.includes(id)), ...toolIds])]
      if (enabledToolIds.length > 64 || agents.some((agent) => agent.toolIds.length > 64)) throw new Error('At most 64 tools can be enabled or assigned to an agent. Select fewer tools.')
      try {
        const store = await repository.disk()
        await store.set(AGENTS_FIELD, agents)
        await store.set(ENABLED_TOOLS_FIELD, enabledToolIds)
        await store.save()
        set({ agents, enabledToolIds, error: null })
      } catch (error) {
        set({ error: errorMessage(error) })
        throw error
      }
    },

    addCustomTool: async (draft) => {
      const valid = validateCustomToolDraft(draft)
      const previousTools = get().customTools
      const previousEnabled = get().enabledToolIds
      if (previousTools.some((tool) => tool.name === valid.name)) {
        throw new Error('A tool with that name already exists.')
      }
      const tool = { ...valid, id: crypto.randomUUID() }
      const customTools = [...previousTools, tool]
      const enabledToolIds = [...previousEnabled, tool.id]
      set({ customTools, enabledToolIds, error: null })
      try {
        const store = await repository.disk()
        await store.set(CUSTOM_TOOLS_FIELD, customTools)
        await store.set(ENABLED_TOOLS_FIELD, enabledToolIds)
        await store.save()
      } catch (error) {
        set({ customTools: previousTools, enabledToolIds: previousEnabled, error: errorMessage(error) })
        throw error
      }
    },

    removeCustomTool: async (toolId) => {
      const previousTools = get().customTools
      const previousEnabled = get().enabledToolIds
      const previousAgents = get().agents
      const customTools = previousTools.filter((tool) => tool.id !== toolId)
      const enabledToolIds = previousEnabled.filter((id) => id !== toolId)
      const agents = previousAgents.map((agent) => ({
        ...agent,
        toolIds: agent.toolIds.filter((id) => id !== toolId),
      }))
      set({ customTools, enabledToolIds, agents, error: null })
      try {
        const store = await repository.disk()
        await store.set(CUSTOM_TOOLS_FIELD, customTools)
        await store.set(ENABLED_TOOLS_FIELD, enabledToolIds)
        await store.set(AGENTS_FIELD, agents)
        await store.save()
      } catch (error) {
        set({ customTools: previousTools, enabledToolIds: previousEnabled, agents: previousAgents, error: errorMessage(error) })
        throw error
      }
    },

    removeToolReferences: async (toolIds) => {
      const removed = new Set(toolIds)
      const previous = { enabledToolIds: get().enabledToolIds, agents: get().agents, skills: get().skills }
      const enabledToolIds = previous.enabledToolIds.filter((id) => !removed.has(id))
      const agents = previous.agents.map((agent) => ({ ...agent, toolIds: agent.toolIds.filter((id) => !removed.has(id)) }))
      const skills = previous.skills.map((skill) => isExtensionSkill(skill) ? skill : {
        ...skill, requiredToolIds: (skill.requiredToolIds ?? []).filter((id) => !removed.has(id)),
      })
      set({ enabledToolIds, agents, skills, error: null })
      try {
        const store = await repository.disk()
        await store.set(ENABLED_TOOLS_FIELD, enabledToolIds)
        await store.set(AGENTS_FIELD, agents)
        await store.set(SKILLS_FIELD, skills)
        await store.save()
      } catch (error) {
        set({ ...previous, error: errorMessage(error) })
        throw error
      }
    },

    saveAgent: async (draft) => {
      const previous = get().agents
      const agent = validateAgentDraft(draft, toolOptions(get().customTools))
      const agents = previous.some((item) => item.id === agent.id)
        ? previous.map((item) => item.id === agent.id ? agent : item)
        : [...previous, agent]
      set({ agents, error: null })
      try {
        await saveField(AGENTS_FIELD, agents)
      } catch (error) {
        set({ agents: previous, error: errorMessage(error) })
        throw error
      }
    },

    removeAgent: async (agentId) => {
      if (get().skills.some((skill) => (!('execution' in skill) || skill.execution === 'llm') && skill.agentId === agentId)) {
        throw new Error('Remove or reassign this agent’s skills first.')
      }
      const previous = get().agents
      const agents = previous.filter((agent) => agent.id !== agentId)
      if (!agents.length) throw new Error('At least one agent is required.')
      set({ agents, error: null })
      try {
        await saveField(AGENTS_FIELD, agents)
      } catch (error) {
        set({ agents: previous, error: errorMessage(error) })
        throw error
      }
    },

    saveSkill: async (draft) => {
      const previous = get().skills
      const skill = validateSkillDraft(draft, get().agents)
      if (previous.some((item) => item.label === skill.label && item.id !== skill.id)) {
        throw new Error(`/${skill.label} already exists.`)
      }
      const skills = previous.some((item) => item.id === skill.id)
        ? previous.map((item) => item.id === skill.id ? skill : item)
        : [...previous, skill]
      set({ skills, error: null })
      try {
        await saveField(SKILLS_FIELD, skills)
      } catch (error) {
        set({ skills: previous, error: errorMessage(error) })
        throw error
      }
    },

    removeSkill: async (skillId) => {
      const previous = get().skills
      const skills = previous.filter((skill) => skill.id !== skillId)
      set({ skills, error: null })
      try {
        await saveField(SKILLS_FIELD, skills)
      } catch (error) {
        set({ skills: previous, error: errorMessage(error) })
        throw error
      }
    },

    resetAgentConfiguration: async () => {
      const previousAgents = get().agents
      const previousSkills = get().skills
      const agents = copyDefaultAgents()
      const skills = copyDefaultSkills()
      set({ agents, skills, error: null })
      try {
        const store = await repository.disk()
        await store.set(AGENTS_FIELD, agents)
        await store.set(SKILLS_FIELD, skills)
        await store.save()
      } catch (error) {
        set({ agents: previousAgents, skills: previousSkills, error: errorMessage(error) })
        throw error
      }
    },

    replaceAgentConfiguration: async (configuration) => {
      const previous = {
        agents: get().agents,
        skills: get().skills,
        customTools: get().customTools,
        enabledToolIds: get().enabledToolIds,
      }
      const customTools = validCustomTools(configuration.customTools)
      const agents = validAgents(configuration.agents, toolOptions(customTools))
      const skills = validSkills(configuration.skills, agents)
      const enabledToolIds = [...configuration.globallyEnabledToolIds]
      set({ agents, skills, customTools, enabledToolIds, error: null })
      try {
        const store = await repository.disk()
        await store.set(AGENTS_FIELD, agents)
        await store.set(SKILLS_FIELD, skills)
        await store.set(CUSTOM_TOOLS_FIELD, customTools)
        await store.set(ENABLED_TOOLS_FIELD, enabledToolIds)
        await store.save()
      } catch (error) {
        set({ ...previous, error: errorMessage(error) })
        throw error
      }
    },
  }
}
