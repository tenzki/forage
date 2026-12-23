import { z } from 'zod'

/** Limits and primitives shared by the extension contract modules. Not part of the package entry. */

export const MAX_JSON_CHARS = 100_000
export const MAX_DIAGNOSTICS = 100
export const MAX_EXTENSIONS = 128
export const MAX_TOOLS = 64
export const MAX_SETTINGS = 64
export const MAX_EXECUTORS = 32

export const settingKeySchema = z.string().trim().min(1).max(64)
  .regex(/^[a-z][a-z0-9_]*$/, 'Invalid setting key')
export const semverSchema = z.string().trim().max(100)
  .regex(
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/,
    'Version must be valid semantic versioning',
  )
export const digestSchema = z.string().regex(/^[a-f0-9]{64}$/, 'Expected a SHA-256 digest')
export const boundedPathSchema = z.string().trim().min(1).max(2_048).refine(
  (value) => !value.includes('\0'),
  'Path contains a null byte',
)
export const canonicalPathSchema = boundedPathSchema.refine(
  (value) => value.startsWith('/') || /^[A-Za-z]:\//.test(value),
  'Resolved paths must be absolute and use forward slashes',
)

export function uniqueBy<T>(values: T[], key: (value: T) => string): boolean {
  const keys = values.map(key)
  return new Set(keys).size === keys.length
}

export const nonSecretSettingValueSchema = z.union([
  z.string().max(20_000),
  z.number().finite(),
  z.boolean(),
])

export function serializedJsonIsBounded(value: unknown, maximum = MAX_JSON_CHARS): boolean {
  try {
    return JSON.stringify(value).length <= maximum
  } catch {
    return false
  }
}
