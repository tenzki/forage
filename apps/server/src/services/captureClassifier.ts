import { randomUUID } from 'node:crypto'
import type { AgentDefinition, McpConnection } from '@forage/agent-contracts'
import type { AgentStore, CaptureClassificationJob } from '../agentStore.js'
import { AgentStoreError } from '../errors.js'
import { runBoundedDispatcher, type DispatcherClassifier } from '../automation.js'
import { planAutomationAdmissions, type AutomationEnvironment } from '../domain/automation.js'

export interface DispatcherAgentContext {
  ownerId: string
  outlineId: string
  agent: AgentDefinition
}

/** How long one dispatcher model call may take. */
export const DEFAULT_CLASSIFICATION_DEADLINE_MS = 15_000

export interface CaptureClassifierOptions {
  store: Pick<AgentStore, 'automationContext' | 'completeClassification' | 'failClassification'>
  /** Resolves the dispatcher agent's model. It must fail, not return a stale model, when the credential is not connected. */
  dispatcherForAgent: (context: DispatcherAgentContext) => Promise<DispatcherClassifier | undefined>
  /** Decides whether a failure is worth another attempt. */
  classifyFailure: (error: unknown) => { code: string; retryable: boolean; detail: string }
  supportedAgentToolIds?: string[]
  mcpInventory?: McpConnection[]
  agentMaxAttempts?: number
  deadlineMs?: number
  maxBackoffMs?: number
  /** Receives every classification failure; the capture itself is never affected. */
  onError?: (error: unknown, job: CaptureClassificationJob) => void
}

/**
 * Runs one claimed classification job: asks the dispatcher model which skills a capture needs
 * and admits those runs. It runs in the worker, outside any outline transaction, so a slow or
 * failing provider never delays or loses a capture.
 */
export class CaptureClassifier {
  constructor(private readonly options: CaptureClassifierOptions) {}

  async execute(job: CaptureClassificationJob): Promise<void> {
    const { store } = this.options
    // The owner that claimed this attempt fences it from a later attempt of the same worker.
    const owner = job.leaseOwner
    if (!owner) throw new AgentStoreError('lease_lost', 'Only a claimed classification can be executed.')
    try {
      const context = await store.automationContext(job.outlineId)
      const environment: AutomationEnvironment = {
        ownerId: job.ownerId, outlineId: job.outlineId, supportedToolIds: this.options.supportedAgentToolIds ?? [],
        mcpInventory: this.options.mcpInventory ?? [], maxAttempts: this.options.agentMaxAttempts ?? 3,
        // Resolving the dispatcher below proves the credential is connected.
        credentialConnected: true, newRunId: () => `run_${randomUUID()}`,
      }
      const base = {
        context, capture: { noteId: job.noteId, ...job.capture }, baseRevision: job.baseRevision,
        environment, policyRevision: job.policyRevision,
      }
      const request = planAutomationAdmissions(base).classification
      // Automation was disabled or the policy stopped delegating since the capture: nothing to admit.
      if (!context || !request) {
        await store.completeClassification(job.id, owner, [])
        return
      }
      const agent = context.configuration.agents.find((candidate) => candidate.id === request.agentId)!
      const classifier = await this.options.dispatcherForAgent({
        ownerId: job.ownerId, outlineId: job.outlineId,
        agent: { ...agent, modelId: context.compute.modelId, credentialRef: context.compute.credentialRef },
      })
      if (!classifier) throw new Error('No dispatcher model is available for this policy.')
      const selectedSkillIds = await runBoundedDispatcher(classifier, {
        text: job.capture.text, source: job.capture.source ?? {}, allowedSkillIds: request.allowedSkillIds,
      }, AbortSignal.timeout(this.options.deadlineMs ?? DEFAULT_CLASSIFICATION_DEADLINE_MS))
      const { admissions } = planAutomationAdmissions({ ...base, selectedSkillIds })
      await store.completeClassification(job.id, owner, admissions)
    } catch (error) {
      this.options.onError?.(error, job)
      const failure = this.options.classifyFailure(error)
      const backoffMs = Math.min(this.options.maxBackoffMs ?? 300_000, 1_000 * (2 ** Math.max(0, job.attemptCount - 1)))
      try {
        await store.failClassification(job.id, owner, failure, new Date(), backoffMs)
      } catch (settleError) {
        // Another worker took the job over after this one's lease expired.
        if (!(settleError instanceof AgentStoreError && settleError.code === 'lease_lost')) throw settleError
      }
    }
  }
}
