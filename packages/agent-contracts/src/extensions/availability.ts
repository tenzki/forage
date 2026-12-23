import { z } from 'zod'
import {
  extensionExecutorIdSchema,
  extensionIdSchema,
  extensionInstallationIdSchema,
  extensionToolIdSchema,
} from './identifiers'
import { MAX_EXECUTORS, MAX_EXTENSIONS, MAX_TOOLS, uniqueBy } from './shared'

export const RESERVED_EXTENSION_TOOL_IDS = [
  'emit_outline',
  'search_outline',
  'web_fetch',
  'web_search',
] as const

export const extensionCollisionInputSchema = z.object({
  installationId: extensionInstallationIdSchema,
  extensionId: extensionIdSchema,
  toolIds: z.array(extensionToolIdSchema).max(MAX_TOOLS)
    .refine((ids) => new Set(ids).size === ids.length, 'Tool identifiers must be unique'),
}).strict()

export type ExtensionCollisionInput = z.infer<typeof extensionCollisionInputSchema>

export interface ExtensionToolAvailability {
  installationId: string
  extensionId: string
  toolId: string
  available: boolean
  diagnosticCode?: 'duplicate_extension_id' | 'duplicate_tool_provider' | 'custom_tool_collision' | 'reserved_tool_id'
  conflictingInstallationIds: string[]
}

export interface ExtensionExecutorAvailability {
  installationId: string
  extensionId: string
  executorId: string
  available: boolean
  diagnosticCode?: 'duplicate_extension_id' | 'duplicate_executor_identity'
  conflictingInstallationIds: string[]
}

export function resolveExtensionExecutorAvailability(
  inputs: ReadonlyArray<{ installationId: string; extensionId: string; executorIds: readonly string[] }>,
): ExtensionExecutorAvailability[] {
  const parsed = z.array(z.object({
    installationId: extensionInstallationIdSchema,
    extensionId: extensionIdSchema,
    executorIds: z.array(extensionExecutorIdSchema).max(MAX_EXECUTORS)
      .refine((ids) => new Set(ids).size === ids.length, 'Executor identifiers must be unique'),
  }).strict()).max(MAX_EXTENSIONS)
    .refine((entries) => uniqueBy(entries, (entry) => entry.installationId), 'Installation identifiers must be unique')
    .parse(inputs)
  const ordered = [...parsed].sort((left, right) => left.installationId.localeCompare(right.installationId))
  const extensionOwners = new Map<string, string[]>()
  const executorOwners = new Map<string, string[]>()
  for (const input of ordered) {
    extensionOwners.set(input.extensionId, [...(extensionOwners.get(input.extensionId) ?? []), input.installationId])
    for (const executorId of input.executorIds) {
      const identity = `${input.extensionId}/${executorId}`
      executorOwners.set(identity, [...(executorOwners.get(identity) ?? []), input.installationId])
    }
  }
  return ordered.flatMap((input) => [...input.executorIds].sort().map((executorId) => {
    const duplicateExtensions = extensionOwners.get(input.extensionId) ?? []
    const executors = executorOwners.get(`${input.extensionId}/${executorId}`) ?? []
    const conflict = duplicateExtensions.length > 1
      ? { code: 'duplicate_extension_id' as const, ids: duplicateExtensions }
      : executors.length > 1
        ? { code: 'duplicate_executor_identity' as const, ids: executors }
        : undefined
    return {
      installationId: input.installationId,
      extensionId: input.extensionId,
      executorId,
      available: conflict === undefined,
      ...(conflict ? { diagnosticCode: conflict.code } : {}),
      conflictingInstallationIds: conflict?.ids.filter((id) => id !== input.installationId).sort() ?? [],
    }
  }))
}

export function resolveExtensionToolAvailability(
  inputs: readonly ExtensionCollisionInput[],
  customHttpToolIds: readonly string[] = [],
): ExtensionToolAvailability[] {
  const parsedInputs = z.array(extensionCollisionInputSchema).max(MAX_EXTENSIONS)
    .refine((entries) => uniqueBy(entries, (entry) => entry.installationId), 'Installation identifiers must be unique')
    .parse(inputs)
  const parsedCustomHttpToolIds = z.array(extensionToolIdSchema).max(MAX_TOOLS)
    .refine((ids) => new Set(ids).size === ids.length, 'Custom HTTP tool identifiers must be unique')
    .parse(customHttpToolIds)
  const ordered = [...parsedInputs].sort((left, right) => (
    left.installationId.localeCompare(right.installationId) || left.extensionId.localeCompare(right.extensionId)
  ))
  const extensionProviders = new Map<string, string[]>()
  const toolProviders = new Map<string, string[]>()
  for (const input of ordered) {
    extensionProviders.set(input.extensionId, [...(extensionProviders.get(input.extensionId) ?? []), input.installationId])
    for (const toolId of input.toolIds) {
      toolProviders.set(toolId, [...(toolProviders.get(toolId) ?? []), input.installationId])
    }
  }
  const reserved = new Set<string>(RESERVED_EXTENSION_TOOL_IDS)
  const custom = new Set(parsedCustomHttpToolIds)
  const output: ExtensionToolAvailability[] = []
  for (const input of ordered) {
    const duplicateExtensions = extensionProviders.get(input.extensionId) ?? []
    for (const toolId of [...input.toolIds].sort()) {
      const providers = toolProviders.get(toolId) ?? []
      const conflict = duplicateExtensions.length > 1
        ? { code: 'duplicate_extension_id' as const, ids: duplicateExtensions }
        : reserved.has(toolId)
          ? { code: 'reserved_tool_id' as const, ids: [] }
          : custom.has(toolId)
            ? { code: 'custom_tool_collision' as const, ids: [] }
            : providers.length > 1
              ? { code: 'duplicate_tool_provider' as const, ids: providers }
              : undefined
      output.push({
        installationId: input.installationId,
        extensionId: input.extensionId,
        toolId,
        available: conflict === undefined,
        ...(conflict ? { diagnosticCode: conflict.code } : {}),
        conflictingInstallationIds: conflict?.ids.filter((id) => id !== input.installationId).sort() ?? [],
      })
    }
  }
  return output
}
