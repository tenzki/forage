// Starts and cancels skill runs for every surface: the slash menu, the reader's
// Summarize and activity-panel replies. A surface calls `start` directly; no
// mounted component has to relay the request.

import type { Editor } from '@tiptap/core'
import type { ActivityReporter } from './activity'
import type { SkillExecutionHandle, SkillExecutionObservers, SkillExecutionRequest } from './skillExecutionService'
import type { SkillRunConversation, SkillRunSteering } from './skillRuns'

export interface SkillRunRequest {
  skillId: string
  invocationNodeId: string
  prompt: string
  /** The editor the invocation was made in. Defaults to the active outline editor. */
  editor?: Editor
  /** Marks a follow-up iteration: the call keeps its label and records the note. */
  steering?: SkillRunSteering
  /** Continues a call's stored agent conversation instead of starting a new call. */
  conversation?: SkillRunConversation
}

export type SkillRunEvent =
  /** Sent before execution touches the document, so a surface can settle its own state first. */
  | { type: 'starting'; request: SkillRunRequest; editor: Editor }
  | { type: 'started'; runId: string; request: SkillRunRequest }
  | { type: 'context-error'; invocationNodeId: string; message: string | null }
  | { type: 'settled'; runId: string }

export interface SkillRunControllerDependencies {
  execute(request: SkillExecutionRequest, observers: SkillExecutionObservers): SkillExecutionHandle
  /** The editor for a request that names none, or null when no outline is open. */
  activeEditor(): Editor | null
  onError(message: string | null): void
  onActivity?: ActivityReporter
  onBeforeServerRun?: () => Promise<void>
  onAfterServerRun?: () => Promise<void>
}

export class SkillRunController {
  private readonly cancellations = new Map<string, () => void>()
  private readonly listeners = new Set<(event: SkillRunEvent) => void>()

  constructor(private readonly dependencies: SkillRunControllerDependencies) {}

  /** Start a run. Returns its identifier, or null when there is no editor to run in. */
  start(request: SkillRunRequest): string | null {
    const editor = request.editor ?? this.dependencies.activeEditor()
    if (!editor) return null
    const { skillId, invocationNodeId, prompt, steering, conversation } = request
    const { onError, onActivity, onBeforeServerRun, onAfterServerRun } = this.dependencies
    this.emit({ type: 'starting', request, editor })
    const handle = this.dependencies.execute({ editor, skillId, invocationNodeId, prompt, steering, conversation }, {
      onError: (message) => onError(message),
      ...(onActivity ? { onActivity: (event) => onActivity(event) } : {}),
      onContextError: (message) => this.emit({ type: 'context-error', invocationNodeId, message }),
      ...(onBeforeServerRun ? { onBeforeServerRun: () => onBeforeServerRun() } : {}),
      ...(onAfterServerRun ? { onAfterServerRun: () => onAfterServerRun() } : {}),
    })
    this.cancellations.set(handle.runId, handle.cancel)
    this.emit({ type: 'started', runId: handle.runId, request })
    void handle.completion.finally(() => {
      if (this.cancellations.get(handle.runId) === handle.cancel) this.cancellations.delete(handle.runId)
      this.emit({ type: 'settled', runId: handle.runId })
    })
    return handle.runId
  }

  /**
   * Make a run this controller did not start cancellable through it, such as a
   * run recovered after a restart. Pass null once that run can no longer be cancelled.
   */
  adopt(runId: string, cancel: (() => void) | null): void {
    if (cancel) this.cancellations.set(runId, cancel)
    else this.cancellations.delete(runId)
  }

  canCancel(runId: string): boolean {
    return this.cancellations.has(runId)
  }

  /** Cancel a run. Returns false when the run is unknown or already settled. */
  cancel(runId: string): boolean {
    const cancel = this.cancellations.get(runId)
    if (!cancel) return false
    cancel()
    return true
  }

  subscribe(listener: (event: SkillRunEvent) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private emit(event: SkillRunEvent): void {
    for (const listener of [...this.listeners]) listener(event)
  }
}
