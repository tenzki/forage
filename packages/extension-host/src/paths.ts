import { createHash } from 'node:crypto'
import { stat } from 'node:fs/promises'
import path from 'node:path'

/** The one set of path helpers for the extension host and the processes built on it. */

/** True when `candidate` is `root` or lies inside it. Both must already be resolved. */
export function isWithin(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate)
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
}

/** Forward-slash form of a platform path, as stored in configuration and catalogs. */
export function normalizePath(value: string): string {
  return value.split(path.sep).join('/')
}

export async function isFile(value: string): Promise<boolean> {
  try { return (await stat(value)).isFile() } catch { return false }
}

export async function isDirectory(value: string): Promise<boolean> {
  try { return (await stat(value)).isDirectory() } catch { return false }
}

export function sha256(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex')
}

export function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error
}
