import { z } from 'zod'

/** Primitives shared by the contract modules. Only `runtimeIdSchema` is part of the package entry. */

export const MAX_NODE_TEXT_CHARS = 20_000

export const runtimeIdSchema = z.string().trim().min(1).max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/, 'Invalid identifier')
export const definitionIdSchema = z.string().trim().min(1).max(64)
  .regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/, 'Invalid definition identifier')
export const toolIdSchema = z.string().trim().min(1).max(64)
  .regex(/^[a-z][a-z0-9_]*$/, 'Invalid tool identifier')
export const uniqueToolIdsSchema = z.array(toolIdSchema).max(64)
  .refine((ids) => new Set(ids).size === ids.length, 'Tool identifiers must be unique')

const sourcePropertiesSchema = z.record(z.string().max(100), z.string().max(2_000))
  .refine((properties) => Object.keys(properties).length <= 20, 'Too many source properties')

export const runSourceSchema = z.object({
  nodeId: runtimeIdSchema.optional(),
  text: z.string().max(100_000).optional(),
  properties: sourcePropertiesSchema.optional(),
}).strict()
export const runTargetSchema = z.object({ parentId: runtimeIdSchema }).strict()
