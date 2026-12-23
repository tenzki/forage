import { describe, expect, it } from 'vitest'

import { parsePersistedOutcome } from './persisted-outcome'

describe('parsePersistedOutcome', () => {
  it('accepts stored answers and outlines', () => {
    expect(parsePersistedOutcome({ type: 'answer', text: 'Done.' })).toEqual({ type: 'answer', text: 'Done.' })
    const outline = {
      type: 'outline',
      outline: {
        action: 'emit_outline',
        nodes: [{ text: 'A', children: [{ type: 'image', image: { src: 'data:image/png;base64,x', alt: 'Saved' } }] }],
        sources: [{ url: 'https://example.com', label: 'Example' }],
      },
    }
    expect(parsePersistedOutcome(JSON.parse(JSON.stringify(outline)))).toEqual(outline)
  })

  it('fails recovery with a clear error when the stored outcome is corrupted', () => {
    const cases: unknown[] = [
      null,
      'outline',
      { type: 'answer' },
      { type: 'other' },
      { type: 'outline', outline: { action: 'emit_outline', nodes: 'x', sources: [] } },
      { type: 'outline', outline: { action: 'emit_outline', nodes: [{ text: 7 }], sources: [] } },
      { type: 'outline', outline: { action: 'emit_outline', nodes: [{ text: 'A' }], sources: [{ url: 1 }] } },
    ]
    for (const value of cases) {
      expect(() => parsePersistedOutcome(value)).toThrow(/stored outcome of this run is unreadable/)
    }
    expect(() => parsePersistedOutcome({ type: 'answer' })).toThrow(expect.objectContaining({ code: 'corrupt_run_state' }))
  })
})
