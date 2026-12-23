import { describe, expect, it } from 'vitest'
import { resolveEffectiveToolIds } from './runtime'

describe('effective tool resolution', () => {
  it('intersects every capability set while retaining deterministic agent order', () => {
    expect(resolveEffectiveToolIds({
      agentToolIds: ['search_outline', 'web_fetch', 'youtube_transcript'],
      requiredToolIds: ['web_fetch'],
      globallyEnabledToolIds: ['youtube_transcript', 'web_fetch'],
      policyAllowedToolIds: ['web_fetch'],
      executorSupportedToolIds: ['web_fetch', 'search_outline'],
    })).toEqual(['web_fetch'])
  })

  it('rejects an unavailable required tool before execution', () => {
    expect(() => resolveEffectiveToolIds({
      agentToolIds: ['web_fetch'],
      requiredToolIds: ['youtube_transcript'],
      globallyEnabledToolIds: ['web_fetch'],
      policyAllowedToolIds: ['web_fetch'],
      executorSupportedToolIds: ['web_fetch'],
    })).toThrowError(expect.objectContaining({ code: 'required_tool_unavailable' }))
  })
})
