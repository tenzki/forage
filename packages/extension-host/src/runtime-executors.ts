import {
  extensionProgressSchema,
  extensionSkillPreparedPlanSchema,
  parseStructuredResult,
  validateExtensionSkillConfiguration,
} from '@forage/agent-contracts'
import type {
  ExtensionSkillConfigurationValidation,
  ExtensionSkillExecutorDefinition,
  ExtensionSkillPreparedPlan,
  ExtensionSkillResult,
} from '@forage/extension-api'
import { withRedirectedConsole } from './console-capture'
import { ExtensionRuntimeError, boundedError } from './errors'
import { sanitizeExtensionProgress, sanitizeExtensionText } from './redaction'
import { immutableClone } from './runtime-context'
import { validateConfigurationResult } from './runtime-validation'
import type { ExtensionExecutionContext, LoadedForageExtension } from './runtime'

/** The three skill-executor operations of a loaded extension: validate, prepare, execute. */
export function createExecutorOperations(
  executors: ReadonlyMap<string, ExtensionSkillExecutorDefinition>,
  executionContext: ExtensionExecutionContext,
  stderr: ((line: string) => void) | undefined,
): Pick<LoadedForageExtension, 'validateExecutorConfiguration' | 'prepareExecutor' | 'executeExecutor'> {
  return {
    async validateExecutorConfiguration(executorId, input, execution) {
      const executor = executors.get(executorId)
      if (!executor) throw new ExtensionRuntimeError('unknown_extension_executor', `Extension skill executor ${executorId} is not registered.`)
      execution.signal.throwIfAborted()
      const structural = validateExtensionSkillConfiguration(executor.configuration, input.configuration)
      if (!structural.valid) return structural
      const immutableInput = immutableClone(input)
      const common = executionContext(execution)
      const secretValues = common.secretValues
      let result: ExtensionSkillConfigurationValidation
      try {
        result = await withRedirectedConsole(
          stderr ? (line) => stderr!(sanitizeExtensionText(line, secretValues)) : undefined,
          () => executor.validateConfiguration(immutableInput, { signal: execution.signal, settings: common.settings, log: common.log }),
        )
      } catch (error) {
        throw new ExtensionRuntimeError('executor_validation_failed', sanitizeExtensionText(boundedError(error), secretValues))
      }
      execution.signal.throwIfAborted()
      return validateConfigurationResult(result)
    },
    async prepareExecutor(executorId, input, execution) {
      const executor = executors.get(executorId)
      if (!executor) throw new ExtensionRuntimeError('unknown_extension_executor', `Extension skill executor ${executorId} is not registered.`)
      execution.signal.throwIfAborted()
      const common = executionContext(execution)
      const immutableInput = immutableClone(input)
      const secretValues = common.secretValues
      let result: ExtensionSkillPreparedPlan
      try {
        result = await withRedirectedConsole(
          stderr ? (line) => stderr!(sanitizeExtensionText(line, secretValues)) : undefined,
          () => executor.prepare(immutableInput, {
            signal: execution.signal,
            settings: common.settings,
            log: common.log,
            reportProgress(raw) {
              const progress = extensionProgressSchema.parse(sanitizeExtensionProgress(raw, secretValues))
              if (!execution.signal.aborted) execution.onProgress?.(progress)
            },
          }),
        )
      } catch (error) {
        throw new ExtensionRuntimeError('executor_preparation_failed', sanitizeExtensionText(boundedError(error), secretValues))
      }
      execution.signal.throwIfAborted()
      return extensionSkillPreparedPlanSchema.parse(result)
    },
    async executeExecutor(executorId, input, execution) {
      const executor = executors.get(executorId)
      if (!executor) throw new ExtensionRuntimeError('unknown_extension_executor', `Extension skill executor ${executorId} is not registered.`)
      execution.signal.throwIfAborted()
      const common = executionContext(execution)
      const admittedReferenceIds = [...input.plan.admittedReferenceIds]
      const immutableInput = immutableClone(input)
      const secretValues = common.secretValues
      let result: ExtensionSkillResult
      try {
        result = await withRedirectedConsole(
          stderr ? (line) => stderr!(sanitizeExtensionText(line, secretValues)) : undefined,
          () => executor.execute(immutableInput, {
            signal: execution.signal,
            settings: common.settings,
            secrets: common.secrets,
            log: common.log,
            reportProgress(raw) {
              const progress = extensionProgressSchema.parse(sanitizeExtensionProgress(raw, secretValues))
              if (!execution.signal.aborted) execution.onProgress?.(progress)
            },
          }),
        )
      } catch (error) {
        throw new ExtensionRuntimeError('executor_execution_failed', sanitizeExtensionText(boundedError(error), secretValues))
      }
      execution.signal.throwIfAborted()
      let parsed: ReturnType<typeof parseStructuredResult>
      try {
        parsed = parseStructuredResult({
          version: 2,
          nodes: result.nodes,
          sources: result.sources ?? [],
          ...(result.reorder ? { reorder: result.reorder } : {}),
          ...(result.tags ? { tags: result.tags } : {}),
        }, {
          allowedReferenceIds: admittedReferenceIds,
        })
      } catch (error) {
        throw new ExtensionRuntimeError('invalid_executor_result', sanitizeExtensionText(boundedError(error), secretValues))
      }
      if (parsed.version !== 2) throw new ExtensionRuntimeError('invalid_executor_result', 'Extension executor returned an invalid structured result.')
      return {
        nodes: parsed.nodes,
        ...(result.sources ? { sources: parsed.sources } : {}),
        ...(parsed.reorder ? { reorder: parsed.reorder } : {}),
        ...(parsed.tags ? { tags: parsed.tags } : {}),
      }
    },
  }
}
