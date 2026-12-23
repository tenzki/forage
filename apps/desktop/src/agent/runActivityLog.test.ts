import { describe, expect, it } from 'vitest'
import { runInputSchema, type ActivityEvent, type LocalRunResult, type RunInput } from '@forage/agent-contracts'
import type { LocalAgentActivity, LocalAgentRun } from '../persistence/eventStore'
import { LocalAgentExecutor, type LocalRunRepository, type LocalRuntimeRunner } from './localExecutor'
import { appendRunActivity, lastRunActivitySequence, readRunActivity, RUN_ACTIVITY_PAGE_SIZE } from './runActivityLog'

/** Behaves like the native store: it numbers appends itself and never returns more than 200 rows. */
class MemoryRunStore implements LocalRunRepository {
  readonly runs = new Map<string, LocalAgentRun>()
  readonly activity: LocalAgentActivity[] = []
  reads = 0
  async admitAgentRun(run: LocalAgentRun) { this.runs.set(run.id, run) }
  async agentRun(runId: string) { return this.runs.get(runId) ?? null }
  async beginAgentAttempt(runId: string) {
    const run = this.runs.get(runId)!
    run.attemptCount += 1
    return run.attemptCount
  }
  async appendAgentActivity(runId: string, event: ActivityEvent, createdAt: string) {
    const sequence = this.activity.filter((record) => record.runId === runId).length + 1
    this.activity.push({ runId, sequence, event, createdAt })
    return sequence
  }
  async agentActivityAfter(runId: string, afterSequence: number, limit = 100) {
    this.reads += 1
    return this.activity
      .filter((record) => record.runId === runId && record.sequence > Math.max(afterSequence, 0))
      .slice(0, Math.min(Math.max(limit, 1), 200))
  }
  async cancelAgentRun() {}
  async settleAgentRun(runId: string, status: LocalAgentRun['status']) { this.runs.get(runId)!.status = status }
  async retryAgentRun(_originalRunId: string, run: LocalAgentRun) { this.runs.set(run.id, run) }
}

const input: RunInput = runInputSchema.parse({
  version: 1, runtime: 'pi-durable', runId: 'long-run', executionMode: 'local', outlineId: 'outline',
  source: { nodeId: 'source', text: 'Research.' }, target: { parentId: 'source' },
  baseRevision: 0, configurationRevision: 1, credentialRef: 'local-openai',
  agent: { id: 'agent', name: 'Agent', description: '', systemPrompt: 'Work.', modelId: 'gpt-5', toolIds: [] },
  skill: { id: 'research', label: 'research', description: '', systemPrompt: 'Work.', agentId: 'agent', requiredToolIds: [] },
  effectiveToolIds: [], prompt: 'Research.', context: [], thread: { callId: 'long-run', turn: 1 },
})
const result: LocalRunResult = { version: 1, nodes: [{ type: 'text', text: 'Done' }], sources: [] }

/** Like the Pi runner: counts from one in every attempt and reports without waiting for each write. */
function reporting(count: number, prefix: string): LocalRuntimeRunner {
  return async (_input, options) => {
    const writes: Promise<void>[] = []
    for (let sequence = 1; sequence <= count; sequence += 1) {
      writes.push(options.onActivity({ id: `${prefix}-${sequence}`, sequence, phase: 'complete', kind: 'tool', label: `Step ${sequence}` }))
    }
    await Promise.all(writes)
    return result
  }
}

describe('run activity log', () => {
  it('records and reads back a run with more than 200 activity events completely and in order', async () => {
    const store = new MemoryRunStore()
    const delivered: ActivityEvent[] = []
    const executor = new LocalAgentExecutor(store, reporting(450, 'first'), () => '2026-11-11T10:00:00.000Z')
    const handle = await executor.invoke(input, { onActivity: (event) => { delivered.push(event) } })
    await handle.completion

    expect(450).toBeGreaterThan(RUN_ACTIVITY_PAGE_SIZE)
    expect(await store.agentActivityAfter('long-run', 0, 1_000)).toHaveLength(200)
    const recorded = await readRunActivity(store, 'long-run')
    expect(recorded).toHaveLength(450)
    expect(recorded.map((record) => record.sequence)).toEqual(Array.from({ length: 450 }, (_unused, index) => index + 1))
    expect(recorded.map((record) => record.event.id)).toEqual(Array.from({ length: 450 }, (_unused, index) => `first-${index + 1}`))
    expect(recorded.every((record) => record.event.sequence === record.sequence)).toBe(true)
    expect(delivered.map((event) => event.sequence)).toEqual(recorded.map((record) => record.sequence))
    expect(await executor.activity('long-run')).toEqual(recorded)
    expect(await executor.activity('long-run', 440)).toHaveLength(10)
    expect(await lastRunActivitySequence(store, 'long-run')).toBe(450)
  })

  it('continues the sequence from the store when a restarted attempt counts from one again', async () => {
    const store = new MemoryRunStore()
    await (await new LocalAgentExecutor(store, reporting(230, 'first')).invoke(input)).completion
    // The desktop restarted: the run is queued again and a new executor resumes it.
    store.runs.get('long-run')!.status = 'queued'
    const delivered: ActivityEvent[] = []
    const resumed = await new LocalAgentExecutor(store, reporting(25, 'second')).resume(input, { onActivity: (event) => { delivered.push(event) } })
    await resumed.completion

    const recorded = await readRunActivity(store, 'long-run')
    expect(recorded).toHaveLength(255)
    expect(delivered.map((event) => event.sequence)).toEqual(Array.from({ length: 25 }, (_unused, index) => 231 + index))
    expect(recorded.slice(230).map((record) => [record.event.id, record.event.sequence])).toEqual(
      Array.from({ length: 25 }, (_unused, index) => [`second-${index + 1}`, 231 + index]),
    )
    expect(new Set(recorded.map((record) => record.event.sequence)).size).toBe(255)
  })

  it('numbers an appended event after everything recorded, beyond one page', async () => {
    const store = new MemoryRunStore()
    await (await new LocalAgentExecutor(store, reporting(201, 'first')).invoke(input)).completion
    const appended = await appendRunActivity(store, 'long-run', {
      id: 'result-long-run', callId: 'long-run', phase: 'complete', kind: 'output', label: 'Open result', nodeId: 'result', status: 'success',
    }, '2026-11-11T10:00:01.000Z')
    expect(appended.sequence).toBe(202)
    expect((await readRunActivity(store, 'long-run')).slice(-1)[0]).toEqual({
      runId: 'long-run', sequence: 202, event: appended, createdAt: '2026-11-11T10:00:01.000Z',
    })
  })

  it('starts at one for a run with no activity and stops on a store that does not advance', async () => {
    const store = new MemoryRunStore()
    expect(await lastRunActivitySequence(store, 'missing')).toBe(0)
    expect(await readRunActivity(store, 'missing')).toEqual([])
    const stuck = { agentActivityAfter: async () => [{ runId: 'run', sequence: 1, event: { id: 'a', sequence: 1, phase: 'complete' as const, kind: 'tool' as const, label: 'A' }, createdAt: '' }] }
    expect(await readRunActivity(stuck, 'run')).toHaveLength(1)
    expect(await lastRunActivitySequence(stuck, 'run')).toBe(1)
  })
})
