import { invoke } from '../native/invoke'
import {
  validateGeneratedImage,
  type GeneratedImageData,
  type GeneratedImageReference,
} from '../editor/generatedImage'

export interface AssetMetadata {
  assetId: string
  mediaType: 'image/png' | 'image/jpeg' | 'image/webp'
  byteSize: number
}

export interface AssetContent extends AssetMetadata {
  bytes: Uint8Array
}

export class NativeAssetRepository {
  async ingestGeneratedImage(value: unknown): Promise<GeneratedImageReference> {
    const image = validateGeneratedImage(value)
    if (!image) throw new Error('Invalid generated image data.')
    const metadata = await invoke<AssetMetadata>('asset_ingest_data_url', { dataUrl: image.src })
    return { assetId: metadata.assetId, alt: image.alt }
  }

  async read(assetId: string): Promise<AssetContent> {
    if (!/^[a-f0-9]{64}$/.test(assetId)) throw new Error('Invalid asset identifier.')
    // Bytes cross the native boundary as binary, not as a JSON number array.
    const [metadata, bytes] = await Promise.all([
      invoke<AssetMetadata>('asset_metadata', { assetId }),
      invoke<ArrayBuffer>('asset_read', { assetId }),
    ])
    return { ...metadata, bytes: new Uint8Array(bytes) }
  }

  validateInput(value: GeneratedImageData): GeneratedImageData {
    const validated = validateGeneratedImage(value)
    if (!validated) throw new Error('Invalid generated image data.')
    return validated
  }
}
