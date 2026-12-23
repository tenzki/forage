import { randomUUID } from 'node:crypto'
import type { FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'

export function idempotencyKey(value: string | string[] | undefined): string {
  if (value === undefined) return randomUUID()
  if (typeof value !== 'string' || !value.trim() || value.length > 255) {
    throw new z.ZodError([{ code: 'custom', path: ['Idempotency-Key'], message: 'Idempotency-Key must be a non-empty string of at most 255 characters.' }])
  }
  return value
}

export function routeAssetId(params: unknown): string {
  return z.object({ assetId: z.string().regex(/^[a-f0-9]{64}$/) }).parse(params).assetId
}

export function routeIdentifier(params: unknown, key: string): string {
  return z.object({ [key]: z.string().trim().min(1).max(128) }).passthrough().parse(params)[key]!
}

/** Aborts when the client goes away before the response is written. */
export function requestAbortSignal(request: FastifyRequest, reply: FastifyReply): AbortSignal {
  const controller = new AbortController()
  request.raw.once('aborted', () => controller.abort())
  reply.raw.once('close', () => { if (!reply.raw.writableEnded) controller.abort() })
  return controller.signal
}
