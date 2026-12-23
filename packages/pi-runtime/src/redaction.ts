/**
 * The one redactor shared by the Pi runtime, the extension host, the MCP host and the desktop
 * sidecar. It has no imports, so `@forage/pi-runtime/redaction` can be loaded by a process that
 * must stay small (the extension worker) without pulling in the agent runtime.
 */

export interface SecretRedaction {
  /** Replacement text. Defaults to `[redacted]`. */
  marker?: string
  /** Secrets shorter than this are left alone, to avoid shredding ordinary text. Defaults to 1. */
  minimumLength?: number
}

/** Replace every known secret value in `text`. Longest first, so a secret containing another never leaves a tail. */
export function redactSecrets(text: string, secrets: readonly (string | undefined)[], options: SecretRedaction = {}): string {
  const marker = options.marker ?? '[redacted]'
  const minimum = Math.max(1, options.minimumLength ?? 1)
  const known = secrets.filter((secret): secret is string => typeof secret === 'string' && secret.length >= minimum)
  let value = text
  for (const secret of [...known].sort((left, right) => right.length - left.length)) value = value.split(secret).join(marker)
  return value
}

/** Credential shapes that are removed even when the value is not a known secret. */
export function redactCredentialPatterns(text: string): string {
  return text
    .replace(/(?:\bsk-[A-Za-z0-9_-]{16,}|\bBearer\s+\S+)/gi, '[redacted]')
    .replace(/((?:refresh[_-]?token|access[_-]?token|api[_-]?key|device[_-]?code)\s*[=:]\s*)[^\s,;"']+/gi, '$1[redacted]')
}

export function redactCredentialText(text: string, secrets: readonly string[] = []): string {
  return redactCredentialPatterns(redactSecrets(text, secrets, { minimumLength: 8 }))
}

/** Apply `redact` to every string in a JSON-like value; with `keys`, to object keys as well. */
export function redactStrings<T>(value: T, redact: (text: string) => string, options: { keys?: boolean } = {}): T {
  if (typeof value === 'string') return redact(value) as T
  if (Array.isArray(value)) return value.map((item) => redactStrings(item, redact, options)) as T
  if (value && typeof value === 'object') return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [options.keys ? redact(key) : key, redactStrings(item, redact, options)]),
  ) as T
  return value
}

/** Redact before values reach the Harness, including live partials and tool intents. */
export function redactValue<T>(value: T, secrets: readonly string[], partial = false): T {
  return redactStrings(value, (raw) => {
    let text = redactCredentialText(raw, secrets)
    // A live partial must not persist most of a credential just because its last
    // bytes have not arrived. Hold any meaningful suffix matching a known prefix.
    if (partial) for (const secret of secrets) {
      if (secret.length < 8) continue
      for (let size = Math.min(secret.length - 1, text.length); size >= 4; size -= 1) {
        if (text.endsWith(secret.slice(0, size))) { text = `${text.slice(0, -size)}[redacted]`; break }
      }
    }
    return text
  })
}
