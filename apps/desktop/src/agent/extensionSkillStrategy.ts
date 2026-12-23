import type { ExtensionSkillDefinition } from '@forage/agent-contracts'
import { clearSkillContext, showExtensionSkillContext, showSkillContextError } from '../editor/contextPreview'
import type { ExtensionExecutorBridge } from './extensionExecutorClient'
import {
  assertExtensionExecutionLocation,
  prepareExtensionSkillInvocation,
  retainPreparedExtensionSkillResult,
  type PreparedExtensionSkillInvocation,
  type RetainedExtensionRunRepository,
} from './extensionSkillInvocation'
import { commitExtensionSkillResult } from './insertIntoEditor'
import { resolveExtensionExecutorSecretValues } from './localCredentials'
import { errorDetail, isAbortError, type CredentialVault, type ExtensionInventory, type SkillRun } from './skillRunContext'

export interface ExtensionSkillRepository extends RetainedExtensionRunRepository {
  storageMode(): Promise<'local' | 'server'>
  identity(): Promise<{ outlineId: string }>
  placeAgentRunResult(runId: string, placedAt: string): Promise<void>
}

export interface ExtensionSkillDependencies {
  repository: ExtensionSkillRepository
  extensions: ExtensionInventory
  credentialVault: CredentialVault
  /** Defaults to the device-local executor sidecar. */
  bridge?: ExtensionExecutorBridge
  now?: () => string
}

/**
 * Run a skill on a device-local extension executor: admit it, retain its result
 * durably, then place the result under the invoking bullet. Failures are reported
 * through the run's observers; the returned promise does not reject.
 */
export function runExtensionSkill(
  run: SkillRun & { skill: ExtensionSkillDefinition },
  dependencies: ExtensionSkillDependencies,
): Promise<void> {
  const { runId, skill, prompt, editor, origin, invocationNodeId, signal, activity, onError, onContextError } = run
  const { repository, extensions, credentialVault } = dependencies
  const now = dependencies.now ?? (() => new Date().toISOString())
  const admitted = extensions.snapshot()
  onError(null)
  activity.start(prompt ? { detail: prompt } : {})
  return (async () => {
    let prepared: PreparedExtensionSkillInvocation | null = null
    try {
      assertExtensionExecutionLocation(await repository.storageMode())
      signal.throwIfAborted()
      if (!admitted.catalog || !admitted.configuration) await extensions.refresh()
      const current = extensions.snapshot()
      prepared = await prepareExtensionSkillInvocation({
        skill, prompt, doc: editor.state.doc, invocationNodeId,
        catalog: current.catalog, executorOptions: extensions.executorOptions, localConfiguration: current.configuration,
        portableConfigurationRevision: 0, runId, signal,
        ...(dependencies.bridge ? { bridge: dependencies.bridge } : {}),
      })
      showExtensionSkillContext(origin, prepared.context, prepared.admission.plan)
      const identity = await repository.identity()
      const activeConfiguration = extensions.snapshot().configuration
      if (!activeConfiguration) throw new Error('Extension configuration is unavailable; refresh Extensions settings and retry.')
      const secrets = await resolveExtensionExecutorSecretValues(
        prepared.admission.executorSnapshot,
        activeConfiguration,
        credentialVault,
      )
      const result = await retainPreparedExtensionSkillResult(prepared, {
        repository,
        runId,
        outlineId: identity.outlineId,
        invocationNodeId,
        secrets,
        signal,
        now,
        onProgress: (progress) => activity.progress(progress.message, progress.completed === undefined
          ? undefined
          : progress.total === undefined
            ? `${progress.completed} complete`
            : `${progress.completed} of ${progress.total} complete`),
        onLog: (entry) => activity.log(entry),
      })
      let resultNodeIds: string[] = []
      try {
        resultNodeIds = commitExtensionSkillResult(
          editor,
          invocationNodeId,
          skill.label,
          runId,
          result,
          prepared.admission.plan.admittedReferenceIds,
        )
        await repository.placeAgentRunResult(runId, now())
      } catch (error) {
        const detail = errorDetail(error)
        activity.complete({ detail, placementPending: true })
        activity.placement({ phase: 'complete', label: 'Result retained — select a bullet and choose Place here', detail })
        onError('The extension result was retained because placement could not be finalized.')
        return
      }
      const resultNodeId = resultNodeIds[0]
      if (resultNodeId) activity.outlineUpdated(resultNodeId)
      activity.complete({ placementPending: false })
      clearSkillContext(origin)
      onContextError?.(null)
    } finally {
      await prepared?.admission.release()
    }
  })().catch((error: unknown) => {
    const detail = errorDetail(error)
    if (signal.aborted || isAbortError(error)) {
      activity.cancelled()
      onError(null)
      clearSkillContext(origin)
      onContextError?.(null)
    } else {
      activity.error(detail)
      onError(detail)
      showSkillContextError(origin, invocationNodeId, detail)
      onContextError?.(detail)
    }
  })
}
