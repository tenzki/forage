export class AgentRuntimeError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message)
    this.name = 'AgentRuntimeError'
  }
}

export interface RuntimeTool {
  id: string
  name: string
  description: string
  inputSchema?: Record<string, unknown>
  /**
   * Declared by the tool's provider. `safe` means an interrupted call may simply run again during
   * recovery (a read with no external effect); `unsafe` means a repeat could duplicate an external
   * effect, so recovery must not re-run it. Anything a provider has not reviewed is `unsafe`.
   */
  replay: RuntimeToolReplay
  /** Where the tool comes from. `mcp` tools carry opaque ids, so activity shows their `name`. */
  origin: RuntimeToolOrigin
  execute: (arguments_: Record<string, unknown>, signal: AbortSignal) => Promise<unknown>
}

export type RuntimeToolReplay = 'safe' | 'unsafe'
export type RuntimeToolOrigin = 'builtin' | 'mcp'

export function resolveEffectiveToolIds(input: {
  agentToolIds: string[]
  requiredToolIds: string[]
  globallyEnabledToolIds: string[]
  policyAllowedToolIds: string[]
  executorSupportedToolIds: string[]
}): string[] {
  const sets = [
    new Set(input.globallyEnabledToolIds),
    new Set(input.policyAllowedToolIds),
    new Set(input.executorSupportedToolIds),
  ]
  const effective = input.agentToolIds.filter((toolId, index, all) => (
    all.indexOf(toolId) === index && sets.every((set) => set.has(toolId))
  ))
  const effectiveSet = new Set(effective)
  const unavailable = input.requiredToolIds.find((toolId) => !effectiveSet.has(toolId))
  if (unavailable) {
    throw new AgentRuntimeError(
      'required_tool_unavailable',
      `Required tool is unavailable in this execution environment: ${unavailable}`,
    )
  }
  return effective
}

export function toolActivityDetail(toolId: string, arguments_: Record<string, unknown>): string {
  const allowedArgument = ['web_fetch', 'web_read', 'x_read', 'youtube_transcript'].includes(toolId)
    ? 'url'
    : ['web_search', 'outline_search', 'search_outline'].includes(toolId)
      ? 'query'
      : toolId === 'generate_image' ? 'prompt' : null
  if (allowedArgument) {
    const value = arguments_[allowedArgument]
    if (typeof value === 'string' && value.trim()) return bounded(`${allowedArgument}: ${value}`, 500)
  }
  const keys = Object.keys(arguments_).filter((key) => !/(?:secret|token|password|authorization|api.?key)/i.test(key)).slice(0, 10)
  return keys.length ? `Arguments: ${keys.join(', ')}` : 'No arguments'
}

export function normalizedSourceUrl(value: string): string {
  try {
    const url = new URL(value)
    url.hash = ''
    return url.toString()
  } catch {
    return value
  }
}

function bounded(value: string, maximum: number): string {
  const normalized = value.trim() || 'unknown'
  return normalized.slice(0, maximum)
}

export function boundedActivityId(value: string, fallback: number): string {
  const normalized = value.trim().replace(/[^A-Za-z0-9._:-]/g, '-')
  return (normalized && /^[A-Za-z0-9]/.test(normalized) ? normalized : `activity-${fallback}`).slice(0, 128)
}

export function boundedToolOutput(output: unknown): string {
  const serialized = typeof output === 'string' ? output : JSON.stringify(output)
  if (!serialized) return 'Tool completed without content.'
  return serialized.length <= 30_000 ? serialized : `${serialized.slice(0, 30_000)}\n[tool output truncated]`
}

export function boundedSafeError(error: unknown): string {
  const message = error instanceof Error ? error.message : 'Tool execution failed.'
  const redacted = message
    .replace(/(?:sk-[A-Za-z0-9_-]+|Bearer\s+\S+)/gi, '[redacted]')
    .replace(/((?:refresh[_-]?token|access[_-]?token|api[_-]?key|device[_-]?code)\s*[=:]\s*)[^\s,;]+/gi, '$1[redacted]')
  return bounded(redacted, 2_000)
}

export function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}
