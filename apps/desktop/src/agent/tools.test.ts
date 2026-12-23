import { describe, expect, it } from 'vitest'
import { validatePublicWebUrl } from '../lib/url'
import { BUILTIN_TOOL_OPTIONS, SEARCH_OUTLINE_TOOL_ID, validateCustomToolDraft } from './tools'

describe('tool options', () => {
  it('rejects local and credential-bearing webpage URLs', () => {
    expect(() => validatePublicWebUrl('http://127.0.0.1/admin')).toThrow('Private')
    expect(() => validatePublicWebUrl('https://user:pass@example.com')).toThrow('credentials')
  })

  it('exposes the search_outline tool option', () => {
    expect(BUILTIN_TOOL_OPTIONS.find((t) => t.id === SEARCH_OUTLINE_TOOL_ID)).toBeDefined()
    expect(BUILTIN_TOOL_OPTIONS.find((t) => t.id === SEARCH_OUTLINE_TOOL_ID)!.name).toBe('Search existing notes')
  })

  it('accepts custom tool drafts only for approved origins', () => {
    const draft = validateCustomToolDraft({
      name: 'github_issues',
      description: 'List public issues for a GitHub repository',
      urlTemplate: 'https://api.github.com/repos/{{owner}}/{{repo}}/issues',
    })
    expect(draft.name).toBe('github_issues')
    expect(() => validateCustomToolDraft({
      ...draft,
      urlTemplate: 'https://unapproved.example.com/{{query}}',
    })).toThrow('approved')
  })
})
