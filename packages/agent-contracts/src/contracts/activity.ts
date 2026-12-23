import { z } from 'zod'
import { runtimeIdSchema } from './shared'

export const activityEventSchema = z.object({
  id: runtimeIdSchema,
  sequence: z.number().int().positive(),
  callId: runtimeIdSchema.optional(),
  phase: z.enum(['start', 'progress', 'complete', 'error', 'cancelled']),
  kind: z.enum(['thinking', 'tool', 'output', 'status', 'error']),
  label: z.string().trim().min(1).max(200),
  detail: z.string().trim().min(1).max(2_000).optional(),
  /** Outline bullet this event points at, so the activity sidebar can navigate to it. */
  nodeId: runtimeIdSchema.optional(),
  status: z.enum(['pending', 'running', 'success', 'error', 'cancelled']).optional(),
  durationMs: z.number().int().nonnegative().max(86_400_000).optional(),
  createdAt: z.iso.datetime({ offset: true }).optional(),
}).strict()

export type ActivityEvent = z.infer<typeof activityEventSchema>

export const runStatusSchema = z.enum([
  'queued',
  'running',
  'retry_wait',
  'completed',
  'completed_unplaced',
  'failed',
  'cancelled',
  'interrupted',
])

export type RunStatus = z.infer<typeof runStatusSchema>
