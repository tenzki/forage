import { randomUUID } from 'node:crypto'
import type { z } from 'zod'
import { canonicalJson, sha256Hex } from '@forage/domain'
import type { agentInvocationIntentSchema, agentRunAdmissionRequestSchema } from '@forage/protocol'
import {
  AgentRuntimeError, resolveEffectiveToolIds, selectMcpSnapshot,
  type LlmSkillDefinition, type McpConnection, type PortableAgentConfiguration, type RunInput,
} from '@forage/agent-contracts'
import { CONVERSATION_UNAVAILABLE_MESSAGE, type AgentRunRecord, type AgentStore } from '../agentStore.js'
import { DEFAULT_CONVERSATION_BUDGET_BYTES } from '../callConversations.js'
import { RepositoryError, hiddenResourceError } from '../errors.js'
import type { BoundPrincipal, OutlineSyncStore } from '../repository.js'
import type { ComputeReadiness } from './computeReadiness.js'

export type RunAdmissionBody = z.infer<typeof agentRunAdmissionRequestSchema> | z.infer<typeof agentInvocationIntentSchema>

export interface AgentAdmissionOptions {
  outline: Pick<OutlineSyncStore, 'currentRevision' | 'runAdmissionContext' | 'canonicalOutline'>
  agentStore: Pick<AgentStore, 'currentConfiguration' | 'getRun' | 'admitRun' | 'retry'>
  compute: ComputeReadiness
  supportedAgentToolIds?: string[]
  mcpInventory?: McpConnection[]
  agentMaxAttempts?: number
  workerAvailable?: boolean
  conversationBudgetBytes?: number
}

/** Turns a manual invocation or a retry into an immutable run snapshot and admits it. */
export class AgentAdmissionService {
  constructor(private readonly options: AgentAdmissionOptions) {}

  async requireConfiguration(outlineId: string): Promise<PortableAgentConfiguration> {
    const published = await this.options.agentStore.currentConfiguration(outlineId)
    if (!published) {
      throw new RepositoryError('configuration_unavailable', 'The portable agent configuration is unavailable.', 'provision_configuration')
    }
    return published.configuration
  }

  async admit(principal: BoundPrincipal, body: RunAdmissionBody, legacyInvocationId: string): Promise<AgentRunRecord> {
    if (this.options.workerAvailable === false) throw new RepositoryError('worker_unavailable', 'The agent worker is unavailable.', 'start_worker')
    const admission = await this.buildRunInput(principal, body, legacyInvocationId)
    return this.options.agentStore.admitRun({
      input: admission.input, ownerId: principal.ownerId, trigger: 'manual',
      triggerIdentity: `manual:${admission.invocationId}`, invocationId: admission.invocationId, intentHash: admission.intentHash,
      maxAttempts: this.maxAttempts,
      conversationBudgetBytes: this.options.conversationBudgetBytes ?? DEFAULT_CONVERSATION_BUDGET_BYTES,
    })
  }

  async retry(principal: BoundPrincipal, runId: string): Promise<AgentRunRecord> {
    const { outline, agentStore } = this.options
    const previous = await agentStore.getRun(principal.outlineId, runId)
    if (!previous) throw hiddenResourceError()
    const configuration = await this.requireConfiguration(principal.outlineId)
    serverExecutableSkill(configuration, previous.skillId)
    const compute = await this.options.compute.requireRunnable(principal)
    const context = await outline.runAdmissionContext(principal, previous.input.source.nodeId ?? '', previous.input.target.parentId)
    const retryRunId = `run_${randomUUID()}`
    const thread = previous.input.thread
    const input = this.inputFromConfiguration(configuration, {
      ...previous.input, computeProfile: compute.profile, runId: retryRunId, baseRevision: context.baseRevision,
      configurationRevision: configuration.revision, source: { ...previous.input.source, text: context.sourceText }, context: context.context,
      // A retried first run starts a new call; a retried reply is the same turn of its call.
      ...(thread ? {
        thread: thread.turn > 1 ? thread : { callId: retryRunId, turn: 1 },
        ...(thread.turn > 1 ? { invocationOutline: await this.invocationOutline(principal.outlineId, previous.input.target.parentId) } : {}),
      } : {}),
    }, previous.skillId, compute.profile.credentialRef, compute.profile.modelId)
    return agentStore.retry(principal.outlineId, runId, input, this.maxAttempts)
  }

  private get maxAttempts(): number {
    return this.options.agentMaxAttempts ?? 3
  }

