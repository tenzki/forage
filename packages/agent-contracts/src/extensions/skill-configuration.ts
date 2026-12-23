import { z } from 'zod'
import type { ExtensionJsonObject, ExtensionSkillConfigurationField } from '@forage/extension-api'
import { extensionJsonObjectSchema } from './json'
import { settingKeySchema, uniqueBy } from './shared'

const MAX_FORM_FIELDS = 100
const MAX_FORM_BRANCHES = 32
const MAX_FORM_DEPTH = 6

const formFieldBase = {
  key: settingKeySchema,
  label: z.string().trim().min(1).max(100),
  description: z.string().trim().min(1).max(500).optional(),
  required: z.boolean().optional(),
}
const stringFormField = (type: 'text' | 'multiline') => z.object({
  ...formFieldBase,
  type: z.literal(type),
  default: z.string().max(type === 'text' ? 10_000 : 20_000).optional(),
  minLength: z.number().int().nonnegative().max(20_000).optional(),
  maxLength: z.number().int().positive().max(20_000).optional(),
}).strict().refine(
  (field) => field.minLength === undefined || field.maxLength === undefined || field.minLength <= field.maxLength,
  'Minimum length cannot exceed maximum length',
)

export const extensionSkillConfigurationFieldSchema: z.ZodType<ExtensionSkillConfigurationField> = z.lazy(() => z.discriminatedUnion('type', [
  stringFormField('text'),
  stringFormField('multiline'),
  z.object({
    ...formFieldBase,
    type: z.literal('number'),
    default: z.number().finite().optional(),
    minimum: z.number().finite().optional(),
    maximum: z.number().finite().optional(),
    integer: z.boolean().optional(),
  }).strict().refine(
    (field) => field.minimum === undefined || field.maximum === undefined || field.minimum <= field.maximum,
    'Minimum cannot exceed maximum',
  ).refine(
    (field) => field.default === undefined
      || (field.minimum === undefined || field.default >= field.minimum)
      && (field.maximum === undefined || field.default <= field.maximum)
      && (!field.integer || Number.isInteger(field.default)),
    'Default must satisfy the declared numeric bounds',
  ),
  z.object({ ...formFieldBase, type: z.literal('boolean'), default: z.boolean().optional() }).strict(),
  z.object({
    ...formFieldBase,
    type: z.literal('choice'),
    options: z.array(z.object({
      value: z.string().min(1).max(200),
      label: z.string().trim().min(1).max(100),
      description: z.string().trim().min(1).max(500).optional(),
    }).strict()).min(1).max(50)
      .refine((options) => uniqueBy(options, (option) => option.value), 'Choice values must be unique'),
    default: z.string().min(1).max(200).optional(),
  }).strict().refine(
    (field) => field.default === undefined || field.options.some((option) => option.value === field.default),
    'Default must match a declared choice',
  ),
  z.object({
    ...formFieldBase,
    type: z.literal('object'),
    fields: z.array(extensionSkillConfigurationFieldSchema).min(1).max(MAX_FORM_FIELDS),
  }).strict(),
  z.object({
    ...formFieldBase,
    type: z.literal('repeat'),
    minimumItems: z.number().int().nonnegative().max(50).optional(),
    maximumItems: z.number().int().positive().max(50),
    fields: z.array(extensionSkillConfigurationFieldSchema).min(1).max(MAX_FORM_FIELDS),
  }).strict().refine(
    (field) => field.minimumItems === undefined || field.minimumItems <= field.maximumItems,
    'Minimum items cannot exceed maximum items',
  ),
]))

function validateFormFields(
  fields: readonly ExtensionSkillConfigurationField[],
  context: z.RefinementCtx,
  path: Array<string | number>,
  state: { count: number },
  depth = 1,
): void {
  if (depth > MAX_FORM_DEPTH) {
    context.addIssue({ code: 'custom', path, message: `Configuration form exceeds maximum depth of ${MAX_FORM_DEPTH}` })
    return
  }
  const keys = new Set<string>()
  fields.forEach((field, index) => {
    state.count += 1
    if (keys.has(field.key)) context.addIssue({ code: 'custom', path: [...path, index, 'key'], message: `Duplicate field key: ${field.key}` })
    keys.add(field.key)
    if (field.type === 'object' || field.type === 'repeat') {
      validateFormFields(field.fields, context, [...path, index, 'fields'], state, depth + 1)
    }
  })
}

