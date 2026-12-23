import { afterEach, describe, expect, it, vi } from 'vitest'
import { Editor } from '@tiptap/core'
import StarterKit from '@tiptap/starter-kit'
import { BulletAttributes } from '../editor/extensions'
import type { ActivityEvent } from './activity'
import type { SkillDefinition } from './definitions'
import { createRunActivityEmitter } from './runActivityEmitter'
import type { ManagedServerRun } from './serverRunManager'
import { runServerSkill, type ServerSkillDependencies } from './serverSkillStrategy'

type Completed = Awaited<ManagedServerRun['completion']>

const skill: SkillDefinition = { id: 'ask', label: 'ask', description: '', execution: 'llm', agentId: 'agent', systemPrompt: 'Answer.', requiredToolIds: [] }

function completed(overrides: Partial<Completed> = {}): Completed {
  return {
    id: 'server-run', outlineId: 'outline', trigger: 'manual', status: 'completed',
    skillId: 'ask', policyId: null, configurationRevision: 1, attemptCount: 1,
    admittedAt: '2026-09-27T10:00:00.000Z', updatedAt: '2026-09-27T10:00:01.000Z',
    retryOfRunId: null, error: null, result: null, placementError: null,
    callId: 'run', turn: 1, sourceNodeId: 'invocation', prompt: 'Why?', answer: null,
    ...overrides,
  } as Completed
}