  private async buildRunInput(
    principal: BoundPrincipal, body: RunAdmissionBody, legacyInvocationId: string,
  ): Promise<{ input: RunInput; invocationId: string; intentHash: string }> {
    const { outline, agentStore } = this.options
    const configuration = await this.requireConfiguration(principal.outlineId)
    const skill = serverExecutableSkill(configuration, body.skillId)
    const agent = skill ? configuration.agents.find((candidate) => candidate.id === skill.agentId) : undefined
    if (!skill || !agent) throw new RepositoryError('configuration_unavailable', 'The selected skill is unavailable.', 'open_agent_settings')
    const compute = await this.options.compute.requireRunnable(principal)
    const credentialRef = compute.profile.credentialRef
    const acknowledgedRevision = 'acknowledgedOutlineRevision' in body ? body.acknowledgedOutlineRevision : undefined
    const currentRevision = await outline.currentRevision(principal.outlineId)
    if (acknowledgedRevision !== undefined && currentRevision < acknowledgedRevision) {
      throw new RepositoryError('outline_not_synchronized', 'The server has not received the acknowledged outline revision.', 'synchronize_outline')
    }
    const conversation = 'conversation' in body ? body.conversation : undefined
    let targetParentId = 'targetParentId' in body ? body.targetParentId : body.sourceNodeId
    if (conversation) {
      // A reply continues the call's invocation: same bullet, same skill.
      const root = await agentStore.getRun(principal.outlineId, conversation.callId)
      if (!root || root.callId !== conversation.callId) throw new RepositoryError('conversation_unavailable', CONVERSATION_UNAVAILABLE_MESSAGE, 'run_again')
      if (root.skillId !== body.skillId || root.input.source.nodeId !== body.sourceNodeId) {
        throw new RepositoryError('conflict', 'A reply must continue the call it belongs to.')
      }
      targetParentId = root.input.target.parentId
    }
    const context = await outline.runAdmissionContext(principal, body.sourceNodeId, targetParentId)
    const resolvedAgent = { ...agent, modelId: compute.profile.modelId, credentialRef }
    const invocationId = 'invocationId' in body ? body.invocationId : `legacy-${legacyInvocationId}`
    const intentHash = await sha256Hex(canonicalJson({
      version: 2, invocationId, sourceNodeId: body.sourceNodeId, skillId: body.skillId,
      prompt: body.prompt, acknowledgedOutlineRevision: acknowledgedRevision ?? context.baseRevision,
      ...(conversation ? { conversation } : {}),
    }))
    const runId = `run_${randomUUID()}`
    const input = this.inputFromConfiguration(configuration, {
      version: 1, runtime: 'pi-durable', runId, executionMode: 'server', outlineId: principal.outlineId,
      source: { nodeId: body.sourceNodeId, text: context.sourceText }, target: { parentId: targetParentId },
      baseRevision: context.baseRevision, configurationRevision: configuration.revision, credentialRef,
      computeProfile: compute.profile,
      agent: resolvedAgent, skill, effectiveToolIds: [], prompt: body.prompt, context: context.context,
      customTools: configuration.customTools,
      // A manual run starts a call with its own ID; a reply is the next turn of that call.
      thread: conversation ?? { callId: runId, turn: 1 },
      ...(conversation ? { invocationOutline: await this.invocationOutline(principal.outlineId, targetParentId) } : {}),
    }, skill.id, credentialRef, compute.profile.modelId)
    input.target.parentId = targetParentId
    return { input, invocationId, intentHash }
  }

  /**
   * The invocation's current subtree for a reply, one line per bullet, marking what
   * server agents wrote. A first run excludes it; a reply sees its earlier results.
   */
  private async invocationOutline(outlineId: string, invocationNodeId: string): Promise<string[]> {
    const outline = await this.options.outline.canonicalOutline(outlineId)
    return outline.nodes()
      .filter((node) => node.ancestorIds.includes(invocationNodeId))
      .slice(0, 100)
      .map((node) => {
        const depth = node.ancestorIds.length - node.ancestorIds.indexOf(invocationNodeId) - 1
        const author = node.id.startsWith('note_run_') ? 'agent' : 'user'
        return `${'  '.repeat(depth)}- [${author}] ${node.text || '(empty)'}`.slice(0, 40_000)
      })
  }

  private inputFromConfiguration(
    configuration: PortableAgentConfiguration, base: RunInput, skillId: string, credentialRef: string, modelId?: string,
  ): RunInput {
    const skill = serverExecutableSkill(configuration, skillId)
    const agent = skill ? configuration.agents.find((candidate) => candidate.id === skill.agentId) : undefined
    if (!skill || !agent) throw new RepositoryError('conflict', 'The selected skill is unavailable in the current configuration.')
    let effectiveToolIds: string[]
    try {
      effectiveToolIds = resolveEffectiveToolIds({
        agentToolIds: agent.toolIds, requiredToolIds: skill.requiredToolIds,
        globallyEnabledToolIds: configuration.globallyEnabledToolIds,
        policyAllowedToolIds: configuration.globallyEnabledToolIds,
        executorSupportedToolIds: this.options.supportedAgentToolIds ?? [],
      })
    } catch (error) {
      if (error instanceof AgentRuntimeError) throw new RepositoryError('capability_unavailable', error.message, 'adjust_tool_policy')
      throw error
    }
    return {
      ...base, configurationRevision: configuration.revision, credentialRef,
      agent: { ...agent, modelId: modelId ?? '', credentialRef }, skill, effectiveToolIds,
      mcpSnapshot: selectMcpSnapshot(this.options.mcpInventory ?? [], effectiveToolIds),
      customTools: configuration.customTools,
    }
  }
}

function serverExecutableSkill(configuration: PortableAgentConfiguration, skillId: string): LlmSkillDefinition | undefined {
  const skill = configuration.skills.find((candidate) => candidate.id === skillId)
  if (skill?.execution === 'extension') {
    throw new RepositoryError(
      'capability_unavailable',
      'Extension-backed skills are local-only and cannot be executed by the server. No desktop fallback was attempted.',
      'run_locally',
    )
  }
  return skill
}
