import type { ActivityEvent as RuntimeActivityEvent } from '@forage/agent-contracts'
import type { ActivityEvent, ActivityPhase, ActivityReporter } from './activity'
import { fromRuntimeEvent } from './activityCalls'

/** Fields a strategy may add to the call-level event of its run. */
export type RunActivityFields = Pick<ActivityEvent, 'detail' | 'note' | 'thread' | 'answer' | 'placementPending'>

/**
 * The one reporter of a skill run's activity. It owns the call id, label, invoking
 * bullet and start time, so every strategy reports the same vocabulary.
 */
export interface RunActivityEmitter {
  readonly callId: string
  readonly label: string
  /** Call-level start; repeated starts update the running call (thread, streamed answer). */
  start(fields?: RunActivityFields): void
  /** Call-level completion, timed from the emitter's creation. */
  complete(fields?: RunActivityFields): void
  error(detail: string, fields?: RunActivityFields): void
  cancelled(fields?: RunActivityFields): void
  /** Running progress of the call, replaced by each later report. */
  progress(label: string, detail?: string): void
  /** One log line of the run; debug lines are not shown. */
  log(entry: { level: string; message: string }): void
  /** Where the result went, or why it still needs a destination. */
  placement(event: { phase: 'complete' | 'error'; label: string; detail: string; nodeId?: string }): void
  /** The outline bullet the run wrote. */
  outlineUpdated(nodeId: string): void
  /** An event reported by the agent runtime or recorded in the run's activity log. */
  runtime(event: RuntimeActivityEvent): void
}

export function createRunActivityEmitter(options: {
  report?: ActivityReporter
  callId: string
  label: string
  /** Bullet the skill was invoked from. */
  nodeId: string
  /** Whether a failed or cancelled call reports how long it ran. */
  timeFailures: boolean
  now?: () => number
}): RunActivityEmitter {
  const { report, callId, label, nodeId, timeFailures } = options
  const now = options.now ?? Date.now
  const startedAt = now()
  let logSequence = 0
  const call = (phase: ActivityPhase, fields: Partial<ActivityEvent> = {}) => {
    report?.({ id: callId, phase, kind: 'skill', label, nodeId, ...fields })
  }
  const failureTiming = () => (timeFailures ? { durationMs: now() - startedAt } : {})
  return {
    callId,
    label,
    start: (fields) => call('start', fields),
    complete: (fields) => call('complete', { ...fields, durationMs: now() - startedAt }),
    error: (detail, fields) => call('error', { detail, ...failureTiming(), ...fields }),
    cancelled: (fields) => call('cancelled', { ...failureTiming(), ...fields }),
    progress: (progressLabel, detail) => report?.({
      id: `progress-${callId}`, callId, phase: 'start', kind: 'thinking', label: progressLabel,
      ...(detail === undefined ? {} : { detail }), nodeId,
    }),
    log: (entry) => {
      if (entry.level === 'debug') return
      logSequence += 1
      const failed = entry.level === 'error'
      report?.({
        id: `extension-log-${callId}-${logSequence}`, callId,
        phase: failed ? 'error' : 'complete', kind: failed ? 'error' : 'thinking',
        label: entry.message, nodeId,
      })
    },
    placement: (event) => report?.({
      id: `placement-${callId}`, callId, phase: event.phase, kind: 'output',
      label: event.label, detail: event.detail, ...(event.nodeId ? { nodeId: event.nodeId } : {}),
    }),
    outlineUpdated: (resultNodeId) => report?.({
      id: `outline-${callId}`, callId, phase: 'complete', kind: 'output', label: 'Outline updated', nodeId: resultNodeId,
    }),
    runtime: (event) => report?.(fromRuntimeEvent(event, callId)),
  }
}
