import { describe, expect, it } from 'vitest'
import { AgentRuntimeError } from '@forage/agent-contracts'

import type { EmittedOutline } from './emit-outline'
import { outlineHasImages, structuredResultFromOutline } from './structured-result'

const outline: EmittedOutline = {
  action: 'emit_outline',
  nodes: [
    { text: 'Tides', children: [{ text: 'Spring tides' }, { text: 'Neap tides' }] },
    { text: 'Currents' },
  ],
  sources: [{ url: 'https://example.com/tides', label: 'Tides explained' }],
}

describe('structuredResultFromOutline', () => {
  it('converts an emitted outline into a version 1 structured result', () => {
    expect(structuredResultFromOutline(outline)).toEqual({
      version: 1,
      nodes: [
        { type: 'text', text: 'Tides', children: [{ type: 'text', text: 'Spring tides' }, { type: 'text', text: 'Neap tides' }] },
        { type: 'text', text: 'Currents' },
      ],
      sources: [{ url: 'https://example.com/tides', label: 'Tides explained' }],
    })
  })

  it('is deterministic, so server and sidecar agree on the same outline', () => {
    const viaServerPath = structuredResultFromOutline(JSON.parse(JSON.stringify(outline)) as EmittedOutline)
    const viaSidecarPath = structuredResultFromOutline(outline)
    expect(viaSidecarPath).toEqual(viaServerPath)
  })

  it('rejects an outline that is not a valid structured result', () => {
    expect(() => structuredResultFromOutline({ ...outline, nodes: [] })).toThrow(AgentRuntimeError)
    expect(() => structuredResultFromOutline({
      ...outline, nodes: [{ type: 'image', image: { src: 'not-an-asset-id', alt: 'x' } }],
    } as unknown as EmittedOutline)).toThrow(/not a valid structured result/)
  })

  it('detects image nodes at any depth', () => {
    expect(outlineHasImages(outline.nodes)).toBe(false)
    expect(outlineHasImages([{ text: 'a', children: [{ type: 'image', image: { src: 'x', alt: 'y' } }] }] as unknown as EmittedOutline['nodes'])).toBe(true)
  })
})
