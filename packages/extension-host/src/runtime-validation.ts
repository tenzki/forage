import {
  extensionExecutorIdSchema,
  extensionSkillConfigurationFormSchema,
  extensionToolInputSchemaSchema,
  type ExtensionCatalogEntry,
} from '@forage/agent-contracts'
import type {
  ExtensionSkillConfigurationValidation,
  ExtensionSkillExecutorDefinition,
  ExtensionToolDefinition,
} from '@forage/extension-api'
import { ExtensionRuntimeError } from './errors'

/** Checks on what an extension registered at load and what its executors return. */

export function validateConfigurationResult(value: unknown): ExtensionSkillConfigurationValidation {
  if (!value || typeof value !== 'object' || !('valid' in value) || typeof value.valid !== 'boolean') {
    throw new ExtensionRuntimeError('invalid_executor_validation', 'Executor configuration validation returned an invalid result.')
  }
  if (value.valid) return { valid: true }
  if (!('issues' in value) || !Array.isArray(value.issues) || value.issues.length < 1 || value.issues.length > 100) {
    throw new ExtensionRuntimeError('invalid_executor_validation', 'Executor configuration validation must return bounded issues.')
  }
  const issues = value.issues.map((issue) => {
    if (!issue || typeof issue !== 'object' || !('path' in issue) || !Array.isArray(issue.path)
      || issue.path.length > 32 || !(issue.path as unknown[]).every((part: unknown) => typeof part === 'string' || Number.isInteger(part))
      || !('message' in issue) || typeof issue.message !== 'string' || issue.message.trim().length < 1 || issue.message.length > 500) {
      throw new ExtensionRuntimeError('invalid_executor_validation', 'Executor configuration validation returned an invalid issue.')
    }
    return { path: issue.path as Array<string | number>, message: issue.message }
  })
  return { valid: false, issues }
}

export function validateRuntimeTool(tool: ExtensionToolDefinition): void {
  if (!tool || typeof tool !== 'object') throw new ExtensionRuntimeError('invalid_runtime_tool', 'Registered tools must be objects.')
  if (typeof tool.id !== 'string' || typeof tool.name !== 'string' || typeof tool.description !== 'string' || typeof tool.execute !== 'function') {
    throw new ExtensionRuntimeError('invalid_runtime_tool', 'A registered tool is missing required fields.')
  }
  extensionToolInputSchemaSchema.parse(tool.inputSchema)
  assertSupportedSchema(tool.inputSchema)
}

export function validateRuntimeExecutor(executor: ExtensionSkillExecutorDefinition): void {
  if (!executor || typeof executor !== 'object') {
    throw new ExtensionRuntimeError('invalid_runtime_executor', 'Registered skill executors must be objects.')
  }
  if (typeof executor.id !== 'string'
    || typeof executor.name !== 'string'
    || typeof executor.description !== 'string'
    || typeof executor.validateConfiguration !== 'function'
    || typeof executor.prepare !== 'function'
    || typeof executor.execute !== 'function'
    || !executor.configuration || typeof executor.configuration !== 'object') {
    throw new ExtensionRuntimeError('invalid_runtime_executor', 'A registered skill executor is missing required fields.')
  }
  extensionExecutorIdSchema.parse(executor.id)
  extensionSkillConfigurationFormSchema.parse(executor.configuration)
}

