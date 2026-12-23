import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { DomainError, RepositoryError, hiddenResourceError } from '../errors.js'
import {
  requireBoundOutline, type BoundPrincipal, type OutlineSyncStore, type Principal, type TokenAuthenticator, type TokenScope,
} from '../repository.js'

/**
 * What a route requires of its caller. Every route declares one in its `config.auth`;
 * the shared preHandler enforces it, and a route without a declaration is refused.
 *
 * - `public`: no credential.
 * - `self`: the route authenticates in its own hook (the WebSocket upgrade, which must answer before upgrading).
 * - `token`: a valid credential with the scope.
 * - `bound`: the credential is bound to an outline.
 * - `seeding`: bound, and the route's outline is the credential's outline (ready or not).
 * - `ready`: bound, and that outline is seeded.
 * - `outline`: bound, the route's outline is the credential's outline, and it is seeded.
 * - `sync-outline`: as `outline`, but reports an unseeded outline before a mismatched one.
 */
export interface OpenRouteAuth { access: 'public' | 'self' }
export interface TokenRouteAuth { access: 'token' | 'bound' | 'seeding' | 'ready' | 'outline' | 'sync-outline'; scope: TokenScope }
export type RouteAuth = OpenRouteAuth | TokenRouteAuth

export interface RouteCatalogEntry { method: string; url: string; auth: RouteAuth | undefined }

declare module 'fastify' {
  interface FastifyContextConfig { auth?: RouteAuth }
  interface FastifyRequest { principal: Principal | null }
  interface FastifyInstance { routeCatalog: RouteCatalogEntry[] }
}

type AuthPorts = TokenAuthenticator & Pick<OutlineSyncStore, 'outlineState'>

export function routeOutlineId(params: unknown): string {
  return z.object({ outlineId: z.string().min(1).max(128) }).parse(params).outlineId
}

export async function authenticateBearer(ports: TokenAuthenticator, authorization: string | undefined, scope: TokenScope): Promise<Principal> {
  const match = /^Bearer (\S+)$/.exec(authorization ?? '')
  if (!match) throw new RepositoryError('authentication_required', 'Authentication is required.')
  return ports.authenticate(match[1]!, scope)
}

export async function requireReadyOutline(ports: Pick<OutlineSyncStore, 'outlineState'>, principal: BoundPrincipal): Promise<BoundPrincipal> {
  if (await ports.outlineState(principal.outlineId) !== 'ready') {
    throw new RepositoryError('conflict', 'This outline has not been seeded yet.')
  }
  return principal
}

async function authorizeRoute(ports: AuthPorts, auth: TokenRouteAuth, request: FastifyRequest): Promise<Principal> {
  const principal = await authenticateBearer(ports, request.headers.authorization, auth.scope)
  if (auth.access === 'token') return principal
  const bound = requireBoundOutline(principal)
  const requireRouteOutline = (): void => {
    if (routeOutlineId(request.params) !== bound.outlineId) throw hiddenResourceError()
  }
  switch (auth.access) {
    case 'bound': return bound
    case 'seeding': requireRouteOutline(); return bound
    case 'ready': return requireReadyOutline(ports, bound)
    case 'outline': requireRouteOutline(); return requireReadyOutline(ports, bound)
    case 'sync-outline': await requireReadyOutline(ports, bound); requireRouteOutline(); return bound
  }
}

/** Installs the route catalog and the preHandler that enforces each route's declared access. */
export function installRouteAuth(app: FastifyInstance, ports: AuthPorts): void {
  const catalog: RouteCatalogEntry[] = []
  app.decorate('routeCatalog', catalog)
  app.decorateRequest('principal', null)
  app.addHook('onRoute', (route) => {
    const methods = Array.isArray(route.method) ? route.method : [route.method]
    for (const method of methods) catalog.push({ method, url: route.url, auth: route.config?.auth })
  })
  app.addHook('preHandler', async (request) => {
    if (request.is404) return
    const auth = request.routeOptions.config.auth
    // A route that declares nothing is a programming error; refuse rather than serve it open.
    if (!auth) throw new DomainError('authorization_denied', 'The requested resource is unavailable.')
    if (!('scope' in auth)) return
    request.principal = await authorizeRoute(ports, auth, request)
  })
}

/** Routes registered without a declared access policy. */
export function routesWithoutAuth(app: FastifyInstance): RouteCatalogEntry[] {
  return app.routeCatalog.filter((route) => !route.auth)
}

/** The outline-bound principal the preHandler attached to a route that requires one. */
export function boundPrincipal(request: FastifyRequest): BoundPrincipal {
  if (!request.principal) throw new RepositoryError('authentication_required', 'Authentication is required.')
  return requireBoundOutline(request.principal)
}

export function principalOf(request: FastifyRequest): Principal {
  if (!request.principal) throw new RepositoryError('authentication_required', 'Authentication is required.')
  return request.principal
}

export const PUBLIC: { auth: RouteAuth } = { auth: { access: 'public' } }

export function access(kind: TokenRouteAuth['access'], scope: TokenScope): { auth: RouteAuth } {
  return { auth: { access: kind, scope } }
}
