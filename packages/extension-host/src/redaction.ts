import { redactSecrets, redactStrings } from '@forage/pi-runtime/redaction'
import type { ExtensionLogEntry, ExtensionProgress } from '@forage/extension-api'

const MAX_TEXT_CHARS = 2_000

/** Extension-observable text: known secrets removed by the shared redactor, then bounded. */
export function sanitizeExtensionText(value: string, secrets: readonly (string | undefined)[]): string {
  return redactSecrets(value, secrets, { marker: '[REDACTED]' }).slice(0, MAX_TEXT_CHARS)
}

/** Every string and object key of a JSON-like value an extension made observable. */
export function sanitizeExtensionValue(value: unknown, secrets: readonly (string | undefined)[]): unknown {
  return redactStrings(value, (text) => sanitizeExtensionText(text, secrets), { keys: true })
}

export function sanitizeExtensionProgress(value: ExtensionProgress, secrets: readonly string[]): unknown {
  if (!value || typeof value !== 'object') return value
  return {
    ...value,
    ...(typeof value.message === 'string' ? { message: sanitizeExtensionText(value.message, secrets) } : {}),
  }
}

export function sanitizeExtensionLog(value: ExtensionLogEntry, secrets: readonly string[]): unknown {
  if (!value || typeof value !== 'object') return value
  return {
    ...value,
    ...(typeof value.message === 'string' ? { message: sanitizeExtensionText(value.message, secrets) } : {}),
    ...(value.data === undefined ? {} : { data: sanitizeExtensionValue(value.data, secrets) }),
  }
}
