import { z } from 'zod'
import { extensionSkillRunInputSchema } from './extension-skill-run'
import { runInputSchema } from './run-input'

export const runSnapshotSchema = z.union([runInputSchema, extensionSkillRunInputSchema])
export type RunSnapshot = z.infer<typeof runSnapshotSchema>

const SECRET_KEY = /(?:^|_)(?:api_?key|access_?token|refresh_?token|password|authorization|secret)(?:$|_)/i

function assertSecretFree(value: unknown, path = '$'): void {
  if (Array.isArray(value)) {
    value.forEach((entry, index) => assertSecretFree(entry, `${path}[${index}]`))
    return
  }
  if (!value || typeof value !== 'object') return
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (SECRET_KEY.test(key)) throw new Error(`Run snapshot contains a secret field at ${path}.${key}`)
    assertSecretFree(entry, `${path}.${key}`)
  }
}

export function parseRunSnapshot(serialized: string): RunSnapshot {
  if (serialized.length > 500_000) throw new Error('Run snapshot is too large')
  const value: unknown = JSON.parse(serialized)
  assertSecretFree(value)
  return runSnapshotSchema.parse(value)
}
