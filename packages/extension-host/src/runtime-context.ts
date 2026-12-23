import { readFile, realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import type { ExtensionCatalogEntry, ExtensionSourceConfiguration } from '@forage/agent-contracts'
import type { ExtensionSettingValue } from '@forage/extension-api'
import { ExtensionRuntimeError } from './errors'
import { isWithin, sha256 } from './paths'

/** What an extension is admitted with: verified entry files, declared settings and declared secrets. */

export async function verifyEntryFiles(entry: ExtensionCatalogEntry): Promise<void> {
  const manifest = entry.manifest!
  const provenance = entry.provenance!
  const root = await realpath(entry.source.canonicalPath)
  const manifestPath = await realpath(path.join(root, 'forage.extension.json'))
  const entryPath = await realpath(path.resolve(root, manifest.entry.slice(2)))
  if (!isWithin(root, manifestPath) || !isWithin(root, entryPath) || !(await stat(entryPath)).isFile()) {
    throw new ExtensionRuntimeError('source_ownership_changed', 'The admitted extension path no longer belongs to its source directory.')
  }
  const sourceRevision = sha256(await readFile(manifestPath))
  const entryDigest = sha256(await readFile(entryPath))
  if (sourceRevision !== provenance.sourceRevision || entryDigest !== provenance.entryDigest) {
    throw new ExtensionRuntimeError('stale_extension_revision', 'Extension files changed after admission; reload and retry against the current catalog.')
  }
}

export function configuredSettings(
  declarations: NonNullable<ExtensionCatalogEntry['manifest']>['contributes']['settings'],
  configuration?: ExtensionSourceConfiguration,
): Record<string, ExtensionSettingValue> {
  const output: Record<string, ExtensionSettingValue> = {}
  for (const declaration of declarations) {
    if (declaration.type === 'secret') continue
    const configured = configuration?.settings[declaration.key]
    if (configured !== undefined) output[declaration.key] = configured
    else if ('default' in declaration && declaration.default !== undefined) output[declaration.key] = declaration.default
  }
  return output
}

export function declaredSecrets(
  declarations: NonNullable<ExtensionCatalogEntry['manifest']>['contributes']['settings'],
  values: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined> {
  return Object.fromEntries(declarations.filter((setting) => setting.type === 'secret').map((setting) => [setting.key, values[setting.key]]))
}

export function declaredExecutionSettings(
  declarations: NonNullable<ExtensionCatalogEntry['manifest']>['contributes']['settings'],
  values: Readonly<Record<string, ExtensionSettingValue>>,
): Record<string, ExtensionSettingValue> {
  const allowed = new Set(declarations.filter((setting) => setting.type !== 'secret').map((setting) => setting.key))
  return Object.fromEntries(Object.entries(values).filter(([key]) => allowed.has(key)))
}

export function immutableClone<T>(value: T): T {
  const clone = structuredClone(value)
  const freeze = (entry: unknown): void => {
    if (!entry || typeof entry !== 'object' || Object.isFrozen(entry)) return
    Object.freeze(entry)
    Object.values(entry).forEach(freeze)
  }
  freeze(clone)
  return clone
}
