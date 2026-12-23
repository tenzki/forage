import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import test from 'node:test'

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function readJson(relativePath) {
  return JSON.parse(readFileSync(path.join(repositoryRoot, relativePath), 'utf8'))
}

test('the repository root is only the workspace orchestrator', () => {
  const rootManifest = readJson('package.json')
  const workspace = readFileSync(path.join(repositoryRoot, 'pnpm-workspace.yaml'), 'utf8')

  assert.equal(rootManifest.name, '@forage/workspace')
  assert.equal(rootManifest.packageManager.startsWith('pnpm@'), true)
  assert.equal('workspaces' in rootManifest, false)
  assert.match(workspace, /- apps\/\*/)
  assert.match(workspace, /- packages\/\*/)
  assert.match(workspace, /- extensions\/\*/)
  assert.match(workspace, /- apps\/desktop\/src-tauri\/resources\/pi\/sidecar/)
  assert.equal(existsSync(path.join(repositoryRoot, 'package-lock.json')), false)
  assert.equal(
    existsSync(path.join(repositoryRoot, 'apps/desktop/src-tauri/resources/pi/sidecar/package-lock.json')),
    false,
  )
  assert.match(rootManifest.scripts.dev, /dev:infra/)
  assert.match(rootManifest.scripts.dev, /turbo run dev/)
  assert.match(rootManifest.scripts['server:bootstrap'], /dev:infra/)
})

test('the desktop owns its frontend and Tauri sources', () => {
  assert.equal(
    existsSync(path.join(repositoryRoot, 'apps/desktop/package.json')),
    true,
    'apps/desktop/package.json must exist',
  )

  const desktopManifest = readJson('apps/desktop/package.json')
  assert.equal(desktopManifest.name, '@forage/desktop')
  assert.equal(existsSync(path.join(repositoryRoot, 'apps/desktop/src')), true)
  assert.equal(existsSync(path.join(repositoryRoot, 'apps/desktop/src-tauri')), true)
})

test('the portable agent runtime is a dependency-light workspace package', () => {
  assert.equal(
    existsSync(path.join(repositoryRoot, 'packages/agent-contracts/package.json')),
    true,
    'packages/agent-contracts/package.json must exist',
  )

  const manifest = readJson('packages/agent-contracts/package.json')
  assert.equal(manifest.name, '@forage/agent-contracts')
  assert.equal(manifest.exports, './src/index.ts')
  assert.equal(existsSync(path.join(repositoryRoot, 'packages/agent-contracts/tsconfig.json')), true)

  const dependencyNames = Object.keys(manifest.dependencies ?? {})
  for (const forbidden of ['react', '@tauri-apps/api', 'fastify', 'pg']) {
    assert.equal(dependencyNames.includes(forbidden), false, `${forbidden} must not be a runtime dependency`)
  }
})

