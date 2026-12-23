import type { Editor } from '@tiptap/core'
import { documentEditor } from '../editor/documentAccess'
import { clearSkillContext, showSkillContextError } from '../editor/contextPreview'
import type { ActivityReporter } from './activity'
import { runActivityLabel } from './activityCalls'
import { resolveAgentContext, resolveFollowUpContext, type ResolvedFollowUpContext } from './context'
import { isExtensionSkill, type AgentDefinition, type SkillDefinition } from './definitions'
import { runExtensionSkill, type ExtensionSkillDependencies, type ExtensionSkillRepository } from './extensionSkillStrategy'
import { runLocalSkill, type LocalSkillDependencies, type LocalSkillRepository, type LocalSkillSettings } from './localSkillStrategy'
import { createRunActivityEmitter } from './runActivityEmitter'
import { runServerSkill, type ServerRunStarter, type ServerSkillRepository } from './serverSkillStrategy'
import { errorDetail, reportAgentRunFailure, type CredentialVault, type ExtensionInventory, type McpInventory, type SkillRun } from './skillRunContext'
import type { SkillRunConversation, SkillRunSteering } from './skillRuns'

export interface SkillExecutionRequest {
  editor: Editor
  skillId: string
  invocationNodeId: string
  prompt: string
  steering?: SkillRunSteering
  conversation?: SkillRunConversation
}

export interface SkillExecutionObservers {
  onError: (message: string | null) => void
  onActivity?: ActivityReporter
  onContextError?: (message: string | null) => void
  onBeforeServerRun?: () => Promise<void>
  onAfterServerRun?: () => Promise<void>
}

export interface SkillExecutionHandle {
  runId: string
  /** Resolves after execution and placement settle; failures are reported through observers. */
  completion: Promise<void>
  cancel: () => void
}

export interface SkillExecutionSettings extends LocalSkillSettings {
  agents: readonly AgentDefinition[]
  skills: readonly SkillDefinition[]
}

export type SkillExecutionRepository = ExtensionSkillRepository & ServerSkillRepository & LocalSkillRepository

/** Everything execution needs from outside the agent layer, supplied by the composition root. */
export interface SkillExecutionEnvironment {
  /** A snapshot of the settings at the moment a skill is invoked. */
  settings(): SkillExecutionSettings
  extensions: ExtensionInventory
  mcp: McpInventory
  /** One repository per run. */
  createRepository(): SkillExecutionRepository
  credentialVault: CredentialVault
  serverRuns: ServerRunStarter
  createLocalRunner: LocalSkillDependencies['createRunner']
  createLocalExecutor: LocalSkillDependencies['createExecutor']
  extensionBridge?: ExtensionSkillDependencies['bridge']
  newRunId?: () => string
  /** Milliseconds, for activity durations. */
  now?: () => number
}

interface Execution {
  runId: string
  controller: AbortController
  registerCancellation: (cancel: (() => void) | null) => void
}

/** Desktop application boundary shared by slash commands and conversation replies.
 * Backend runs submit intent only: the backend resolves its own context and authority.
 */
