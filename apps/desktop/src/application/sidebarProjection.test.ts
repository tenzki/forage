import { afterEach, describe, expect, it, vi } from 'vitest'
import { clearBackgroundErrors, recentBackgroundErrors } from '../lib/errors'
import { sidebarProjection } from './sidebarProjection'

afterEach(() => {
  clearBackgroundErrors()
  vi.restoreAllMocks()
})

describe('sidebarProjection', () => {
  it('reads trash entries and every shortcut kind from reducer state', () => {
    const entry = { id: 'trash-1', deletedAt: '2026-11-11T10:00:00.000Z', originalParentId: null, originalIndex: 2, node: { type: 'listItem' } }
    expect(sidebarProjection({
      trash: [entry],
      shortcuts: [
        { id: 'node:a', type: 'node', target: 'a' },
        { id: 'tag:x', type: 'tag', target: 'x' },
        { id: 'search:q', type: 'search', target: 'q', label: 'Query', scopeId: null },
      ],
    })).toEqual({
      trash: [entry],
      shortcuts: [
        { type: 'node', target: 'a' },
        { type: 'tag', target: 'x' },
        { type: 'search', target: 'q', label: 'Query', scopeId: null },
      ],
    })
    expect(recentBackgroundErrors()).toEqual([])
  })

  it('skips and reports unreadable entries instead of passing them to the interface', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const projection = sidebarProjection({
      trash: [{ id: 'trash-1' }, 'nonsense'],
      shortcuts: [{ type: 'search', target: 'q' }, { type: 'node', target: 'a' }],
    })
    expect(projection).toEqual({ trash: [], shortcuts: [{ type: 'node', target: 'a' }] })
    expect(recentBackgroundErrors().map((entry) => entry.message)).toEqual([
      'Ignored 2 unreadable trash entries in the stored outline state.',
      'Ignored 1 unreadable shortcuts in the stored outline state.',
    ])
  })
})
