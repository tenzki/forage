import { z } from 'zod'
import {
  extensionExecutorIdSchema,
  extensionIdSchema,
  extensionInstallationIdSchema,
  extensionToolIdSchema,
} from './identifiers'
import {
  extensionManifestSchema,
  extensionSkillExecutorContributionSchema,
  extensionToolContributionSchema,
} from './manifest'
import { MAX_DIAGNOSTICS, MAX_EXECUTORS, MAX_EXTENSIONS, MAX_TOOLS, digestSchema, uniqueBy } from './shared'
import { extensionSourceSchema } from './source'

export const extensionDiagnosticSchema = z.object({
  code: z.string().trim().min(1).max(80).regex(/^[a-z][a-z0-9_]*$/),
  severity: z.enum(['info', 'warning', 'error']),
  message: z.string().trim().min(1).max(2_000),
  path: z.string().trim().min(1).max(500).optional(),
  toolId: extensionToolIdSchema.optional(),
  executorId: extensionExecutorIdSchema.optional(),
}).strict()

export type ExtensionDiagnostic = z.infer<typeof extensionDiagnosticSchema>

export const extensionStatusSchema = z.enum([
  'needs_review',
  'disabled',
  'needs_configuration',
  'ready',
  'error',
])

export const extensionProvenanceSchema = z.object({
  installationId: extensionInstallationIdSchema,
  extensionId: extensionIdSchema,
  sourceKind: z.enum(['drop-in', 'local', 'npm', 'git']),
  sourceRevision: z.string().trim().min(1).max(200),
  entryDigest: digestSchema.optional(),
}).strict()

export const extensionCatalogToolSchema = extensionToolContributionSchema.extend({
  available: z.boolean(),
  globallyAuthorized: z.boolean(),
  diagnostics: z.array(extensionDiagnosticSchema).max(MAX_DIAGNOSTICS),
}).strict()

export const extensionCatalogExecutorSchema = extensionSkillExecutorContributionSchema.extend({
  available: z.boolean(),
  diagnostics: z.array(extensionDiagnosticSchema).max(MAX_DIAGNOSTICS),
}).strict()

export const extensionCatalogEntrySchema = z.object({
  source: extensionSourceSchema,
  manifest: extensionManifestSchema.optional(),
  provenance: extensionProvenanceSchema.optional(),
  status: extensionStatusSchema,
  tools: z.array(extensionCatalogToolSchema).max(MAX_TOOLS),
  executors: z.array(extensionCatalogExecutorSchema).max(MAX_EXECUTORS).optional(),
  diagnostics: z.array(extensionDiagnosticSchema).max(MAX_DIAGNOSTICS),
}).strict().superRefine((entry, context) => {
  const declaration = entry.manifest
  if (declaration && !entry.provenance) {
    context.addIssue({ code: 'custom', path: ['provenance'], message: 'Manifest-bearing catalog entries require provenance' })
  }
  if (!declaration && entry.provenance) {
    context.addIssue({ code: 'custom', path: ['provenance'], message: 'Provenance requires a valid manifest' })
  }
  if (declaration && entry.provenance && declaration.id !== entry.provenance.extensionId) {
    context.addIssue({ code: 'custom', path: ['provenance', 'extensionId'], message: 'Provenance extension id must match the manifest' })
  }
  if (entry.provenance && entry.provenance.installationId !== entry.source.installationId) {
    context.addIssue({ code: 'custom', path: ['provenance', 'installationId'], message: 'Provenance installation id must match the source' })
  }
  if (entry.provenance && entry.provenance.sourceKind !== entry.source.kind) {
    context.addIssue({ code: 'custom', path: ['provenance', 'sourceKind'], message: 'Provenance source kind must match the source' })
  }
  if (declaration) {
    const declared = declaration.contributes.tools.map((tool) => tool.id).sort()
    const cataloged = entry.tools.map((tool) => tool.id).sort()
    if (declared.length !== cataloged.length || declared.some((toolId, index) => toolId !== cataloged[index])) {
      context.addIssue({ code: 'custom', path: ['tools'], message: 'Catalog tools must exactly match manifest declarations' })
    }
    const declaredExecutors = 'executors' in declaration.contributes
      ? (declaration.contributes.executors ?? []).map((executor) => executor.id).sort()
      : []
    const catalogedExecutors = (entry.executors ?? []).map((executor) => executor.id).sort()
    if (declaredExecutors.length !== catalogedExecutors.length
      || declaredExecutors.some((executorId, index) => executorId !== catalogedExecutors[index])) {
      context.addIssue({ code: 'custom', path: ['executors'], message: 'Catalog executors must exactly match manifest declarations' })
    }
  } else if (entry.tools.length > 0) {
    context.addIssue({ code: 'custom', path: ['tools'], message: 'Catalog tools require a valid manifest' })
  } else if ((entry.executors?.length ?? 0) > 0) {
    context.addIssue({ code: 'custom', path: ['executors'], message: 'Catalog executors require a valid manifest' })
  }
  if (entry.status === 'ready' && (!entry.manifest || !entry.provenance)) {
    context.addIssue({ code: 'custom', path: ['status'], message: 'Ready extensions require a valid manifest and provenance' })
  }
})

export const extensionCatalogSchema = z.object({
  version: z.literal(1),
  revision: digestSchema,
  entries: z.array(extensionCatalogEntrySchema).max(MAX_EXTENSIONS)
    .refine((entries) => uniqueBy(entries, (entry) => entry.source.installationId), 'Installation identifiers must be unique'),
}).strict()

export type ExtensionCatalog = z.infer<typeof extensionCatalogSchema>
export type ExtensionCatalogEntry = z.infer<typeof extensionCatalogEntrySchema>