export function createSkillExecution(environment: SkillExecutionEnvironment) {
  function execute(request: SkillExecutionRequest, observers: SkillExecutionObservers): SkillExecutionHandle {
    const runId = (environment.newRunId ?? (() => crypto.randomUUID()))()
    const controller = new AbortController()
    let cancelExecution: (() => void) | null = null
    const registerCancellation = (cancel: (() => void) | null) => {
      cancelExecution = cancel
      if (controller.signal.aborted) cancel?.()
    }
    const completion = executeInvocation(request, observers, { runId, controller, registerCancellation })
      .catch((error: unknown) => {
        if (controller.signal.aborted) {
          observers.onError(null)
          return
        }
        const detail = errorDetail(error)
        observers.onError(detail)
        observers.onContextError?.(detail)
        if (!request.editor.isDestroyed) showSkillContextError(request.editor, request.invocationNodeId, detail)
      }).finally(() => { cancelExecution = null })
    return {
      runId,
      completion,
      cancel: () => {
        controller.abort(new DOMException('Skill cancelled by the user.', 'AbortError'))
        cancelExecution?.()
      },
    }
  }

  /** Chooses the strategy for one invocation and hands it its dependencies. */
  async function executeInvocation(
    request: SkillExecutionRequest,
    observers: SkillExecutionObservers,
    execution: Execution,
  ): Promise<void> {
    const { prompt, invocationNodeId, steering, conversation } = request
    const origin = request.editor
    const editor = documentEditor(origin)
    const { onError, onActivity, onContextError } = observers
    const { runId, controller, registerCancellation } = execution
    if (editor.isDestroyed) throw new Error('The outline is no longer open.')
    const settings = environment.settings()
    const skill = settings.skills.find((candidate) => candidate.id === request.skillId)
    if (!skill) throw new Error('The selected skill no longer exists.')
    const run = (label: string, timeFailures: boolean): SkillRun => ({
      runId, editor, origin, invocationNodeId, prompt, signal: controller.signal, registerCancellation,
      // One call id per run keeps every event of this invocation in a single sidebar group.
      activity: createRunActivityEmitter({
        report: onActivity, callId: runId, label, nodeId: invocationNodeId, timeFailures,
        ...(environment.now ? { now: environment.now } : {}),
      }),
      onError, onContextError,
    })
    if (isExtensionSkill(skill)) {
      return runExtensionSkill({ ...run(runActivityLabel(skill.label, prompt), false), skill }, {
        repository: environment.createRepository(),
        extensions: environment.extensions,
        credentialVault: environment.credentialVault,
        ...(environment.extensionBridge ? { bridge: environment.extensionBridge } : {}),
      })
    }
    const agent = settings.agents.find((candidate) => candidate.id === skill.agentId)
    if (!agent) {
      onError(`The agent assigned to /${skill.label} no longer exists.`)
      return
    }
    onError(null)
    // A reply resumes the call's conversation; its outline changes only if it ends with a revision.
    const followUp = Boolean(conversation && conversation.turn > 1)
    const contextSnapshot = followUp ? null : resolveAgentContext(editor.state.doc, invocationNodeId)
    const repository = environment.createRepository()
    const agentRun = { ...run(runActivityLabel(skill.label, steering?.basePrompt ?? prompt), true), skill, steering, conversation, followUp }
    // A reply joins its call's thread at once, before the run is admitted.
    agentRun.activity.start({
      ...(prompt ? { detail: steering?.basePrompt ?? prompt } : {}),
      ...(steering ? { note: steering.note } : {}),
      ...(followUp && conversation ? { thread: { callId: conversation.callId, turn: conversation.turn } } : {}),
    })
    const completion = (async () => {
      let followUpContext: ResolvedFollowUpContext | null
      let mode: 'local' | 'server'
      try {
        followUpContext = followUp ? resolveFollowUpContext(editor.state.doc, invocationNodeId) : null
        mode = await repository.storageMode()
        controller.signal.throwIfAborted()
      } catch (error) {
        reportAgentRunFailure(agentRun, error, { followUp, detail: errorDetail(error) })
        return
      }
      const context = followUpContext?.context ?? contextSnapshot!
      if (mode === 'server') {
        return runServerSkill(agentRun, {
          repository,
          serverRuns: environment.serverRuns,
          onActivity,
          onBeforeServerRun: observers.onBeforeServerRun,
          onAfterServerRun: observers.onAfterServerRun,
        })
      }
      return runLocalSkill({ ...agentRun, agent, context, followUpContext }, {
        settings,
        repository,
        extensions: environment.extensions,
        mcp: environment.mcp,
        credentialVault: environment.credentialVault,
        createRunner: environment.createLocalRunner,
        createExecutor: environment.createLocalExecutor,
      })
    })()
    clearSkillContext(origin)
    onContextError?.(null)
    return completion
  }

  return { execute }
}
