import { beforeEach, describe, expect, it, vi } from 'vitest'

const invoke = vi.hoisted(() => vi.fn())
vi.mock('@tauri-apps/api/core', () => ({ invoke }))

import { NativeAssetRepository } from './assetStore'

const WEBP = `data:image/webp;base64,${btoa('RIFF\u0004\u0000\u0000\u0000WEBP')}`

describe('native asset repository', () => {
  beforeEach(() => invoke.mockReset())

  it('ingests trusted generated raster data before returning a durable asset reference', async () => {
    invoke.mockResolvedValueOnce({ assetId: 'a'.repeat(64), mediaType: 'image/webp', byteSize: 12 })
    const reference = await new NativeAssetRepository().ingestGeneratedImage({ src: WEBP, alt: ' Generated ' })

    expect(reference).toEqual({ assetId: 'a'.repeat(64), alt: 'Generated' })
    expect(invoke).toHaveBeenCalledWith('asset_ingest_data_url', {
      dataUrl: WEBP,
    })
  })

  it('rejects invalid input before sending bytes across the native boundary', async () => {
    await expect(new NativeAssetRepository().ingestGeneratedImage({
      src: 'data:image/svg+xml;base64,PHN2Zz4=', alt: 'unsafe',
    })).rejects.toThrow(/invalid generated image/i)
    expect(invoke).not.toHaveBeenCalled()
  })

  it('reads asset bytes as binary and metadata separately', async () => {
    const assetId = 'b'.repeat(64)
    const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])
    invoke.mockImplementation(async (command: string) => (
      command === 'asset_metadata' ? { assetId, mediaType: 'image/png', byteSize: png.byteLength } : png.buffer
    ))
    const content = await new NativeAssetRepository().read(assetId)

    expect(invoke).toHaveBeenCalledWith('asset_read', { assetId })
    expect(content.bytes).toBeInstanceOf(Uint8Array)
    expect([...content.bytes]).toEqual([...png])
    expect(content).toMatchObject({ assetId, mediaType: 'image/png', byteSize: 8 })
    await expect(new NativeAssetRepository().read('not-an-id')).rejects.toThrow(/Invalid asset identifier/)
  })
})
