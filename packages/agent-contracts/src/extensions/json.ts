import { z } from 'zod'
import type { ExtensionJsonObject, ExtensionJsonValue } from '@forage/extension-api'
import { serializedJsonIsBounded } from './shared'

export const extensionJsonValueSchema: z.ZodType<ExtensionJsonValue> = z.lazy(() => z.union([
  z.null(),
  z.boolean(),
  z.number().finite(),
  z.string().max(50_000),
  z.array(extensionJsonValueSchema).max(1_000),
  z.record(z.string().max(100), extensionJsonValueSchema)
    .refine((value) => Object.keys(value).length <= 100, 'JSON object has too many keys'),
]))

const SECRET_LIKE_KEY = /(?:^|_)(?:api_?key|access_?token|refresh_?token|password|authorization|secret)(?:$|_)/i
const DEVICE_AUTHORITY_KEY = /^(?:path|canonicalpath|requestedpath|sourcepath|entrypath|installpath|installationpath|trust|trusted|truststate|truststatus)$/

function isDeviceAuthorityKey(key: string): boolean {
  return DEVICE_AUTHORITY_KEY.test(key.replace(/[^A-Za-z0-9]/g, '').toLowerCase())
}

function jsonObjectIsPortable(value: unknown, depth = 0, state = { nodes: 0 }): boolean {
  state.nodes += 1
  if (state.nodes > 2_000 || depth > 8) return false
  if (Array.isArray(value)) return value.every((entry) => jsonObjectIsPortable(entry, depth + 1, state))
  if (!value || typeof value !== 'object') return true
  return Object.entries(value as Record<string, unknown>).every(([key, entry]) => (
    !SECRET_LIKE_KEY.test(key) && !isDeviceAuthorityKey(key) && jsonObjectIsPortable(entry, depth + 1, state)
  ))
}
export const extensionJsonObjectSchema: z.ZodType<ExtensionJsonObject> = z.record(
  z.string().min(1).max(100),
  extensionJsonValueSchema,
).refine((value) => Object.keys(value).length <= 100, 'JSON object has too many keys')
  .refine(
    (value) => jsonObjectIsPortable(value),
    'Portable configuration exceeds JSON depth/count bounds or contains a secret, device path, or trust field',
  )
  .refine((value) => serializedJsonIsBounded(value), 'JSON object is too large')
