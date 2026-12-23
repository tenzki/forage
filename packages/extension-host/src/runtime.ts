import path from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  extensionLogEntrySchema,
  extensionProgressSchema,
  extensionToolResultSchema,
  type ExtensionCatalogEntry,
  type ExtensionDiagnostic,
  type ExtensionSourceConfiguration,
  type ExtensionToolResult,
} from '@forage/agent-contracts'
import type {
  ExtensionLogEntry,
  ExtensionProgress,
  ExtensionRunContext,
  ExtensionRunEndContext,
  ExtensionSettingValue,
  ExtensionToolDefinition,
  ExtensionSkillConfigurationValidation,
  ExtensionSkillExecutionInput,
  ExtensionSkillExecutorDefinition,
  ExtensionSkillPreparationInput,
  ExtensionSkillPreparedPlan,
  ExtensionSkillResult,
  ExtensionSkillValidationInput,
  ForageExtensionHost,
  ForageExtensionSetup,
} from '@forage/extension-api'
import { withRedirectedConsole } from './console-capture'
import { ExtensionRuntimeError, boundedError } from './errors'
import { sanitizeExtensionLog, sanitizeExtensionProgress } from './redaction'
import { configuredSettings, declaredExecutionSettings, declaredSecrets, verifyEntryFiles } from './runtime-context'
import { createExecutorOperations } from './runtime-executors'
import { assertManifestRuntimeAgreement, validateRuntimeExecutor, validateRuntimeTool } from './runtime-validation'

export { ExtensionRuntimeError } from './errors'
export { sanitizeExtensionText } from './redaction'

export interface ExtensionRuntimeLog extends ExtensionLogEntry {
  installationId: string
  extensionId: string
}

export interface LoadExtensionOptions {
  configuration?: ExtensionSourceConfiguration
  cacheKey?: string
  stderr?: (line: string) => void
}

export interface ExtensionExecutionOptions {
  signal: AbortSignal
  settings?: Readonly<Record<string, ExtensionSettingValue>>
  secrets?: Readonly<Record<string, string | undefined>>
  onProgress?: (progress: ExtensionProgress) => void
  onLog?: (entry: ExtensionRuntimeLog) => void
}

export interface LoadedForageExtension {
  readonly entry: ExtensionCatalogEntry
  readonly tools: ReadonlyMap<string, ExtensionToolDefinition>
  readonly executors: ReadonlyMap<string, ExtensionSkillExecutorDefinition>
  readonly hookNames: readonly ('run:start' | 'run:end')[]
  executeTool(toolId: string, input: unknown, options: ExtensionExecutionOptions): Promise<ExtensionToolResult>
  validateExecutorConfiguration(executorId: string, input: ExtensionSkillValidationInput, options: ExtensionExecutionOptions): Promise<ExtensionSkillConfigurationValidation>
  prepareExecutor(executorId: string, input: ExtensionSkillPreparationInput, options: ExtensionExecutionOptions): Promise<ExtensionSkillPreparedPlan>
  executeExecutor(executorId: string, input: ExtensionSkillExecutionInput, options: ExtensionExecutionOptions): Promise<ExtensionSkillResult>
  runStart(runId: string, options: ExtensionExecutionOptions): Promise<void>
  runEnd(runId: string, outcome: ExtensionRunEndContext['outcome'], options: ExtensionExecutionOptions): Promise<void>
}

/** Settings, declared secrets and a sanitizing logger for one operation of a loaded extension. */
export type ExtensionExecutionContext = (execution: ExtensionExecutionOptions) => {
  settings: Readonly<Record<string, ExtensionSettingValue>>
  secrets: Readonly<Record<string, string | undefined>>
  secretValues: string[]
  log: (entry: ExtensionLogEntry) => void
}

/**
 * What an agent run needs from one extension. A `LoadedForageExtension` satisfies it in the
 * process that imported the entry; `ExtensionRunWorker` satisfies it from a process that did not.
 */
