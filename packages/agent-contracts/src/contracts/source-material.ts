import { z } from 'zod'

export const untrustedSourceMaterialSchema = z.object({
  trust: z.literal('untrusted'),
  sourceType: z.enum(['webpage', 'x_post', 'youtube_transcript']),
  canonicalUrl: z.url().max(2_000),
  content: z.string().max(100_000),
  metadata: z.record(z.string().max(100), z.string().max(2_000)).optional(),
}).strict()

export type UntrustedSourceMaterial = z.infer<typeof untrustedSourceMaterialSchema>