function assertSupportedSchema(value: unknown, depth = 0): void {
  if (depth > 8 || !value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ExtensionRuntimeError('unsupported_tool_schema', 'Tool schemas must be bounded JSON Schema objects.')
  }
  const schema = value as Record<string, unknown>
  const allowed = new Set(['type', 'properties', 'required', 'additionalProperties', 'description', 'enum', 'items', 'minLength', 'maxLength', 'minimum', 'maximum', 'minItems', 'maxItems'])
  if (Object.keys(schema).some((key) => !allowed.has(key))) {
    throw new ExtensionRuntimeError('unsupported_tool_schema', 'The tool schema uses unsupported JSON Schema keywords.')
  }
  const type = schema.type
  if (!['object', 'string', 'number', 'integer', 'boolean', 'array'].includes(String(type))) {
    throw new ExtensionRuntimeError('unsupported_tool_schema', 'The tool schema uses an unsupported type.')
  }
  if (type === 'object') {
    if (schema.additionalProperties !== false || !schema.properties || typeof schema.properties !== 'object' || Array.isArray(schema.properties)) {
      throw new ExtensionRuntimeError('unsupported_tool_schema', 'Object tool schemas require properties and additionalProperties: false.')
    }
    for (const property of Object.values(schema.properties as Record<string, unknown>)) assertSupportedSchema(property, depth + 1)
  }
  if (type === 'array') {
    if (!schema.items || typeof schema.maxItems !== 'number') {
      throw new ExtensionRuntimeError('unsupported_tool_schema', 'Array tool schemas require items and maxItems.')
    }
    assertSupportedSchema(schema.items, depth + 1)
  }
}

export function assertManifestRuntimeAgreement(
  entry: ExtensionCatalogEntry,
  tools: ReadonlyMap<string, ExtensionToolDefinition>,
  executors: ReadonlyMap<string, ExtensionSkillExecutorDefinition>,
  hooks: ReadonlyMap<string, readonly unknown[]>,
): void {
  const manifest = entry.manifest!
  const declaredTools = manifest.contributes.tools.map((tool) => tool.id).sort()
  const runtimeTools = [...tools.keys()].sort()
  const declaredHooks = [...manifest.contributes.hooks].sort()
  const runtimeHooks = [...hooks.entries()].filter(([, listeners]) => listeners.length > 0).map(([name]) => name).sort()
  if (JSON.stringify(declaredTools) !== JSON.stringify(runtimeTools)) {
    throw new ExtensionRuntimeError('manifest_runtime_tool_mismatch', 'Runtime tool registrations must exactly match the manifest declarations.')
  }
  if (JSON.stringify(declaredHooks) !== JSON.stringify(runtimeHooks)) {
    throw new ExtensionRuntimeError('manifest_runtime_hook_mismatch', 'Runtime hook registrations must exactly match the manifest declarations.')
  }
  const executorDeclarations = manifest.contributes.executors ?? []
  const declaredExecutors = executorDeclarations.map((executor) => executor.id).sort()
  const runtimeExecutors = [...executors.keys()].sort()
  if (JSON.stringify(declaredExecutors) !== JSON.stringify(runtimeExecutors)) {
    throw new ExtensionRuntimeError('manifest_runtime_executor_mismatch', 'Runtime skill executor registrations must exactly match the manifest declarations.')
  }
  for (const declaration of manifest.contributes.tools) {
    const tool = tools.get(declaration.id)!
    if (tool.name !== declaration.name || tool.description !== declaration.description) {
      throw new ExtensionRuntimeError('manifest_runtime_tool_mismatch', `Runtime metadata for ${declaration.id} does not match its manifest declaration.`)
    }
  }
  for (const declaration of executorDeclarations) {
    const executor = executors.get(declaration.id)!
    if (executor.name !== declaration.name
      || executor.description !== declaration.description
      || Boolean(executor.allowEmptyPrompt) !== Boolean(declaration.allowEmptyPrompt)
      || !semanticEqual(executor.configuration, declaration.configuration)) {
      throw new ExtensionRuntimeError(
        'manifest_runtime_executor_mismatch',
        `Runtime metadata or configuration for ${declaration.id} does not match its manifest declaration.`,
      )
    }
  }
}

function semanticEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left) && Array.isArray(right)
      && left.length === right.length
      && left.every((item, index) => semanticEqual(item, right[index]))
  }
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false
  const leftRecord = left as Record<string, unknown>
  const rightRecord = right as Record<string, unknown>
  const leftKeys = Object.keys(leftRecord).sort()
  const rightKeys = Object.keys(rightRecord).sort()
  return leftKeys.length === rightKeys.length
    && leftKeys.every((key, index) => key === rightKeys[index] && semanticEqual(leftRecord[key], rightRecord[key]))
}
