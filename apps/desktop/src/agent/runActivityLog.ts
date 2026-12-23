import type { ActivityEvent } from '@forage/agent-contracts'
import type { LocalAgentActivity } from '../persistence/eventStore'

/** The native store returns at most this many activity records per read. */
export const RUN_ACTIVITY_PAGE_SIZE = 200

export interface RunActivityReader {
  agentActivityAfter(runId: string, afterSequence: number, limit?: number): Promise<LocalAgentActivity[]>
}

export interface RunActivityLog extends RunActivityReader {
  appendAgentActivity(runId: string, event: ActivityEvent, createdAt: string): Promise<number>
}

/** Every activity record of a run after `afterSequence`, read page by page until the store has no more. */
export async function readRunActivity(
  store: RunActivityReader,
  runId: string,
  afterSequence = 0,
): Promise<LocalAgentActivity[]> {
  const records: LocalAgentActivity[] = []
  let cursor = afterSequence
  for (;;) {
    const page = await store.agentActivityAfter(runId, cursor, RUN_ACTIVITY_PAGE_SIZE)
    const last = page[page.length - 1]
    // A page that does not advance the cursor would repeat forever.
    if (!last || last.sequence <= cursor) return records
    records.push(...page)
    cursor = last.sequence
  }
}

/** The sequence of the last activity the store recorded for a run, or 0 when it has none. */
export async function lastRunActivitySequence(store: RunActivityReader, runId: string): Promise<number> {
  let cursor = 0
  for (;;) {
    const page = await store.agentActivityAfter(runId, cursor, RUN_ACTIVITY_PAGE_SIZE)
    const last = page[page.length - 1]
    if (!last || last.sequence <= cursor) return cursor
    cursor = last.sequence
  }
}

/** Append one event numbered after everything the store already holds for the run. */
export async function appendRunActivity(
  store: RunActivityLog,
  runId: string,
  event: Omit<ActivityEvent, 'sequence'>,
  createdAt: string,
): Promise<ActivityEvent> {
  const recorded: ActivityEvent = { ...event, sequence: await lastRunActivitySequence(store, runId) + 1 }
  await store.appendAgentActivity(runId, recorded, createdAt)
  return recorded
}
