import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  backgroundErrorHandler,
  clearBackgroundErrors,
  errorMessage,
  isAbortError,
  recentBackgroundErrors,
  reportBackgroundError,
  subscribeBackgroundErrors,
} from './errors'

afterEach(() => {
  clearBackgroundErrors()
  vi.restoreAllMocks()
})

describe('error helpers', () => {
  it('reads the message of any thrown value', () => {
    expect(errorMessage(new Error('boom'))).toBe('boom')
    expect(errorMessage('plain')).toBe('plain')
  })

  it('recognizes cancellations', () => {
    expect(isAbortError(new DOMException('stop', 'AbortError'))).toBe(true)
    expect(isAbortError(new Error('stop'))).toBe(false)
  })

  it('records a background failure and notifies subscribers', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const seen: string[] = []
    const unsubscribe = subscribeBackgroundErrors((entry) => seen.push(`${entry.source}: ${entry.message}`))
    await Promise.reject(new Error('history unavailable')).catch(backgroundErrorHandler('agent-run-recovery'))
    unsubscribe()
    expect(seen).toEqual(['agent-run-recovery: history unavailable'])
    expect(recentBackgroundErrors()).toMatchObject([{ source: 'agent-run-recovery', message: 'history unavailable' }])
  })

  it('ignores cancellations and keeps a bounded list', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    reportBackgroundError('sync', new DOMException('stop', 'AbortError'))
    expect(recentBackgroundErrors()).toEqual([])
    for (let index = 0; index < 60; index += 1) reportBackgroundError('sync', new Error(String(index)))
    expect(recentBackgroundErrors()).toHaveLength(50)
    expect(recentBackgroundErrors()[0]?.message).toBe('10')
  })
})
