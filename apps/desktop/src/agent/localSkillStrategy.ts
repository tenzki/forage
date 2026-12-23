import { getProviderModels } from '@forage/pi-runtime/provider-catalog'
import {
  createLocalExtensionSnapshotFromCatalog,
  isLocalAnswerResult,
  resolveEffectiveToolIds,
  selectMcpSnapshot,
  type ExtensionSkillDefinition,
  type ModelProvider,
  type RunInput,
} from '@forage/agent-contracts'
import { setAgentActivity } from '../editor/outlinerUi'
import type { CodexOAuthCredential } from './codexAuth'
import type { ResolvedAgentContext, ResolvedFollowUpContext } from './context'
import type { AgentDefinition, SkillDefinition } from './definitions'
import { commitStructuredAgentResultInto, insertAiChildUnder, removeAiList, replaceAiOutput, writeAiText } from './insertIntoEditor'
import { resolveExtensionSecretValues, resolveLocalCredential, type LocalCredentialMetadata } from './localCredentials'
import type { AgentExecutionHandle, AgentInvocationOptions, LocalRunRepository, LocalRuntimeRunner } from './localExecutor'
import { buildOutlineSnapshot } from './outlineSnapshot'
import type { PiLocalRunnerDependencies } from './piLocalRunner'
import { appendRunActivity } from './runActivityLog'
import { normalizeCustomToolReferences } from './runtimeToolReferences'
import { recordReplacedOutput, type SkillRunConversation, type SkillRunSteering } from './skillRuns'
import { errorDetail, reportAgentRunFailure, type CredentialVault, type ExtensionInventory, type McpInventory, type SkillRun } from './skillRunContext'
import { BUILTIN_TOOL_OPTIONS, type CustomHttpToolConfig } from './tools'

/** The settings a local run is admitted with, read once when the skill is invoked. */
export interface LocalSkillSettings {
  localCompute: { provider: ModelProvider; modelId: string; credentialRef: string }
  localCredentials: readonly LocalCredentialMetadata[]
  enabledToolIds: readonly string[]
  customTools: readonly CustomHttpToolConfig[]
  setOAuthCredential: (credential: CodexOAuthCredential | null) => Promise<void>
}

export interface LocalSkillRepository extends LocalRunRepository {
  identity(): Promise<{ outlineId: string }>
}

export interface LocalSkillDependencies {
  settings: LocalSkillSettings
  repository: LocalSkillRepository
  extensions: ExtensionInventory
  mcp: McpInventory
  credentialVault: CredentialVault
  createRunner: (dependencies: PiLocalRunnerDependencies) => LocalRuntimeRunner
  createExecutor: (repository: LocalRunRepository, runner: LocalRuntimeRunner) => {
    invoke(input: RunInput, options?: AgentInvocationOptions): Promise<AgentExecutionHandle>
  }
  now?: () => string
}

/**
 * Run a skill on this device with the Pi runtime: admit an immutable input, stream
 * into a live bullet (or the call's thread, for a reply) and place the result on
 * stable ids. Failures are reported through the run's observers.
 */
