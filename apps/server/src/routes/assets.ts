import type { FastifyPluginAsync } from 'fastify'
import { z } from 'zod'
import {
  assetCompleteRequestSchema, assetDownloadResponseSchema, assetInitiateRequestSchema, assetTransferResponseSchema,
} from '@forage/protocol'
import { verifyAssetBytes, type AssetStorage } from '../assets.js'
import { RepositoryError } from '../errors.js'
import type { AssetCatalog } from '../repository.js'
import { access, boundPrincipal } from './auth.js'
import { routeAssetId } from './support.js'

const mediaType = z.enum(['image/png', 'image/jpeg', 'image/webp'])
const byteSize = z.number().int().positive().max(5 * 1024 * 1024)

export const assetRoutes: FastifyPluginAsync<{ assets: AssetCatalog; assetStorage: AssetStorage }> = async (app, { assets, assetStorage }) => {
  app.post('/api/v1/assets/initiate', { config: access('bound', 'sync') }, async (request) => {
    const input = assetInitiateRequestSchema.parse(request.body)
    const record = await assets.initiateAsset(boundPrincipal(request), input)
    return assetTransferResponseSchema.parse({
      assetId: record.assetId, mediaType: record.mediaType, byteSize: record.byteSize,
      status: record.completed ? 'complete' : 'upload_required',
    })
  })

  app.post('/api/v1/assets/:assetId/complete', { config: access('bound', 'sync') }, async (request) => {
    const principal = boundPrincipal(request)
    const assetId = routeAssetId(request.params)
    const pending = await assets.initiateAsset(principal, {
      assetId,
      mediaType: z.object({ mediaType }).passthrough().parse(request.body).mediaType,
      byteSize: z.object({ byteSize }).passthrough().parse(request.body).byteSize,
    })
    if (pending.completed) return assetTransferResponseSchema.parse({
      assetId: pending.assetId, mediaType: pending.mediaType, byteSize: pending.byteSize, status: 'complete',
    })
    const body = assetCompleteRequestSchema.extend({ mediaType, byteSize }).strict().parse(request.body)
    const bytes = Buffer.from(body.bytesBase64, 'base64')
    let verified
    try { verified = await verifyAssetBytes(bytes, pending.mediaType) }
    catch (error) {
      throw new z.ZodError([{ code: 'custom', path: ['bytesBase64'], message: error instanceof Error ? error.message : 'Invalid asset bytes.' }])
    }
    if (verified.assetId !== assetId || verified.byteSize !== pending.byteSize) {
      throw new RepositoryError('conflict', 'Uploaded bytes do not match initiated asset metadata.')
    }
    const stored = await assetStorage.putVerified(assetId, bytes)
    const completed = await assets.completeAsset(principal, assetId, stored.storageKey)
    return assetTransferResponseSchema.parse({
      assetId: completed.assetId, mediaType: completed.mediaType, byteSize: completed.byteSize, status: 'complete',
    })
  })

  app.get('/api/v1/assets/:assetId', { config: access('bound', 'sync') }, async (request) => {
    const assetId = routeAssetId(request.params)
    const record = await assets.asset(boundPrincipal(request), assetId)
    const bytes = await assetStorage.read(assetId)
    return assetDownloadResponseSchema.parse({
      assetId, mediaType: record.mediaType, byteSize: record.byteSize,
      bytesBase64: bytes.toString('base64'),
    })
  })
}