export interface ExtensionRunParticipant {
  readonly entry: ExtensionCatalogEntry
  readonly tools: ReadonlyMap<string, Pick<ExtensionToolDefinition, 'id' | 'name' | 'description' | 'inputSchema'>>
  readonly hookNames: readonly ('run:start' | 'run:end')[]
  executeTool(toolId: string, input: unknown, options: ExtensionExecutionOptions): Promise<ExtensionToolResult>
  runStart(runId: string, options: ExtensionExecutionOptions): Promise<void>
  runEnd(runId: string, outcome: ExtensionRunEndContext['outcome'], options: ExtensionExecutionOptions): Promise<void>
}

export async function runExtensionStartHooks(
  extensions: readonly ExtensionRunParticipant[],
  runId: string,
  options: ExtensionExecutionOptions,
): Promise<void> {
  for (const extension of extensions) {
    try {
      await extension.runStart(runId, options)
    } catch (error) {
      throw new ExtensionRuntimeError(
        'extension_hook_failed',
        `${extension.entry.manifest?.id ?? extension.entry.source.installationId} run:start failed: ${boundedError(error)}`,
      )
    }
  }
}

export async function runExtensionEndHooks(
  extensions: readonly ExtensionRunParticipant[],
  runId: string,
  outcome: ExtensionRunEndContext['outcome'],
  options: ExtensionExecutionOptions,
): Promise<void> {
  for (const extension of [...extensions].reverse()) {
    try {
      await extension.runEnd(runId, outcome, options)
    } catch (error) {
      throw new ExtensionRuntimeError(
        'extension_hook_failed',
        `${extension.entry.manifest?.id ?? extension.entry.source.installationId} run:end failed: ${boundedError(error)}`,
      )
    }
  }
}

/**
 * Import an admitted, trusted extension entry and return its contributions. Registration is
 * checked against the manifest (`runtime-validation`), every operation receives only the
 * extension's declared settings and secrets (`runtime-context`), and executor operations live in
 * `runtime-executors`. This must only run in a process that may execute extension code.
 */
