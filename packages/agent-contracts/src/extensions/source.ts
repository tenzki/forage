import { z } from 'zod'
import { extensionInstallationIdSchema } from './identifiers'
import { boundedPathSchema, canonicalPathSchema, semverSchema } from './shared'

const npmSpecSchema = z.string().trim().min(1).max(500)
  .regex(/^(?:npm:)?(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*(?:@[^\s]+)?$/i, 'Invalid npm package specification')
const gitUrlSchema = z.string().trim().min(1).max(2_000).refine((value) => {
  if (/^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:[A-Za-z0-9._~/-]+$/.test(value)) return true
  try {
    const parsed = new URL(value)
    if (parsed.password) return false
    if (parsed.protocol === 'https:') return !parsed.username
    return parsed.protocol === 'ssh:'
  } catch {
    return false
  }
}, 'Git sources must use HTTPS or SSH')
const gitRefSchema = z.string().trim().min(1).max(200)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._/+@{}-]*$/, 'Invalid Git ref')
  .refine((value) => !value.includes('..') && !value.includes('@{') && !value.endsWith('.') && !value.endsWith('.lock'), 'Invalid Git ref')

export const extensionSourceRequestSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('local'), path: boundedPathSchema }).strict(),
  z.object({ kind: z.literal('npm'), spec: npmSpecSchema }).strict(),
  z.object({
    kind: z.literal('git'),
    url: gitUrlSchema,
    ref: gitRefSchema.optional(),
  }).strict(),
])

export const extensionSourceSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('drop-in'),
    installationId: extensionInstallationIdSchema,
    directoryName: z.string().min(1).max(255).regex(/^[^/\\]+$/),
    canonicalPath: canonicalPathSchema,
  }).strict(),
  z.object({
    kind: z.literal('local'),
    installationId: extensionInstallationIdSchema,
    requestedPath: boundedPathSchema,
    canonicalPath: canonicalPathSchema,
  }).strict(),
  z.object({
    kind: z.literal('npm'),
    installationId: extensionInstallationIdSchema,
    spec: npmSpecSchema,
    resolvedVersion: semverSchema,
    canonicalPath: canonicalPathSchema,
  }).strict(),
  z.object({
    kind: z.literal('git'),
    installationId: extensionInstallationIdSchema,
    url: gitUrlSchema,
    requestedRef: gitRefSchema.optional(),
    resolvedCommit: z.string().regex(/^[a-f0-9]{40}$/i),
    canonicalPath: canonicalPathSchema,
  }).strict(),
])

export type ExtensionSourceRequest = z.infer<typeof extensionSourceRequestSchema>
export type ExtensionSource = z.infer<typeof extensionSourceSchema>