test('extensions have isolated workspace projects and Node test environments', () => {
  const apiManifest = readJson('packages/extension-api/package.json')
  const hostManifest = readJson('packages/extension-host/package.json')
  const extensionsManifest = readJson('extensions/reference/package.json')
  const systemOneManifest = readJson('extensions/system-one/package.json')
  const rootVitest = readFileSync(path.join(repositoryRoot, 'vitest.config.ts'), 'utf8')
  const apiVitest = readFileSync(path.join(repositoryRoot, 'packages/extension-api/vitest.config.ts'), 'utf8')
  const hostVitest = readFileSync(path.join(repositoryRoot, 'packages/extension-host/vitest.config.ts'), 'utf8')
  const extensionsVitest = readFileSync(path.join(repositoryRoot, 'extensions/reference/vitest.config.ts'), 'utf8')
  const systemOneVitest = readFileSync(path.join(repositoryRoot, 'extensions/system-one/vitest.config.ts'), 'utf8')
  const sidecarManifest = readJson('apps/desktop/src-tauri/resources/pi/sidecar/package.json')

  assert.equal(apiManifest.name, '@forage/extension-api')
  assert.equal(apiManifest.private, true)
  assert.equal(hostManifest.name, '@forage/extension-host')
  assert.equal(hostManifest.private, true)
  assert.equal(hostManifest.dependencies['@forage/agent-contracts'], 'workspace:*')
  assert.equal(hostManifest.dependencies['@forage/extension-api'], 'workspace:*')
  assert.equal(extensionsManifest.name, '@forage/extensions')
  assert.equal(extensionsManifest.private, true)
  assert.equal(extensionsManifest.dependencies['@forage/extension-api'], 'workspace:*')
  assert.equal(systemOneManifest.name, '@forage/extension-system-one')
  assert.equal(systemOneManifest.private, true)
  assert.deepEqual(systemOneManifest.dependencies, { '@forage/extension-api': 'workspace:*' })
  assert.equal(sidecarManifest.dependencies['@forage/extension-host'], 'workspace:*')
  assert.equal(sidecarManifest.dependencies['@forage/agent-contracts'], 'workspace:*')
  assert.equal(typeof sidecarManifest.scripts.build, 'string')
  assert.equal(typeof sidecarManifest.scripts.typecheck, 'string')

  for (const manifest of [apiManifest, hostManifest, extensionsManifest, systemOneManifest]) {
    assert.equal(typeof manifest.scripts.build, 'string')
    assert.equal(typeof manifest.scripts.typecheck, 'string')
    assert.equal(typeof manifest.scripts.test, 'string')
  }

  assert.match(apiVitest, /environment: 'node'/)
  assert.match(hostVitest, /environment: 'node'/)
  assert.match(extensionsVitest, /environment: 'node'/)
  assert.match(systemOneVitest, /environment: 'node'/)
  // The root config runs each package through its own project config, never under the desktop environment.
  assert.match(rootVitest, /'packages\/\*\/vitest\.config\.ts'/)
  assert.match(rootVitest, /'extensions\/\*\/vitest\.config\.ts'/)
  assert.match(rootVitest, /resources\/pi\/sidecar\/vitest\.config\.ts/)
  assert.match(rootVitest, /include: \['apps\/desktop\/src\/\*\*\/\*\.test\.\{ts,tsx\}'\]/)
  assert.equal(existsSync(path.join(repositoryRoot, 'extensions/reference/forage.extension.json')), true)
  assert.equal(existsSync(path.join(repositoryRoot, 'extensions/system-one/forage.extension.json')), true)
})

test('concrete extensions live under extensions, not shared packages', () => {
  for (const entry of readdirSync(path.join(repositoryRoot, 'packages'), { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    assert.equal(
      existsSync(path.join(repositoryRoot, 'packages', entry.name, 'forage.extension.json')),
      false,
      `${entry.name} is an extension and must live under extensions/`,
    )
  }
})

test('Turbo treats development processes as persistent and uncached', () => {
  assert.equal(existsSync(path.join(repositoryRoot, 'turbo.json')), true, 'turbo.json must exist')

  const turbo = readJson('turbo.json')
  assert.equal(turbo.tasks.dev.persistent, true)
  assert.equal(turbo.tasks.dev.cache, false)
})

test('desktop development caches sidecar builds and restores their bundled outputs', () => {
  const desktopManifest = readJson('apps/desktop/package.json')
  const turbo = readJson('turbo.json')

  assert.equal(
    desktopManifest.scripts.dev,
    'pnpm exec turbo run build --filter=forage-sidecar && node scripts/sync-dev-sidecar.mjs && tauri dev',
  )
  assert.deepEqual(turbo.tasks['forage-sidecar#build'].dependsOn, ['^build'])
  assert.deepEqual(turbo.tasks['forage-sidecar#build'].outputs, ['dist/**'])
  assert.notEqual(turbo.tasks['forage-sidecar#build'].cache, false)
})
