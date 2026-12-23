import { z } from 'zod'
import { extensionIdSchema, extensionInstallationIdSchema } from './identifiers'
import { MAX_EXTENSIONS, MAX_SETTINGS, nonSecretSettingValueSchema, settingKeySchema, uniqueBy } from './shared'
import { extensionSourceRequestSchema, extensionSourceSchema } from './source'

export const extensionSecretReferenceSchema = z.string().trim().min(1).max(300)
  .regex(
    /^forage-extension\/[A-Za-z0-9][A-Za-z0-9._:-]*\/[a-z][a-z0-9_]*$/,
    'Invalid extension secret reference',
  )

export const extensionSourceConfigurationSchema = z.object({
  installationId: extensionInstallationIdSchema,
  source: extensionSourceRequestSchema,
  enabled: z.boolean(),
  trust: z.object({
    accepted: z.boolean(),
    extensionId: extensionIdSchema.optional(),
  }).strict(),
  settings: z.record(settingKeySchema, nonSecretSettingValueSchema)
    .refine((settings) => Object.keys(settings).length <= MAX_SETTINGS, 'Too many extension settings'),
  secretReferences: z.record(settingKeySchema, extensionSecretReferenceSchema)
    .refine((references) => Object.keys(references).length <= MAX_SETTINGS, 'Too many extension secret references')
    .optional(),
  resolvedSource: extensionSourceSchema.optional(),
}).strict().refine(
  (source) => !source.enabled || source.trust.accepted,
  { path: ['enabled'], message: 'An extension cannot be enabled before trust is accepted' },
).refine(
  (source) => !source.trust.accepted || source.trust.extensionId !== undefined,
  { path: ['trust', 'extensionId'], message: 'Accepted trust must be bound to an extension identity' },
).superRefine((source, context) => {
  for (const [key, reference] of Object.entries(source.secretReferences ?? {})) {
    if (reference !== `forage-extension/${source.installationId}/${key}`) {
      context.addIssue({
        code: 'custom',
        path: ['secretReferences', key],
        message: 'Secret reference must be scoped to its installation and setting key',
      })
    }
  }
  if (source.resolvedSource) {
    if (source.resolvedSource.installationId !== source.installationId) {
      context.addIssue({
        code: 'custom',
        path: ['resolvedSource', 'installationId'],
        message: 'Resolved source installation id must match its configuration',
      })
    }
    if (source.resolvedSource.kind !== source.source.kind) {
      context.addIssue({
        code: 'custom',
        path: ['resolvedSource', 'kind'],
        message: 'Resolved source kind must match its request',
      })
    }
  }
  if ((source.source.kind === 'npm' || source.source.kind === 'git') && !source.resolvedSource) {
    context.addIssue({
      code: 'custom',
      path: ['resolvedSource'],
      message: 'Managed sources require resolved installation metadata',
    })
  }
})

export type ExtensionSourceConfiguration = z.infer<typeof extensionSourceConfigurationSchema>

export const extensionConfigurationSchema = z.object({
  version: z.literal(1),
  revision: z.number().int().nonnegative(),
  sources: z.array(extensionSourceConfigurationSchema).max(MAX_EXTENSIONS)
    .refine((sources) => uniqueBy(sources, (source) => source.installationId), 'Installation identifiers must be unique'),
}).strict()

export type ExtensionConfiguration = z.infer<typeof extensionConfigurationSchema>
