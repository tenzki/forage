import type { SkillDefinition } from './definitions'
import type { ActivityReporter } from './activity'
import { serverCallErrorMessage, serverRunFailureMessage } from './serverCallErrors'
import type { ManagedServerRun, ServerRunPresentation } from './serverRunManager'
import type { ServerInvocationIntent } from './serverExecutor'
import type { SkillRunConversation, SkillRunSteering } from './skillRuns'
import { reportAgentRunFailure, type SkillRun } from './skillRunContext'

export interface ServerSkillRepository {
  serverConnection(): Promise<{ outlineId: string } | null>
  syncState(outlineId: string): Promise<{ lastPulledRevision: number }>
}

export interface ServerRunStarter {
  invoke(
    intent: ServerInvocationIntent,
    onActivity?: ActivityReporter,
    presentation?: ServerRunPresentation,
  ): Promise<ManagedServerRun>
}

export interface ServerSkillDependencies {
  repository: ServerSkillRepository
  serverRuns: ServerRunStarter
  /** Receives the events the server reports for the run. */
  onActivity?: ActivityReporter
  /** Lets the caller push pending edits before the server reads the outline. */
  onBeforeServerRun?: () => Promise<void>
  /** Lets the caller pull the outline event the server committed. */
  onAfterServerRun?: () => Promise<void>
}

/**
 * Submit the invocation to the backend as intent only: the server resolves its own
 * context, credentials and tools. Failures are reported through the run's observers.
 */
export function runServerSkill(
  run: SkillRun & {
    skill: SkillDefinition
    steering?: SkillRunSteering
    conversation?: SkillRunConversation
    followUp: boolean
  },
  dependencies: ServerSkillDependencies,
): Promise<void> {
  const { runId, skill, prompt, invocationNodeId, signal, activity, steering, conversation, followUp } = run
  const { repository, serverRuns } = dependencies
  return (async () => {
    await dependencies.onBeforeServerRun?.()
    const connection = await repository.serverConnection()
    if (!connection) throw new Error('Server mode is not configured.')
    const sync = await repository.syncState(connection.outlineId)
    // A reply resumes the server call; the server resolves its context. A call
    // whose first turn never completed has nothing to resume and starts over.
    signal.throwIfAborted()
    const handle = await serverRuns.invoke({
      version: 2, invocationId: runId, sourceNodeId: invocationNodeId,
      skillId: skill.id, prompt: prompt || skill.label,
      acknowledgedOutlineRevision: sync.lastPulledRevision,
      ...(followUp && conversation ? { conversation: { callId: conversation.callId, turn: conversation.turn } } : {}),
    }, dependencies.onActivity, { label: activity.label, ...(steering ? { note: steering.note } : {}) })
    run.registerCancellation(() => void handle.cancel())
    const completed = await handle.completion.finally(() => run.registerCancellation(null))
    if (completed.status === 'failed') throw new Error(serverRunFailureMessage(completed))
    if (completed.status === 'cancelled' || completed.status === 'interrupted') {
      throw new DOMException('The server run was cancelled.', 'AbortError')
    }
    if (completed.status === 'completed_unplaced') {
      activity.placement({
        phase: 'error',
        label: 'Result needs a destination',
        detail: 'The bullet this run wrote to was removed. The output is kept on the server.',
        nodeId: invocationNodeId,
      })
    } else if (!completed.answer) {
      // The server committed the result, or the revision replacing the previous
      // version, as one outline event; pull it now.
      await dependencies.onAfterServerRun?.()
    }
    activity.complete(completed.answer ? { answer: completed.answer } : {})
  })().catch((error: unknown) => {
    reportAgentRunFailure(run, error, { followUp, detail: serverCallErrorMessage(error, followUp) })
  })
}
