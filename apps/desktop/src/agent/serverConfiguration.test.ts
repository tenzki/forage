import { describe, expect, it } from 'vitest'
import { buildServerAgentConfiguration } from './serverConfiguration'

const settings = {
  modelId: 'gpt-global',
  enabledToolIds: ['web_search'],
  customTools: [{ id: 'weather', name: 'Weather', description: 'Forecasts', urlTemplate: 'https://example.com/{{city}}' }],
  agents: [{
    id: 'general', name: 'General', description: 'General agent', systemPrompt: 'Help.', modelId: '', toolIds: ['web_search'],
  }],
  skills: [{
    id: 'research', label: 'research', description: 'Research', systemPrompt: 'Research.', agentId: 'general', requiredToolIds: [],
  }],
}

describe('server agent configuration', () => {
  it('copies portable settings without environment compute bindings', () => {
    expect(buildServerAgentConfiguration(settings, 1)).toEqual({
      version: 3,
      revision: 1,
      agents: [{
        id: 'general', name: 'General', description: 'General agent', systemPrompt: 'Help.', toolIds: ['web_search'],
      }],
      skills: settings.skills.map((skill) => ({ ...skill, execution: 'llm' })),
      customTools: settings.customTools,
      globallyEnabledToolIds: settings.enabledToolIds,
    })
  })

  it('never embeds an explicitly enrolled credential', () => {
    expect(buildServerAgentConfiguration(settings, 2, 'server-credential').agents[0])
      .not.toHaveProperty('credentialRef')
  })

  it('publishes unavailable executor references and bounded unknown config without local authority', () => {
    const extensionSkill = {
      id: 'local-label', label: 'local-label', description: 'Label notes.', execution: 'extension' as const,
      executor: { extensionId: 'dev.example.notes', executorId: 'label' },
      configuration: { unfamiliar: { retained: true }, values: [1, 2, 3] },
    }
    const configuration = buildServerAgentConfiguration({
      ...settings, agents: [], skills: [extensionSkill],
    }, 9)

    expect(configuration.skills).toEqual([extensionSkill])
    expect(configuration.revision).toBe(9)
    expect(JSON.stringify(configuration)).not.toMatch(/installationId|catalogRevision|configurationRevision|canonicalPath|trustStatus/)
  })

  it('migrates legacy UUID custom-tool references to their valid tool names', () => {
    const legacyToolId = 'b80ff0b8-7c86-4b52-bcf2-279059e25963'
    const configuration = buildServerAgentConfiguration({
      ...settings,
      customTools: [{ ...settings.customTools[0]!, id: legacyToolId }],
      enabledToolIds: ['web_search', legacyToolId],
      agents: [{ ...settings.agents[0]!, toolIds: ['web_search', legacyToolId] }],
      skills: [{ ...settings.skills[0]!, requiredToolIds: [legacyToolId] }],
    }, 1)

    expect(configuration.customTools[0]?.id).toBe('weather')
    expect(configuration.globallyEnabledToolIds).toEqual(['web_search', 'weather'])
    expect(configuration.agents[0]?.toolIds).toEqual(['web_search', 'weather'])
    expect(configuration.skills[0]?.execution).toBe('llm')
    if (configuration.skills[0]?.execution === 'llm') {
      expect(configuration.skills[0].requiredToolIds).toEqual(['weather'])
    }
  })
})
