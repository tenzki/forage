import { z } from 'zod'
import type { ExtensionManifest } from '@forage/extension-api'
import {
  extensionExecutorIdSchema,
  extensionHookNameSchema,
  extensionIdSchema,
  extensionToolIdSchema,
} from './identifiers'
import { MAX_EXECUTORS, MAX_SETTINGS, MAX_TOOLS, semverSchema, settingKeySchema, uniqueBy } from './shared'
import { extensionSkillConfigurationFormSchema } from './skill-configuration'

const MAX_MANIFEST_CHARS = 64_000

function isConfinedEntryPath(value: string): boolean {
  if (!value.startsWith('./') || value.includes('\\') || value.includes('\0')) return false
  const segments = value.slice(2).split('/')
  return segments.length > 0 && segments.every((segment) => segment !== '' && segment !== '.' && segment !== '..')
}

export const extensionEntryPathSchema = z.string().trim().min(3).max(500)
  .refine(isConfinedEntryPath, 'Entry must be a confined ./ path without traversal')
  .refine(
    (value) => /\.(?:c|m)?(?:js|ts)$/.test(value),
    'Entry must point to a JavaScript or TypeScript module',
  )

export const extensionToolContributionSchema = z.object({
  id: extensionToolIdSchema,
  name: z.string().trim().min(1).max(80),
  description: z.string().trim().min(1).max(500),
}).strict()

export const extensionSkillExecutorContributionSchema = z.object({
  id: extensionExecutorIdSchema,
  name: z.string().trim().min(1).max(80),
  description: z.string().trim().min(1).max(500),
  allowEmptyPrompt: z.boolean().optional(),
  configuration: extensionSkillConfigurationFormSchema,
}).strict()

const settingBase = {
  key: settingKeySchema,
  label: z.string().trim().min(1).max(100),
  description: z.string().trim().min(1).max(500).optional(),
  required: z.boolean().optional(),
}

export const extensionSettingDeclarationSchema = z.discriminatedUnion('type', [
  z.object({
    ...settingBase,
    type: z.literal('string'),
    default: z.string().max(10_000).optional(),
  }).strict(),
  z.object({
    ...settingBase,
    type: z.literal('multiline'),
    default: z.string().max(20_000).optional(),
  }).strict(),
  z.object({
    ...settingBase,
    type: z.literal('number'),
    minimum: z.number().finite().optional(),
    maximum: z.number().finite().optional(),
    default: z.number().finite().optional(),
  }).strict().refine(
    (setting) => setting.minimum === undefined || setting.maximum === undefined || setting.minimum <= setting.maximum,
    { message: 'Setting minimum cannot exceed maximum' },
  ).refine(
    (setting) => setting.default === undefined
      || (setting.minimum === undefined || setting.default >= setting.minimum)
      && (setting.maximum === undefined || setting.default <= setting.maximum),
    { message: 'Setting default must be inside its declared range' },
  ),
  z.object({
    ...settingBase,
    type: z.literal('boolean'),
    default: z.boolean().optional(),
  }).strict(),
  z.object({
    ...settingBase,
    type: z.literal('select'),
    options: z.array(z.object({
      value: z.string().min(1).max(200),
      label: z.string().trim().min(1).max(100),
    }).strict()).min(1).max(50)
      .refine((options) => uniqueBy(options, (option) => option.value), 'Select values must be unique'),
    default: z.string().min(1).max(200).optional(),
  }).strict().refine(
    (setting) => setting.default === undefined || setting.options.some((option) => option.value === setting.default),
    { message: 'Setting default must match a declared option' },
  ),
  z.object({
    ...settingBase,
    type: z.literal('secret'),
  }).strict(),
])

export const extensionManifestSchema: z.ZodType<ExtensionManifest> = z.object({
  id: extensionIdSchema,
  name: z.string().trim().min(1).max(100),
  version: semverSchema,
  description: z.string().trim().min(1).max(1_000),
  entry: extensionEntryPathSchema,
  contributes: z.object({
    tools: z.array(extensionToolContributionSchema).max(MAX_TOOLS)
      .refine((tools) => uniqueBy(tools, (tool) => tool.id), 'Tool identifiers must be unique'),
    hooks: z.array(extensionHookNameSchema).max(2)
      .refine((hooks) => new Set(hooks).size === hooks.length, 'Hook names must be unique'),
    settings: z.array(extensionSettingDeclarationSchema).max(MAX_SETTINGS)
      .refine((settings) => uniqueBy(settings, (setting) => setting.key), 'Setting keys must be unique'),
    executors: z.array(extensionSkillExecutorContributionSchema).max(MAX_EXECUTORS)
      .refine((executors) => uniqueBy(executors, (executor) => executor.id), 'Executor identifiers must be unique')
      .optional(),
  }).strict(),
}).strict()

export function parseExtensionManifest(serialized: string): ExtensionManifest {
  if (serialized.length > MAX_MANIFEST_CHARS) throw new Error('Extension manifest is too large')
  return extensionManifestSchema.parse(JSON.parse(serialized) as unknown)
}
