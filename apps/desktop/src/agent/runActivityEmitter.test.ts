import { describe, expect, it, vi } from 'vitest'
import { createRunActivityEmitter } from './runActivityEmitter'

function emitter(timeFailures: boolean) {
  const report = vi.fn()
  const times = [1_000, 1_250, 1_400]
  const activity = createRunActivityEmitter({
    report, callId: 'run', label: 'Run /ask Why?', nodeId: 'invocation', timeFailures, now: () => times.shift() ?? 2_000,
  })
  return { report, activity }
}

describe('run activity emitter', () => {
  it('reports every call-level phase under one id, label and bullet, timed from its creation', () => {
    const { report, activity } = emitter(true)
    activity.start({ detail: 'Why?', note: 'shorter', thread: { callId: 'first', turn: 2 } })
    activity.complete({ answer: 'Because.' })
    expect(report.mock.calls.map(([event]) => event)).toEqual([
      { id: 'run', phase: 'start', kind: 'skill', label: 'Run /ask Why?', nodeId: 'invocation', detail: 'Why?', note: 'shorter', thread: { callId: 'first', turn: 2 } },
      { id: 'run', phase: 'complete', kind: 'skill', label: 'Run /ask Why?', nodeId: 'invocation', answer: 'Because.', durationMs: 250 },
    ])
  })

  it('times failures only for strategies that report a failed run duration', () => {
    const timed = emitter(true)
    timed.activity.error('Failed.', { answer: '' })
    timed.activity.cancelled()
    expect(timed.report.mock.calls.map(([event]) => event)).toEqual([
      { id: 'run', phase: 'error', kind: 'skill', label: 'Run /ask Why?', nodeId: 'invocation', detail: 'Failed.', durationMs: 250, answer: '' },
      { id: 'run', phase: 'cancelled', kind: 'skill', label: 'Run /ask Why?', nodeId: 'invocation', durationMs: 400 },
    ])
    const untimed = emitter(false)
    untimed.activity.error('Failed.')
    untimed.activity.cancelled()
    expect(untimed.report.mock.calls.map(([event]) => event)).toEqual([
      { id: 'run', phase: 'error', kind: 'skill', label: 'Run /ask Why?', nodeId: 'invocation', detail: 'Failed.' },
      { id: 'run', phase: 'cancelled', kind: 'skill', label: 'Run /ask Why?', nodeId: 'invocation' },
    ])
  })

  it('groups progress, log, placement, outline and runtime events under the call', () => {
    const { report, activity } = emitter(false)
    activity.progress('Reading', '1 of 3 complete')
    activity.progress('Reading')
    activity.log({ level: 'debug', message: 'hidden' })
    activity.log({ level: 'info', message: 'Read one' })
    activity.log({ level: 'error', message: 'Read failed' })
    activity.placement({ phase: 'error', label: 'Result needs a destination', detail: 'Removed.', nodeId: 'invocation' })
    activity.placement({ phase: 'complete', label: 'Result retained', detail: 'Kept.' })
    activity.outlineUpdated('result')
    activity.runtime({ id: 'tool-1', sequence: 7, callId: 'tool-call', phase: 'progress', kind: 'status', label: 'Searching', status: 'success' })
    expect(report.mock.calls.map(([event]) => event)).toEqual([
      { id: 'progress-run', callId: 'run', phase: 'start', kind: 'thinking', label: 'Reading', detail: '1 of 3 complete', nodeId: 'invocation' },
      { id: 'progress-run', callId: 'run', phase: 'start', kind: 'thinking', label: 'Reading', nodeId: 'invocation' },
      { id: 'extension-log-run-1', callId: 'run', phase: 'complete', kind: 'thinking', label: 'Read one', nodeId: 'invocation' },
      { id: 'extension-log-run-2', callId: 'run', phase: 'error', kind: 'error', label: 'Read failed', nodeId: 'invocation' },
      { id: 'placement-run', callId: 'run', phase: 'error', kind: 'output', label: 'Result needs a destination', detail: 'Removed.', nodeId: 'invocation' },
      { id: 'placement-run', callId: 'run', phase: 'complete', kind: 'output', label: 'Result retained', detail: 'Kept.' },
      { id: 'outline-run', callId: 'run', phase: 'complete', kind: 'output', label: 'Outline updated', nodeId: 'result' },
      { id: 'tool-1', callId: 'run', phase: 'start', kind: 'thinking', label: 'Searching', status: 'complete' },
    ])
  })

  it('stays silent without a reporter', () => {
    const activity = createRunActivityEmitter({ callId: 'run', label: 'Run /ask', nodeId: 'invocation', timeFailures: true })
    expect(() => { activity.start(); activity.log({ level: 'info', message: 'x' }); activity.complete() }).not.toThrow()
  })
})
