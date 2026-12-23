import {
  resolveEffectiveToolIds, selectMcpSnapshot,
  type ComputeProfile, type McpConnection, type PortableAgentConfiguration, type RunInput,
} from '@forage/agent-contracts'
import type { AutomationPolicySet } from '@forage/protocol'
import { getProviderModels } from '@forage/pi-runtime'
import { captureFacts, selectAutomationPolicy } from '../automation.js'
import type { AdmitRunInput } from '../agentStore.js'

/** What an outline has published for automation, loaded by the repository. */
export interface AutomationContext {
  configuration: PortableAgentConfiguration
  policies: AutomationPolicySet
  compute: ComputeProfile
}

export interface AutomationEnvironment {
  ownerId: string
  outlineId: string
  supportedToolIds: string[]
  mcpInventory: McpConnection[]
  maxAttempts: number
  /** Whether the compute profile's credential is connected for this owner, outline and provider. */
  credentialConnected: boolean
  newRunId: () => string
}

export interface AutomationCapture {
  noteId: string
  text: string
  source?: Record<string, string>
}

/** A capture whose matching policy delegates skill selection to a dispatcher model. */
export interface ClassificationRequest {
  policyId: string
  policyRevision: number
  agentId: string
  allowedSkillIds: string[]
}

export interface AutomationPlan {
  admissions: AdmitRunInput[]
  classification: ClassificationRequest | null
}

const NOTHING: AutomationPlan = { admissions: [], classification: null }

/**
 * Decides which runs an Inbox capture admits. A fixed-skill policy yields admissions; a
 * dispatcher policy yields a classification request until `selectedSkillIds` supplies the
 * dispatcher's answer, which is then held to the policy's allowlist. Performs no I/O.
 */
export function planAutomationAdmissions(input: {
  context: AutomationContext | null
  capture: AutomationCapture
  /** The outline revision the capture produced. */
  baseRevision: number
  environment: AutomationEnvironment
  selectedSkillIds?: string[]
  /** The policy revision the capture matched; keeps trigger identities stable across classification retries. */
  policyRevision?: number
}): AutomationPlan {
  const { context, capture, environment } = input
  if (!context) return NOTHING
  const { configuration, policies, compute } = context
  if (!getProviderModels(compute.provider).some((model) => model.id === compute.modelId)) return NOTHING
  const policy = selectAutomationPolicy(policies, captureFacts(capture.text, capture.source))
  if (!policy || !environment.credentialConnected) return NOTHING
  const policyRevision = input.policyRevision ?? policies.revision

  let skillIds: string[]
  if (policy.dispatcher.enabled) {
    const agentId = policy.dispatcher.agentId
    if (!agentId || !configuration.agents.some((agent) => agent.id === agentId)) return NOTHING
    if (!input.selectedSkillIds) {
      return { admissions: [], classification: {
        policyId: policy.id, policyRevision, agentId, allowedSkillIds: [...policy.dispatcher.allowedSkillIds],
      } }
    }
    const allowed = new Set(policy.dispatcher.allowedSkillIds)
    skillIds = input.selectedSkillIds.filter((skillId) => allowed.has(skillId))
  } else {
    skillIds = policy.skillIds
  }

  const admissions: AdmitRunInput[] = []
  for (const skillId of new Set(skillIds)) {
    const skill = configuration.skills.find((candidate) => candidate.id === skillId)
    if (!skill || skill.execution === 'extension') continue
    const agent = configuration.agents.find((candidate) => candidate.id === skill.agentId)
    if (!agent) continue
    const credentialRef = compute.credentialRef
    const resolvedAgent = { ...agent, modelId: compute.modelId, credentialRef }
    let effectiveToolIds: string[]
    try {
      effectiveToolIds = resolveEffectiveToolIds({
        agentToolIds: resolvedAgent.toolIds, requiredToolIds: skill.requiredToolIds,
        globallyEnabledToolIds: configuration.globallyEnabledToolIds,
        policyAllowedToolIds: configuration.globallyEnabledToolIds,
        executorSupportedToolIds: environment.supportedToolIds,
      })
    } catch { continue }
    const runInput: RunInput = {
      version: 1, runtime: 'pi-durable', runId: environment.newRunId(), executionMode: 'server', outlineId: environment.outlineId,
      source: { nodeId: capture.noteId, text: capture.text, ...(capture.source ? { properties: capture.source } : {}) },
      target: { parentId: capture.noteId }, baseRevision: input.baseRevision, configurationRevision: configuration.revision,
      credentialRef, computeProfile: structuredClone(compute), agent: resolvedAgent, skill, effectiveToolIds,
      mcpSnapshot: selectMcpSnapshot(environment.mcpInventory, effectiveToolIds),
      prompt: 'Process this Inbox capture using the selected skill.', context: [capture.text],
      customTools: configuration.customTools,
    }
    admissions.push({
      input: runInput, ownerId: environment.ownerId, trigger: 'inbox_automation',
      triggerIdentity: `capture:${capture.noteId}:policy:${policyRevision}:skill:${skill.id}`,
      policyId: policy.id, maxAttempts: environment.maxAttempts,
    })
  }
  return { admissions, classification: null }
}