describe('server skill strategy', () => {
  let editor: Editor
  afterEach(() => editor?.destroy())

  function fixture(options: { completion?: Promise<Completed>; followUp?: boolean; connection?: { outlineId: string } | null } = {}) {
    editor = new Editor({
      element: document.createElement('div'),
      extensions: [StarterKit.configure({ trailingNode: false }), BulletAttributes],
      content: { type: 'doc', content: [{ type: 'bulletList', content: [{ type: 'listItem', attrs: { nodeId: 'invocation' }, content: [{ type: 'paragraph', content: [{ type: 'text', text: '/ask Why?' }] }] }] }] },
    })
    const events: ActivityEvent[] = []
    const times = [1_000, 1_600]
    const cancel = vi.fn(async () => undefined)
    const order: string[] = []
    const dependencies = {
      repository: {
        serverConnection: vi.fn(async () => options.connection === undefined ? { outlineId: 'outline' } : options.connection),
        syncState: vi.fn(async () => ({ lastPulledRevision: 8 })),
      },
      serverRuns: {
        invoke: vi.fn(async (): Promise<ManagedServerRun> => {
          order.push('invoke')
          return { runId: 'server-run', cancel, completion: options.completion ?? Promise.resolve(completed()) }
        }),
      },
      onActivity: (event: ActivityEvent) => { events.push(event) },
      onBeforeServerRun: vi.fn(async () => { order.push('before') }),
      onAfterServerRun: vi.fn(async () => { order.push('after') }),
    } satisfies ServerSkillDependencies
    const controller = new AbortController()
    const run = {
      runId: 'run', editor, origin: editor, invocationNodeId: 'invocation', prompt: 'Why?', signal: controller.signal,
      registerCancellation: vi.fn(),
      activity: createRunActivityEmitter({
        report: dependencies.onActivity, callId: 'run', label: 'Run /ask Why?', nodeId: 'invocation', timeFailures: true,
        now: () => times.shift() ?? 9_999,
      }),
      onError: vi.fn(), onContextError: vi.fn(),
      skill, followUp: options.followUp ?? false,
      ...(options.followUp ? { conversation: { callId: 'first-run', turn: 2 }, steering: { basePrompt: 'Why?', note: 'shorter', iteration: 2 } } : {}),
    }
    return { run, dependencies, events, controller, cancel, order }
  }

  it('pushes edits, submits intent at the acknowledged revision and pulls the committed result', async () => {
    const f = fixture()
    await runServerSkill(f.run, f.dependencies)

    expect(f.order).toEqual(['before', 'invoke', 'after'])
    expect(f.dependencies.repository.syncState).toHaveBeenCalledWith('outline')
    expect(f.dependencies.serverRuns.invoke).toHaveBeenCalledWith({
      version: 2, invocationId: 'run', sourceNodeId: 'invocation', skillId: 'ask', prompt: 'Why?', acknowledgedOutlineRevision: 8,
    }, f.dependencies.onActivity, { label: 'Run /ask Why?' })
    expect(f.events).toEqual([
      { id: 'run', phase: 'complete', kind: 'skill', label: 'Run /ask Why?', nodeId: 'invocation', durationMs: 600 },
    ])
    expect(f.run.onError).not.toHaveBeenCalled()
    // The executor's cancellation is offered while the run is observed, then withdrawn.
    expect(f.run.registerCancellation.mock.calls.map(([cancel]) => typeof cancel)).toEqual(['function', 'object'])
    f.run.registerCancellation.mock.calls[0]![0]()
    expect(f.cancel).toHaveBeenCalledOnce()
  })

  it('resumes a call for a reply and reports its inline answer without pulling the outline', async () => {
    const f = fixture({ followUp: true, completion: Promise.resolve(completed({ answer: 'Because.' })) })
    await runServerSkill(f.run, f.dependencies)

    expect(f.dependencies.serverRuns.invoke).toHaveBeenCalledWith(
      expect.objectContaining({ conversation: { callId: 'first-run', turn: 2 } }),
      f.dependencies.onActivity,
      { label: 'Run /ask Why?', note: 'shorter' },
    )
    expect(f.dependencies.onAfterServerRun).not.toHaveBeenCalled()
    expect(f.events).toEqual([expect.objectContaining({ id: 'run', phase: 'complete', answer: 'Because.', durationMs: 600 })])
  })

  it('reports a result whose destination was removed and still completes the call', async () => {
    const f = fixture({ completion: Promise.resolve(completed({ status: 'completed_unplaced' })) })
    await runServerSkill(f.run, f.dependencies)

    expect(f.dependencies.onAfterServerRun).not.toHaveBeenCalled()
    expect(f.events).toEqual([
      {
        id: 'placement-run', callId: 'run', phase: 'error', kind: 'output', label: 'Result needs a destination',
        detail: 'The bullet this run wrote to was removed. The output is kept on the server.', nodeId: 'invocation',
      },
      expect.objectContaining({ id: 'run', phase: 'complete' }),
    ])
  })

  it('reports a failed run with the server message and a cleared reply answer', async () => {
    const f = fixture({ followUp: true, completion: Promise.resolve(completed({ status: 'failed', error: { code: 'timeout', message: 'Model refused.', retryable: false } })) })
    await runServerSkill(f.run, f.dependencies)

    expect(f.events).toEqual([
      { id: 'run', phase: 'error', kind: 'skill', label: 'Run /ask Why?', nodeId: 'invocation', detail: 'Model refused.', durationMs: 600, answer: '' },
    ])
    expect(f.run.onError).toHaveBeenLastCalledWith('Model refused.')
    expect(f.run.onContextError).toHaveBeenLastCalledWith('Model refused.')
  })

  it.each(['cancelled', 'interrupted'] as const)('reports a %s run as cancelled without an error', async (status) => {
    const f = fixture({ completion: Promise.resolve(completed({ status })) })
    await runServerSkill(f.run, f.dependencies)

    expect(f.events).toEqual([{ id: 'run', phase: 'cancelled', kind: 'skill', label: 'Run /ask Why?', nodeId: 'invocation', durationMs: 600 }])
    expect(f.run.onError).toHaveBeenLastCalledWith(null)
    expect(f.run.onContextError).not.toHaveBeenCalled()
  })

  it('does not submit when server mode is not configured or the run was cancelled first', async () => {
    const unconfigured = fixture({ connection: null })
    await runServerSkill(unconfigured.run, unconfigured.dependencies)
    expect(unconfigured.dependencies.serverRuns.invoke).not.toHaveBeenCalled()
    expect(unconfigured.run.onError).toHaveBeenLastCalledWith('Server mode is not configured.')
    editor.destroy()

    const cancelled = fixture()
    cancelled.controller.abort(new DOMException('Skill cancelled by the user.', 'AbortError'))
    await runServerSkill(cancelled.run, cancelled.dependencies)
    expect(cancelled.dependencies.serverRuns.invoke).not.toHaveBeenCalled()
    expect(cancelled.events).toEqual([expect.objectContaining({ id: 'run', phase: 'cancelled' })])
    expect(cancelled.run.onError).toHaveBeenLastCalledWith(null)
  })
})