export const extensionSkillConfigurationFormSchema = z.object({
  fields: z.array(extensionSkillConfigurationFieldSchema).max(MAX_FORM_FIELDS),
  branches: z.array(z.object({
    when: z.object({
      field: settingKeySchema,
      equals: z.union([z.string().max(20_000), z.number().finite(), z.boolean(), z.null()]),
    }).strict(),
    fields: z.array(extensionSkillConfigurationFieldSchema).min(1).max(MAX_FORM_FIELDS),
  }).strict()).max(MAX_FORM_BRANCHES).optional(),
}).strict().superRefine((form, context) => {
  const state = { count: 0 }
  validateFormFields(form.fields, context, ['fields'], state)
  form.branches?.forEach((branch, index) => validateFormFields(branch.fields, context, ['branches', index, 'fields'], state))
  if (state.count > MAX_FORM_FIELDS) context.addIssue({ code: 'custom', message: `Configuration form exceeds ${MAX_FORM_FIELDS} fields` })
  const rootKeys = new Set(form.fields.map((field) => field.key))
  form.branches?.forEach((branch, index) => {
    if (!rootKeys.has(branch.when.field)) {
      context.addIssue({ code: 'custom', path: ['branches', index, 'when', 'field'], message: 'Conditional field must reference a top-level field' })
    }
  })
})

export interface ExtensionSkillConfigurationValidationIssue {
  path: Array<string | number>
  message: string
}

export function validateExtensionSkillConfiguration(
  formValue: unknown,
  configurationValue: unknown,
): { valid: true } | { valid: false; issues: ExtensionSkillConfigurationValidationIssue[] } {
  const form = extensionSkillConfigurationFormSchema.parse(formValue)
  const configuration = extensionJsonObjectSchema.parse(configurationValue)
  const issues: ExtensionSkillConfigurationValidationIssue[] = []
  const activeFields = [
    ...form.fields,
    ...(form.branches ?? []).flatMap((branch) => configuration[branch.when.field] === branch.when.equals ? branch.fields : []),
  ]
  const validateFields = (
    fields: readonly ExtensionSkillConfigurationField[],
    value: ExtensionJsonObject,
    path: Array<string | number>,
    retainedFields: readonly ExtensionSkillConfigurationField[] = [],
  ): void => {
    const declared = new Set([...fields, ...retainedFields].map((field) => field.key))
    Object.keys(value).filter((key) => !declared.has(key)).forEach((key) => issues.push({ path: [...path, key], message: 'Unknown configuration field.' }))
    fields.forEach((field) => {
      const fieldValue = value[field.key]
      const fieldPath = [...path, field.key]
      if (fieldValue === undefined) {
        if (field.required) issues.push({ path: fieldPath, message: 'This field is required.' })
        return
      }
      if (field.type === 'text' || field.type === 'multiline') {
        if (typeof fieldValue !== 'string'
          || (field.minLength !== undefined && fieldValue.length < field.minLength)
          || (field.maxLength !== undefined && fieldValue.length > field.maxLength)) {
          issues.push({ path: fieldPath, message: 'Value does not satisfy the declared text bounds.' })
        }
      } else if (field.type === 'number') {
        if (typeof fieldValue !== 'number' || !Number.isFinite(fieldValue)
          || (field.minimum !== undefined && fieldValue < field.minimum)
          || (field.maximum !== undefined && fieldValue > field.maximum)
          || (field.integer && !Number.isInteger(fieldValue))) {
          issues.push({ path: fieldPath, message: 'Value does not satisfy the declared numeric bounds.' })
        }
      } else if (field.type === 'boolean') {
        if (typeof fieldValue !== 'boolean') issues.push({ path: fieldPath, message: 'Expected a boolean.' })
      } else if (field.type === 'choice') {
        if (typeof fieldValue !== 'string' || !field.options.some((option) => option.value === fieldValue)) {
          issues.push({ path: fieldPath, message: 'Value is not a declared choice.' })
        }
      } else if (field.type === 'object') {
        if (!fieldValue || typeof fieldValue !== 'object' || Array.isArray(fieldValue)) issues.push({ path: fieldPath, message: 'Expected an object.' })
        else validateFields(field.fields, fieldValue as ExtensionJsonObject, fieldPath)
      } else if (field.type === 'repeat') {
        if (!Array.isArray(fieldValue)
          || (field.minimumItems !== undefined && fieldValue.length < field.minimumItems)
          || fieldValue.length > field.maximumItems) {
          issues.push({ path: fieldPath, message: 'Repeated group does not satisfy its item bounds.' })
        } else fieldValue.forEach((item, index) => {
          if (!item || typeof item !== 'object' || Array.isArray(item)) issues.push({ path: [...fieldPath, index], message: 'Expected an object.' })
          else validateFields(field.fields, item as ExtensionJsonObject, [...fieldPath, index])
        })
      }
    })
  }
  validateFields(activeFields, configuration, [], (form.branches ?? []).flatMap((branch) => branch.fields))
  return issues.length ? { valid: false, issues: issues.slice(0, 100) } : { valid: true }
}