export function runLocalSkill(
  run: SkillRun & {
    skill: Exclude<SkillDefinition, ExtensionSkillDefinition>
    agent: AgentDefinition
    steering?: SkillRunSteering
    conversation?: SkillRunConversation
    followUp: boolean
    context: ResolvedAgentContext
    followUpContext: ResolvedFollowUpContext | null
  },
  dependencies: LocalSkillDependencies,
): Promise<void> {
  const { runId, skill, agent, prompt, editor, invocationNodeId, signal, activity, steering, conversation, followUp, context, followUpContext } = run
  const { settings, repository, extensions, mcp, credentialVault } = dependencies
  const { localCompute, localCredentials, enabledToolIds, customTools } = settings
  const { provider, modelId } = localCompute
  const now = dependencies.now ?? (() => new Date().toISOString())
  const admitted = extensions.snapshot()
  let localOutputNodeId: string | null = null
  return (async () => {
    const credential = localCredentials.find((candidate) => candidate.id === localCompute.credentialRef && candidate.provider === provider && candidate.status === 'connected')
    if (!credential) throw new Error('The selected local provider requires authentication. Open Connection settings to repair it.')
    if (!getProviderModels(provider).some((model) => model.id === modelId)) throw new Error('The selected local model is unavailable. Choose a model in Connection settings.')
    const identity = await repository.identity()
    if (!admitted.catalog || !admitted.configuration) await extensions.refresh()
    const currentExtensions = extensions.snapshot()
    if (!currentExtensions.catalog || !currentExtensions.configuration) {
      throw new Error('Local extension inventory is unavailable; open Extensions settings and retry.')
    }
    const extensionTools = extensions.toolOptions(currentExtensions.catalog)
    if (!mcp.loaded()) await mcp.load()
    const mcpConnections = mcp.connections()
    const mcpTools = mcp.toolOptions(mcpConnections)
    const effectiveToolIds = resolveEffectiveToolIds({
      agentToolIds: agent.toolIds, requiredToolIds: skill.requiredToolIds,
      globallyEnabledToolIds: [...enabledToolIds], policyAllowedToolIds: agent.toolIds,
      executorSupportedToolIds: [
        ...BUILTIN_TOOL_OPTIONS.map((tool) => tool.id),
        ...customTools.map((tool) => tool.id),
        ...extensionTools.filter((tool) => tool.available).map((tool) => tool.id),
        ...mcpTools.filter((tool) => tool.available).map((tool) => tool.id),
      ],
    })
    const localExtensionSnapshot = createLocalExtensionSnapshotFromCatalog(
      currentExtensions.catalog,
      currentExtensions.configuration.revision,
      effectiveToolIds,
    )
    const runtimeTools = normalizeCustomToolReferences(customTools, [
      ...BUILTIN_TOOL_OPTIONS.map((tool) => tool.id),
      ...extensionTools.map((tool) => tool.id),
      ...mcpTools.map((tool) => tool.id),
    ])
    const runtimeEffectiveToolIds = runtimeTools.normalizeToolIds(effectiveToolIds)
    const thread = conversation
      ? { callId: conversation.callId, turn: conversation.turn }
      : { callId: runId, turn: 1 }
    const input: RunInput = {
      version: 1, runtime: 'pi-durable', runId, executionMode: 'local', outlineId: identity.outlineId,
      // A reply's prompt is the reply; its source text keeps the call's first prompt.
      source: { nodeId: invocationNodeId, text: followUp ? steering?.basePrompt ?? '' : prompt },
      target: { parentId: invocationNodeId },
      baseRevision: 0, configurationRevision: 0, credentialRef: credential.id,
      computeProfile: { version: 1, revision: 1, provider, modelId, credentialRef: credential.id },
      agent: { ...agent, modelId, toolIds: runtimeTools.normalizeToolIds(agent.toolIds) },
      skill: { ...skill, requiredToolIds: runtimeTools.normalizeToolIds(skill.requiredToolIds) },
      effectiveToolIds: runtimeEffectiveToolIds, prompt: prompt || skill.label, context: context.lines,
      customTools: runtimeTools.customTools.filter((tool) => runtimeEffectiveToolIds.includes(tool.id)),
      outlineSnapshot: JSON.stringify(buildOutlineSnapshot(editor.state.doc)),
      ...(localExtensionSnapshot ? { localExtensionSnapshot } : {}),
      mcpSnapshot: selectMcpSnapshot(mcpConnections, effectiveToolIds),
      thread,
      ...(followUpContext ? { invocationOutline: followUpContext.invocationOutline } : {}),
    }
    activity.start({ thread })
    const runner = dependencies.createRunner({
      resolveMcpConnections: (snapshot) => mcp.resolve(snapshot),
      resolveCredential: async (reference) => {
        if (reference !== credential.id) throw new Error('The local credential reference changed before execution.')
        const auth = await resolveLocalCredential(credential, credentialVault)
        return { ...auth, modelId, onCredentialRefresh: settings.setOAuthCredential }
      },
      resolveExtensionSecrets: async (snapshot) => {
        const configuration = extensions.snapshot().configuration
        if (!configuration) throw new Error('Extension configuration is unavailable; refresh Extensions settings and retry.')
        return resolveExtensionSecretValues(snapshot, configuration, credentialVault)
      },
    })
    signal.throwIfAborted()
    if (!followUp) {
      localOutputNodeId = insertAiChildUnder(editor, invocationNodeId, `agent-output-${runId}`)
      if (!localOutputNodeId) throw new Error('Could not create live agent output.')
      setAgentActivity(editor, localOutputNodeId, ['Thinking…'])
    }
    let streamedText = ''
    const handle = await dependencies.createExecutor(repository, runner).invoke(input, {
      onActivity: (event) => activity.runtime(event),
      onDelta: (nextText) => {
        // A reply streams into the call's thread until its outcome is known.
        if (followUp) {
          activity.start({ answer: nextText })
          return
        }
        if (!localOutputNodeId) return
        setAgentActivity(editor, localOutputNodeId, [])
        writeAiText(editor, localOutputNodeId, nextText, streamedText)
        streamedText = nextText
      },
    })
    run.registerCancellation(() => void handle.cancel())
    const result = await handle.completion.finally(() => run.registerCancellation(null))
    if (isLocalAnswerResult(result)) {
      activity.complete({ answer: result.text })
      return
    }
    let resultNodeId: string | undefined
    if (followUp) {
      // The revision replaces the previous agent output in one undoable step.
      const { nodeIds, replaced } = replaceAiOutput(editor, invocationNodeId, runId, result)
      if (conversation?.replacesRunId) recordReplacedOutput(conversation.replacesRunId, replaced)
      resultNodeId = nodeIds[0]
    } else {
      setAgentActivity(editor, localOutputNodeId!, null)
      ;[resultNodeId] = commitStructuredAgentResultInto(
        editor,
        invocationNodeId,
        localOutputNodeId!,
        skill.label,
        result,
        runId,
      )
      localOutputNodeId = null
    }
    if (resultNodeId) {
      // Persist a pointer to the bullets the agent wrote so the sidebar can still open
      // them after a restart, numbered after everything the run already recorded.
      activity.runtime(await appendRunActivity(repository, runId, {
        id: `result-${runId}`,
        callId: runId,
        phase: 'complete',
        kind: 'output',
        label: 'Open result',
        nodeId: resultNodeId,
        status: 'success',
      }, now()))
    }
    activity.complete(followUp ? { answer: '' } : {})
  })().catch((error: unknown) => {
    if (localOutputNodeId) {
      setAgentActivity(editor, localOutputNodeId, null)
      removeAiList(editor, localOutputNodeId)
    }
    reportAgentRunFailure(run, error, { followUp, detail: errorDetail(error) })
  })
}