export async function loadForageExtension(
  entry: ExtensionCatalogEntry,
  options: LoadExtensionOptions = {},
): Promise<LoadedForageExtension> {
  const manifest = entry.manifest
  const provenance = entry.provenance
  if (!manifest || !provenance) {
    throw new ExtensionRuntimeError('invalid_extension', 'A valid current manifest and provenance are required before loading an extension.')
  }
  if (!options.configuration?.trust.accepted || options.configuration.trust.extensionId !== manifest.id) {
    throw new ExtensionRuntimeError('extension_not_trusted', 'The extension source has not been trusted for its current identity.')
  }
  await verifyEntryFiles(entry)

  const tools = new Map<string, ExtensionToolDefinition>()
  const executors = new Map<string, ExtensionSkillExecutorDefinition>()
  const hooks = new Map<'run:start' | 'run:end', Array<(context: ExtensionRunContext | ExtensionRunEndContext) => void | Promise<void>>>([
    ['run:start', []],
    ['run:end', []],
  ])
  const host: ForageExtensionHost = {
    registerTool(tool) {
      validateRuntimeTool(tool)
      if (tools.has(tool.id)) throw new ExtensionRuntimeError('duplicate_runtime_tool', `Tool ${tool.id} was registered more than once.`)
      tools.set(tool.id, tool)
    },
    registerSkillExecutor(executor) {
      validateRuntimeExecutor(executor)
      if (executors.has(executor.id)) {
        throw new ExtensionRuntimeError('duplicate_runtime_executor', `Skill executor ${executor.id} was registered more than once.`)
      }
      executors.set(executor.id, executor)
    },
    on(event, listener) {
      const registered = hooks.get(event)
      if (!registered || typeof listener !== 'function') {
        throw new ExtensionRuntimeError('unsupported_runtime_contribution', `Unsupported extension hook: ${String(event)}`)
      }
      registered.push(listener as (context: ExtensionRunContext | ExtensionRunEndContext) => void | Promise<void>)
    },
  }

  const entryPath = path.resolve(entry.source.canonicalPath, manifest.entry.slice(2))
  const importUrl = pathToFileURL(entryPath)
  if (options.cacheKey) importUrl.searchParams.set('forageRevision', options.cacheKey)
  const module = await withRedirectedConsole(options.stderr, async () => import(importUrl.href)) as { default?: unknown }
  if (typeof module.default !== 'function') {
    throw new ExtensionRuntimeError('invalid_extension_entry', 'The extension entry must default-export a Forage setup function.')
  }
  await withRedirectedConsole(options.stderr, async () => {
    await (module.default as ForageExtensionSetup)(host)
  })
  assertManifestRuntimeAgreement(entry, tools, executors, hooks)


  const declaredSettings = manifest.contributes.settings
  const baseSettings = configuredSettings(declaredSettings, options.configuration)
  const identity = { installationId: entry.source.installationId, extensionId: manifest.id }
  const executionContext: ExtensionExecutionContext = (execution) => {
    const settings = Object.freeze({
      ...baseSettings,
      ...declaredExecutionSettings(declaredSettings, execution.settings ?? {}),
    })
    const secrets = Object.freeze(declaredSecrets(declaredSettings, execution.secrets ?? {}))
    const secretValues = Object.values(secrets).filter((value): value is string => Boolean(value))
    const log = (raw: ExtensionLogEntry): void => {
      const parsed = extensionLogEntrySchema.parse(sanitizeExtensionLog(raw, secretValues))
      execution.onLog?.({ ...parsed, ...identity })
    }
    return { settings, secrets, secretValues, log }
  }
  const operationContext = (execution: ExtensionExecutionOptions) => {
    const { settings, secrets, log } = executionContext(execution)
    return { settings, secrets, log }
  }

  return Object.freeze({
    entry,
    tools,
    executors,
    hookNames: [...hooks.entries()].filter(([, listeners]) => listeners.length > 0).map(([name]) => name),
    async executeTool(toolId, input, execution) {
      const tool = tools.get(toolId)
      if (!tool) throw new ExtensionRuntimeError('unknown_extension_tool', `Extension tool ${toolId} is not registered.`)
      execution.signal.throwIfAborted()
      const { secretValues } = executionContext(execution)
      const result = await withRedirectedConsole(options.stderr, () => tool.execute(input, {
        signal: execution.signal,
        ...operationContext(execution),
        reportProgress(raw) {
          const progress = extensionProgressSchema.parse(sanitizeExtensionProgress(raw, secretValues))
          if (!execution.signal.aborted) execution.onProgress?.(progress)
        },
      }))
      execution.signal.throwIfAborted()
      return extensionToolResultSchema.parse(result)
    },
    ...createExecutorOperations(executors, executionContext, options.stderr),
    async runStart(runId, execution) {
      const common = operationContext(execution)
      for (const listener of hooks.get('run:start')!) {
        execution.signal.throwIfAborted()
        await withRedirectedConsole(options.stderr, () => listener({ runId, signal: execution.signal, ...common }))
      }
    },
    async runEnd(runId, outcome, execution) {
      const common = operationContext(execution)
      for (const listener of hooks.get('run:end')!) {
        await withRedirectedConsole(options.stderr, () => listener({ runId, outcome, signal: execution.signal, ...common }))
      }
    },
  } satisfies LoadedForageExtension)
}

export async function validateForageExtensionEntry(
  entry: ExtensionCatalogEntry,
  configuration: ExtensionSourceConfiguration,
  options: Pick<LoadExtensionOptions, 'stderr'> = {},
): Promise<{ tools: string[]; executors: string[]; hooks: string[]; diagnostics: ExtensionDiagnostic[] }> {
  try {
    const loaded = await loadForageExtension(entry, {
      configuration,
      cacheKey: entry.provenance?.entryDigest,
      stderr: options.stderr,
    })
    return {
      tools: [...loaded.tools.keys()].sort(),
      executors: [...loaded.executors.keys()].sort(),
      hooks: [...loaded.hookNames].sort(),
      diagnostics: [],
    }
  } catch (error) {
    return {
      tools: [],
      executors: [],
      hooks: [],
      diagnostics: [{
        code: error instanceof ExtensionRuntimeError ? error.code : 'entry_validation_failed',
        severity: 'error',
        message: boundedError(error),
      }],
    }
  }
}
