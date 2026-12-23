// Skill-run dispatch and cancellation with no component rendered: nothing here
// mounts a slash menu, so every run starts through the controller alone.

import { describe, expect, it, vi } from 'vitest'
import type { Editor } from '@tiptap/core'
import { SkillRunController, type SkillRunEvent } from './SkillRunController'
import type { SkillExecutionObservers, SkillExecutionRequest } from './skillExecutionService'

function harness(options: { editor?: Editor | null } = {}) {
  const editor = options.editor === undefined ? ({ id: 'active' } as unknown as Editor) : options.editor
  const executions: Array<{
    request: SkillExecutionRequest
    observers: SkillExecutionObservers
    cancel: ReturnType<typeof vi.fn>
    settle: () => void
  }> = []
  const onError = vi.fn()
  const onActivity = vi.fn()
  const onBeforeServerRun = vi.fn(async () => undefined)
  const onAfterServerRun = vi.fn(async () => undefined)
  const controller = new SkillRunController({
    execute: (request, observers) => {
      let settle!: () => void
      const completion = new Promise<void>((resolve) => { settle = resolve })
      const cancel = vi.fn()
      executions.push({ request, observers, cancel, settle })
      return { runId: `run-${executions.length}`, completion, cancel }
    },
    activeEditor: () => editor,
    onError, onActivity, onBeforeServerRun, onAfterServerRun,
  })
  const events: SkillRunEvent[] = []
  controller.subscribe((event) => events.push(event))
  return { controller, executions, events, editor, onError, onActivity, onBeforeServerRun, onAfterServerRun }
}

describe('SkillRunController', () => {
  it('starts a run requested by skill identifier while no slash menu is mounted', () => {
    const { controller, executions, editor } = harness()

    const runId = controller.start({ skillId: 'summarize', invocationNodeId: 'node-1', prompt: 'Summarize this' })

    expect(runId).toBe('run-1')
    expect(executions).toHaveLength(1)
    expect(executions[0]!.request).toEqual({
      editor, skillId: 'summarize', invocationNodeId: 'node-1', prompt: 'Summarize this',
      steering: undefined, conversation: undefined,
    })
  })

  it('runs in the editor a request names and passes steering and conversation through', () => {
    const { controller, executions } = harness()
    const own = { id: 'pane' } as unknown as Editor
    const steering = { note: 'shorter', basePrompt: 'Summarize', iteration: 2 }
    const conversation = { callId: 'call-1', turn: 2 }

    controller.start({ skillId: 'ask', invocationNodeId: 'node-1', prompt: 'shorter', editor: own, steering, conversation })

    expect(executions[0]!.request).toMatchObject({ editor: own, steering, conversation })
  })

  it('does not start a run when no outline editor exists', () => {
    const { controller, executions, events } = harness({ editor: null })
    expect(controller.start({ skillId: 'ask', invocationNodeId: 'node-1', prompt: 'Why?' })).toBeNull()
    expect(executions).toEqual([])
    expect(events).toEqual([])
  })

  it('announces a run before execution, when it starts and when it settles', async () => {
    const { controller, executions, events } = harness()
    const seenAtStart: number[] = []
    controller.subscribe((event) => { if (event.type === 'starting') seenAtStart.push(executions.length) })

    const request = { skillId: 'ask', invocationNodeId: 'node-1', prompt: 'Why?' }
    controller.start(request)
    expect(seenAtStart).toEqual([0])
    expect(events.map((event) => event.type)).toEqual(['starting', 'started'])
    expect(events[1]).toEqual({ type: 'started', runId: 'run-1', request })

    executions[0]!.settle()
    await vi.waitFor(() => expect(events[events.length - 1]).toEqual({ type: 'settled', runId: 'run-1' }))
  })

  it('cancels a running run by identifier and forgets it once settled', async () => {
    const { controller, executions } = harness()
    controller.start({ skillId: 'ask', invocationNodeId: 'node-1', prompt: 'Why?' })
    controller.start({ skillId: 'ask', invocationNodeId: 'node-2', prompt: 'How?' })

    expect(controller.canCancel('run-2')).toBe(true)
    expect(controller.cancel('run-2')).toBe(true)
    expect(executions[1]!.cancel).toHaveBeenCalledOnce()
    expect(executions[0]!.cancel).not.toHaveBeenCalled()

    executions[1]!.settle()
    await vi.waitFor(() => expect(controller.canCancel('run-2')).toBe(false))
    expect(controller.cancel('run-2')).toBe(false)
    expect(controller.cancel('unknown')).toBe(false)
    expect(controller.canCancel('run-1')).toBe(true)
  })

  it('cancels an adopted run until it is released', () => {
    const { controller } = harness()
    const cancel = vi.fn()
    controller.adopt('recovered', cancel)
    expect(controller.cancel('recovered')).toBe(true)
    expect(cancel).toHaveBeenCalledOnce()
    controller.adopt('recovered', null)
    expect(controller.canCancel('recovered')).toBe(false)
  })

  it('forwards errors, activity and server hooks, and publishes context errors to subscribers', async () => {
    const { controller, executions, events, onError, onActivity, onBeforeServerRun, onAfterServerRun } = harness()
    controller.start({ skillId: 'ask', invocationNodeId: 'node-1', prompt: 'Why?' })
    const { observers } = executions[0]!

    observers.onError('failed')
    observers.onActivity?.({ id: 'a', phase: 'start', kind: 'command', label: '/ask' })
    await observers.onBeforeServerRun?.()
    await observers.onAfterServerRun?.()
    observers.onContextError?.('too much context')

    expect(onError).toHaveBeenCalledWith('failed')
    expect(onActivity).toHaveBeenCalledWith(expect.objectContaining({ id: 'a' }))
    expect(onBeforeServerRun).toHaveBeenCalledOnce()
    expect(onAfterServerRun).toHaveBeenCalledOnce()
    expect(events[events.length - 1]).toEqual({ type: 'context-error', invocationNodeId: 'node-1', message: 'too much context' })
  })

  it('stops notifying a listener after it unsubscribes', () => {
    const { controller } = harness()
    const listener = vi.fn()
    const unsubscribe = controller.subscribe(listener)
    unsubscribe()
    controller.start({ skillId: 'ask', invocationNodeId: 'node-1', prompt: 'Why?' })
    expect(listener).not.toHaveBeenCalled()
  })
})
