import type { FastifyPluginAsync } from 'fastify'
import { z } from 'zod'
import {
  claimOutlineRequestSchema, claimOutlineResponseSchema, outlineSearchQuerySchema, outlineSearchResponseSchema,
  pullEventsQuerySchema, pushEventsRequestSchema, seedOutlineRequestSchema, seedOutlineResponseSchema,
} from '@forage/protocol'
import type { OutlineState } from '@forage/domain'
import type { OutlineSyncStore } from '../repository.js'
import { access, boundPrincipal, principalOf } from './auth.js'

export const outlineRoutes: FastifyPluginAsync<{ outline: OutlineSyncStore }> = async (app, { outline }) => {
  app.post('/api/v1/outlines', { config: access('token', 'sync') }, async (request, reply) => {
    const input = claimOutlineRequestSchema.parse(request.body)
    const result = await outline.claimOutline(principalOf(request), input)
    return reply.code(201).send(claimOutlineResponseSchema.parse(result))
  })

  // A device joining a server that already holds an outline learns which one its token opens.
  app.get('/api/v1/outlines', { config: access('bound', 'sync') }, async (request) => {
    const { outlineId } = boundPrincipal(request)
    return claimOutlineResponseSchema.parse({ outlineId, state: await outline.outlineState(outlineId) })
  })

  // Seeding is the one outline route that must work before the outline is ready.
  app.put('/api/v1/outlines/:outlineId/seed', { config: access('seeding', 'sync') }, async (request, reply) => {
    const input = seedOutlineRequestSchema.parse(request.body)
    const result = await outline.seedOutline(boundPrincipal(request), input.state as OutlineState)
    return reply.code(200).send(seedOutlineResponseSchema.parse(result))
  })

  app.get('/api/v1/outlines/:outlineId/checkpoint', { config: access('sync-outline', 'sync') }, async (request) => (
    { checkpoint: await outline.checkpoint(boundPrincipal(request).outlineId) }
  ))

  app.get('/api/v1/outlines/:outlineId/events', { config: access('sync-outline', 'sync') }, async (request) => {
    const { outlineId } = boundPrincipal(request)
    const query = pullEventsQuerySchema.parse(request.query)
    const events = await outline.eventsAfter(outlineId, query.afterRevision, query.limit)
    const currentRevision = await outline.currentRevision(outlineId)
    const last = events.at(-1)?.revision ?? query.afterRevision
    return { events, currentRevision, nextAfterRevision: last < currentRevision ? last : null }
  })

  app.post('/api/v1/outlines/:outlineId/events', { config: access('sync-outline', 'sync') }, async (request, reply) => {
    const principal = boundPrincipal(request)
    const rebase = (currentRevision: number, baseRevision: number) => reply.code(409).send({
      status: 'rebase_required', currentRevision, pullAfterRevision: baseRevision,
    })
    const parsed = pushEventsRequestSchema.safeParse(request.body)
    if (!parsed.success) {
      // A stale device is told to rebase even when its batch is otherwise unacceptable, as before.
      // The store still makes that decision, in its transaction, from the base revision alone.
      const { baseRevision } = z.object({ baseRevision: z.number().int().nonnegative() }).passthrough().parse(request.body)
      const probe = await outline.acceptEvents(principal, baseRevision, [])
      if (probe.status === 'rebase_required') return rebase(probe.currentRevision, baseRevision)
      throw parsed.error
    }
    const body = parsed.data
    // The store decides staleness inside its write transaction; this route only shapes the answer.
    const outcome = await outline.acceptEvents(principal, body.baseRevision, body.events)
    if (outcome.status === 'rebase_required') return rebase(outcome.currentRevision, body.baseRevision)
    // A replayed batch is acknowledged exactly like the original acceptance.
    return { status: 'accepted', acknowledgements: outcome.acknowledgements, currentRevision: outcome.currentRevision }
  })

  app.get('/api/v1/outlines/:outlineId/search', { config: access('outline', 'agents:read') }, async (request) => {
    const query = outlineSearchQuerySchema.parse(request.query)
    return outlineSearchResponseSchema.parse({
      results: await outline.searchOutline(boundPrincipal(request).outlineId, query.query, query.limit),
    })
  })
}
