import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// Desktop layering, lowest first. A file may import from its own layer or a lower one.
// Because the order is total, any directory cycle is also an upward import.
const LAYERS = [
  ['types', 'lib'],
  ['native'],
  ['persistence'],
  ['sync'],
  ['editor'],
  ['application'],
  ['agent'],
  ['store'],
  ['workspace'],
  ['components'],
  ['onboarding'],
  ['(root)'],
] as const

// Known upward imports, as `importer -> imported directory`. This list may only shrink:
// the test fails on a new violation and on an entry that no longer exists.
const TO_FIX: readonly string[] = [
  // Agent execution reads store state directly; dependencies get injected in the strategy split.
  'agent/client.ts -> store',
  'agent/localRunRecovery.ts -> store',
  'agent/serverConfigurationSync.ts -> store',
  'agent/serverRunManager.ts -> store',
  'agent/skillExecution.ts -> store',
  'agent/skillPreview.ts -> store',
  // Editor reaches into agent definitions and a component.
  'editor/contextPreview.ts -> agent',
  'editor/linkCard.tsx -> components',
  // Asset storage validates with an editor module.
  'persistence/assetStore.ts -> editor',
  // Leaf modules that still live at the source root or in onboarding.
  'components/Settings/GeneralSettings.tsx -> (root)',
  'components/Settings/GeneralSettings.tsx -> onboarding',
  'store/settingsStore.ts -> (root)',
]

// Files allowed to import `@tauri-apps/*`. `native/` is always allowed. This list may only shrink.
const NATIVE_ACCESS_TO_FIX: readonly string[] = []

const sourceRoot = dirname(fileURLToPath(import.meta.url))

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) return sourceFiles(path)
    if (!/\.tsx?$/.test(entry.name) || /\.test\.tsx?$/.test(entry.name) || entry.name === 'test-setup.ts') return []
    return [path]
  })
}

function layerOf(path: string): string | null {
  const local = relative(sourceRoot, path)
  if (local.startsWith('..')) return null
  return local.includes('/') ? local.split('/')[0]! : '(root)'
}

function rank(layer: string): number {
  const index = LAYERS.findIndex((group) => (group as readonly string[]).includes(layer))
  if (index < 0) throw new Error(`Directory "${layer}" has no declared layer. Add it to LAYERS in importDirection.test.ts.`)
  return index
}

const importPattern = /(?:\bfrom|\bimport)\s*\(?\s*['"]([^'"]+)['"]/g

export function scan(files: readonly { path: string; contents: string }[]) {
  const upward = new Set<string>()
  const nativeAccess = new Set<string>()
  for (const { path, contents } of files) {
    const from = layerOf(path)
    if (!from) continue
    const local = relative(sourceRoot, path)
    for (const [, specifier] of contents.matchAll(importPattern)) {
      if (specifier.startsWith('@tauri-apps/')) {
        if (from !== 'native') nativeAccess.add(local)
        continue
      }
      if (!specifier.startsWith('.')) continue
      const to = layerOf(resolve(dirname(path), specifier))
      if (!to || to === from) continue
      if (rank(to) > rank(from)) upward.add(`${local} -> ${to}`)
    }
  }
  return { upward: [...upward].sort(), nativeAccess: [...nativeAccess].sort() }
}

function scanSources() {
  return scan(sourceFiles(sourceRoot).map((path) => ({ path, contents: readFileSync(path, 'utf8') })))
}

describe('desktop import direction', () => {
  it('has no upward import outside the to-fix list', () => {
    const { upward } = scanSources()
    expect(upward.filter((entry) => !TO_FIX.includes(entry))).toEqual([])
  })

  it('keeps the to-fix list honest', () => {
    const { upward } = scanSources()
    expect(TO_FIX.filter((entry) => !upward.includes(entry))).toEqual([])
  })

  it('confines native access to the adapter directory and the to-fix list', () => {
    const { nativeAccess } = scanSources()
    expect(nativeAccess.filter((file) => !NATIVE_ACCESS_TO_FIX.includes(file))).toEqual([])
    expect(NATIVE_ACCESS_TO_FIX.filter((file) => !nativeAccess.includes(file))).toEqual([])
  })

  it('detects a new violation', () => {
    const result = scan([
      { path: join(sourceRoot, 'editor', 'example.ts'), contents: "import { Button } from '../components/ui/Button'\n" },
      { path: join(sourceRoot, 'components', 'Example.tsx'), contents: "import { invoke } from '@tauri-apps/api/core'\n" },
    ])
    expect(result.upward).toEqual(['editor/example.ts -> components'])
    expect(result.nativeAccess).toEqual(['components/Example.tsx'])
  })
})
