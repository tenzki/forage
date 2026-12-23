import { z } from 'zod'
import type { ExtensionCatalog } from './catalog'
import {
  extensionExecutorIdSchema,
  extensionHookNameSchema,
  extensionIdSchema,
  extensionInstallationIdSchema,
  extensionToolIdSchema,
} from './identifiers'
import { MAX_EXTENSIONS, MAX_TOOLS, digestSchema, uniqueBy } from './shared'

const extensionSnapshotSourceSchema = z.object({
  installationId: extensionInstallationIdSchema,
  extensionId: extensionIdSchema,
  sourceRevision: z.string().trim().min(1).max(200),
  entryDigest: digestSchema,
  toolIds: z.array(extensionToolIdSchema).max(MAX_TOOLS)
    .refine((ids) => new Set(ids).size === ids.length, 'Tool identifiers must be unique'),
  hooks: z.array(extensionHookNameSchema).max(2)
    .refine((hooks) => new Set(hooks).size === hooks.length, 'Hook names must be unique'),
}).strict()

export const localExtensionSnapshotSchema = z.object({
  version: z.literal(1),
  catalogRevision: digestSchema,
  configurationRevision: z.number().int().nonnegative(),
  sources: z.array(extensionSnapshotSourceSchema).max(MAX_EXTENSIONS)
    .refine((sources) => uniqueBy(sources, (source) => source.installationId), 'Installation identifiers must be unique'),
}).strict().superRefine((snapshot, context) => {
  if (!uniqueBy(snapshot.sources, (source) => source.extensionId)) {
    context.addIssue({ code: 'custom', path: ['sources'], message: 'Extension identifiers must be unique in an admitted snapshot' })
  }
  const toolIds = snapshot.sources.flatMap((source) => source.toolIds)
  if (new Set(toolIds).size !== toolIds.length) {
    context.addIssue({ code: 'custom', path: ['sources'], message: 'Tool providers must be unique in an admitted snapshot' })
  }
})

export type LocalExtensionSnapshot = z.infer<typeof localExtensionSnapshotSchema>

export const localExtensionExecutorSnapshotSchema = z.object({
  version: z.literal(1),
  catalogRevision: digestSchema,
  configurationRevision: z.number().int().nonnegative(),
  source: z.object({
    installationId: extensionInstallationIdSchema,
    extensionId: extensionIdSchema,
    sourceRevision: z.string().trim().min(1).max(200),
    entryDigest: digestSchema,
    executorId: extensionExecutorIdSchema,
  }).strict(),
}).strict()

export type LocalExtensionExecutorSnapshot = z.infer<typeof localExtensionExecutorSnapshotSchema>

export function createLocalExtensionExecutorSnapshotFromCatalog(
  catalog: ExtensionCatalog,
  configurationRevision: number,
  selection: { extensionId: string; executorId: string },
): LocalExtensionExecutorSnapshot {
  const matches = catalog.entries.filter((entry) => (
    entry.status === 'ready'
    && entry.manifest?.id === selection.extensionId
    && entry.provenance?.entryDigest
    && (entry.executors ?? []).some((executor) => executor.id === selection.executorId && executor.available)
  ))
  if (matches.length !== 1) throw new Error('Selected extension skill executor is unavailable or has conflicting ownership')
  const entry = matches[0]!
  return localExtensionExecutorSnapshotSchema.parse({
    version: 1,
    catalogRevision: catalog.revision,
    configurationRevision,
    source: {
      installationId: entry.source.installationId,
      extensionId: selection.extensionId,
      sourceRevision: entry.provenance!.sourceRevision,
      entryDigest: entry.provenance!.entryDigest,
      executorId: selection.executorId,
    },
  })
}

export function createLocalExtensionSnapshotFromCatalog(
  catalog: ExtensionCatalog,
  configurationRevision: number,
  admittedToolIds: readonly string[],
): LocalExtensionSnapshot {
  const admitted = new Set(admittedToolIds)
  return localExtensionSnapshotSchema.parse({
    version: 1,
    catalogRevision: catalog.revision,
    configurationRevision,
    sources: catalog.entries.flatMap((entry) => {
      if (entry.status !== 'ready' || !entry.manifest || !entry.provenance?.entryDigest) return []
      const toolIds = entry.tools
        .filter((tool) => tool.available && admitted.has(tool.id))
        .map((tool) => tool.id)
        .sort()
      const hooks = [...entry.manifest.contributes.hooks].sort()
      if (toolIds.length === 0 && hooks.length === 0) return []
      return [{
        installationId: entry.source.installationId,
        extensionId: entry.manifest.id,
        sourceRevision: entry.provenance.sourceRevision,
        entryDigest: entry.provenance.entryDigest,
        toolIds,
        hooks,
      }]
    }),
  })
}
