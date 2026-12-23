import { z } from 'zod'
import { extensionCatalogEntrySchema, extensionCatalogSchema, extensionDiagnosticSchema } from './catalog'
import { extensionConfigurationSchema, extensionSecretReferenceSchema } from './configuration'
import { extensionInstallationIdSchema } from './identifiers'
import { MAX_DIAGNOSTICS, MAX_SETTINGS, canonicalPathSchema, nonSecretSettingValueSchema, settingKeySchema } from './shared'
import { extensionSourceRequestSchema } from './source'

const managementRequestBase = {
  version: z.literal(1),
  kind: z.literal('request'),
  requestId: extensionInstallationIdSchema,
}
const installationOperation = <T extends string>(operation: T) => z.object({
  ...managementRequestBase,
  operation: z.literal(operation),
  installationId: extensionInstallationIdSchema,
}).strict()

export const extensionManagementOperationSchema = z.enum([
  'inventory',
  'preview_install',
  'validate',
  'configuration_status',
  'configure',
  'install',
  'enable',
  'disable',
  'reload',
  'check_updates',
  'update',
  'remove',
])

export const extensionManagementRequestSchema = z.discriminatedUnion('operation', [
  z.object({ ...managementRequestBase, operation: z.literal('inventory') }).strict(),
  z.object({
    ...managementRequestBase,
    operation: z.literal('preview_install'),
    source: extensionSourceRequestSchema,
  }).strict(),
  installationOperation('validate'),
  installationOperation('configuration_status'),
  z.object({
    ...managementRequestBase,
    operation: z.literal('configure'),
    installationId: extensionInstallationIdSchema,
    settings: z.record(settingKeySchema, nonSecretSettingValueSchema)
      .refine((settings) => Object.keys(settings).length <= MAX_SETTINGS, 'Too many extension settings'),
    secretReferences: z.record(settingKeySchema, extensionSecretReferenceSchema)
      .refine((references) => Object.keys(references).length <= MAX_SETTINGS, 'Too many extension secret references'),
  }).strict(),
  z.object({
    ...managementRequestBase,
    operation: z.literal('install'),
    source: extensionSourceRequestSchema,
    previewId: extensionInstallationIdSchema.optional(),
  }).strict(),
  z.object({
    ...managementRequestBase,
    operation: z.literal('enable'),
    installationId: extensionInstallationIdSchema,
    trustAccepted: z.literal(true),
  }).strict(),
  installationOperation('disable'),
  installationOperation('reload'),
  installationOperation('check_updates'),
  installationOperation('update'),
  installationOperation('remove'),
])

const managementSuccessSchema = z.object({
  version: z.literal(1),
  kind: z.literal('response'),
  requestId: extensionInstallationIdSchema,
  operation: extensionManagementOperationSchema,
  ok: z.literal(true),
  catalog: extensionCatalogSchema.optional(),
  configuration: extensionConfigurationSchema.optional(),
  extensionsDirectory: canonicalPathSchema.optional(),
  entry: extensionCatalogEntrySchema.optional(),
  removedInstallationId: extensionInstallationIdSchema.optional(),
  update: z.object({
    available: z.boolean(),
    revision: z.string().trim().min(1).max(200).optional(),
  }).strict().optional(),
  preview: z.object({
    previewId: extensionInstallationIdSchema,
    requestedSource: extensionSourceRequestSchema,
    entry: extensionCatalogEntrySchema,
  }).strict().optional(),
}).strict().refine(
  (response) => [response.catalog, response.entry, response.removedInstallationId, response.update, response.preview]
    .filter((value) => value !== undefined).length === 1,
  'Successful management responses must contain exactly one result',
).refine(
  (response) => response.operation === 'inventory'
    ? response.catalog !== undefined && response.configuration !== undefined && response.extensionsDirectory !== undefined
    : response.operation === 'remove'
      ? response.removedInstallationId !== undefined
      : response.operation === 'preview_install'
        ? response.preview !== undefined
      : response.operation === 'check_updates'
        ? response.update !== undefined
        : response.entry !== undefined,
  'Management response result does not match its operation',
)
const managementFailureSchema = z.object({
  version: z.literal(1),
  kind: z.literal('response'),
  requestId: extensionInstallationIdSchema,
  operation: extensionManagementOperationSchema,
  ok: z.literal(false),
  diagnostics: z.array(extensionDiagnosticSchema).min(1).max(MAX_DIAGNOSTICS),
}).strict()

export const extensionManagementResponseSchema = z.discriminatedUnion('ok', [
  managementSuccessSchema,
  managementFailureSchema,
])
export const extensionManagementMessageSchema = z.union([
  extensionManagementRequestSchema,
  extensionManagementResponseSchema,
])

export type ExtensionManagementRequest = z.infer<typeof extensionManagementRequestSchema>
export type ExtensionManagementResponse = z.infer<typeof extensionManagementResponseSchema>
