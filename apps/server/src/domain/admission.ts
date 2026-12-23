import { hasMcpTools, type RunInput } from '@forage/agent-contracts'

/**
 * The attempts a run may use. MCP tool calls can have external side effects and are not
 * replay-safe, so a run that has MCP tools is never retried automatically, on any runtime.
 */
export function resolveMaxAttempts(input: Pick<RunInput, 'effectiveToolIds'>, configured: number): number {
  if (hasMcpTools(input.effectiveToolIds)) return 1
  return Math.max(1, Math.min(configured, 20))
}

/** A previous run may be retried only once it has stopped without an outcome. */
export const RETRYABLE_RUN_STATUSES = ['failed', 'cancelled', 'interrupted'] as const
