// @vitest-environment node
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { buildServer, routesWithoutAuth } from '../app'
import { FileSystemAssetStorage } from '../assets'
import { InMemoryOutlineChangeNotifier } from '../outlineStream'
import { InMemoryServerRepository, requireBoundOutline } from '../repository'
import { createInitialOutlineState } from '@forage/domain'
import { repairSystemNodes } from '@forage/document'

const cleanups: Array<() => Promise<unknown>> = []
afterEach(async () => { await Promise.all(cleanups.splice(0).map((cleanup) => cleanup())) })

async function server() {
  const assetRoot = await mkdtemp(join(tmpdir(), 'forage-route-auth-'))
  const app = buildServer({
    repository: new InMemoryServerRepository({ instanceId: 'route-auth' }),
    assetStorage: new FileSystemAssetStorage(assetRoot), logger: false,
    outlineChangeNotifier: new InMemoryOutlineChangeNotifier(),
  })
  cleanups.push(() => app.close(), () => rm(assetRoot, { recursive: true, force: true }))
  return app
}

describe('route authorization declarations', () => {
  it('declares an access policy on every registered route', async () => {
    const app = await server()
    await app.ready()
    // Guards the enumeration itself: an empty catalog would pass vacuously.
    expect(app.routeCatalog.length).toBeGreaterThan(35)
    expect(routesWithoutAuth(app)).toEqual([])
    const open = app.routeCatalog.filter((route) => route.auth?.access === 'public').map((route) => route.url)
    expect([...new Set(open)].sort()).toEqual(['/api/v1/status', '/health/live', '/health/ready'])
    for (const route of app.routeCatalog) {
      if (route.url.startsWith('/api/v1/') && route.url !== '/api/v1/status') {
        expect(route.auth, `${route.method} ${route.url}`).not.toMatchObject({ access: 'public' })
      }
    }
  })

  it('reports a route registered without a declaration and refuses to serve it', async () => {
    const app = await server()
    app.get('/api/v1/forgotten', async () => ({ secret: true }))
    await app.ready()
    expect(routesWithoutAuth(app).map((route) => `${route.method} ${route.url}`)).toEqual([
      'GET /api/v1/forgotten', 'HEAD /api/v1/forgotten',
    ])
    const response = await app.inject({ method: 'GET', url: '/api/v1/forgotten' })
    expect(response.statusCode).toBe(403)
    expect(response.body).not.toContain('secret')
  })

  it('keeps unknown paths a plain 404', async () => {
    const app = await server()
    expect((await app.inject({ method: 'GET', url: '/api/v1/nothing-here' })).statusCode).toBe(404)
  })
  it('reports a missing published agent configuration with its own code and the unchanged status and message', async () => {
    const repository = new InMemoryServerRepository({ instanceId: 'route-auth' })
    const bootstrap = await repository.bootstrapOwner('owner@test.invalid')
    await repository.claimOutline(await repository.authenticate(bootstrap.deviceToken, 'sync'), { outlineId: 'outline_test', name: 'Notes' })
    const ids = ['note_inbox', 'note_daily']
    await repository.seedOutline(
      requireBoundOutline(await repository.authenticate(bootstrap.deviceToken, 'sync')),
      createInitialOutlineState(repairSystemNodes({ type: 'doc', content: [{ type: 'bulletList', content: [{
        type: 'listItem',
        attrs: { nodeId: 'note_bullet', nodeType: 'user', collapsed: false, bulletKind: 'bullet', completed: false, systemRole: null, dailyDate: null },
        content: [{ type: 'paragraph' }],
      }] }] }, () => ids.shift()!).doc),
    )
    const assetRoot = await mkdtemp(join(tmpdir(), 'forage-route-auth-'))
    const app = buildServer({ repository, assetStorage: new FileSystemAssetStorage(assetRoot), logger: false })
    cleanups.push(() => app.close(), () => rm(assetRoot, { recursive: true, force: true }))
    const response = await app.inject({
      method: 'GET', url: '/api/v1/outlines/outline_test/agent-configuration', headers: { authorization: `Bearer ${bootstrap.deviceToken}` },
    })
    expect(response.statusCode).toBe(409)
    expect(response.json()).toEqual({ error: {
      code: 'configuration_not_published', message: 'No server agent configuration has been published.', retryable: false,
    } })
    const reclaim = await app.inject({
      method: 'POST', url: '/api/v1/outlines', headers: { authorization: `Bearer ${bootstrap.deviceToken}` },
      payload: { outlineId: 'outline_other', name: 'Other' },
    })
    expect(reclaim.statusCode).toBe(409)
    expect(reclaim.json()).toEqual({ error: { code: 'outline_already_seeded', message: 'This server already holds an outline.', retryable: false } })
  })
})
