import type { RunThread } from '@forage/agent-contracts'

export type ActivityKind = 'skill' | 'command' | 'thinking' | 'tool' | 'output' | 'error'
export type ActivityStatus = 'running' | 'complete' | 'error' | 'cancelled'

export interface ActivityEntry {
  id: string
  kind: ActivityKind
  label: string
  detail?: string
  status: ActivityStatus
  timestamp: number
  durationMs?: number
  /** Outline bullet this event produced, if any. */
  nodeId?: string
}

export interface ActivityCall {
  id: string
  kind?: ActivityKind
  label: string
  detail?: string
  status: ActivityStatus
  timestamp: number
  durationMs?: number
  /** Bullet the skill was invoked from. */
  nodeId?: string
  placementPending?: boolean
  /** The user's steering note that started this iteration, if it was one. */
  note?: string
  /** Conversation turn, for calls that keep an agent conversation, local or on the server. */
  thread?: RunThread
  /** Inline answer of a conversation reply, streamed while it runs. */
  answer?: string
  /** An Inbox automation run, which takes no replies. */
  automation?: boolean
  events: ActivityEntry[]
}

/** What the panel may show about an outline bullet. */
export interface ActivityNodeInfo {
  title: string
  /** Bullets in the node's subtree, itself included. */
  bulletCount: number
}

export type ActivityPhase = 'start' | 'complete' | 'error' | 'cancelled'

export interface ActivityEvent {
  id: string
  callId?: string
  phase: ActivityPhase
  kind: ActivityKind
  label: string
  detail?: string
  /** Outline bullet this event points at, used for sidebar navigation. */
  nodeId?: string
  status?: ActivityStatus
  placementPending?: boolean
  durationMs?: number
  note?: string
  /** Conversation turn of a call run, local or server; set on the call-level event. */
  thread?: RunThread
  /** Inline answer text of a conversation reply, streamed or final. An empty string clears it. */
  answer?: string
  /** An Inbox automation run: not a call, so it takes no replies. Set on the call-level event. */
  automation?: boolean
}

export type ActivityReporter = (event: ActivityEvent) => void

export function safeToolDetail(toolName: string, args: unknown): string {
  if (!args || typeof args !== 'object') return `Calling ${toolName}`
  const values = Object.entries(args as Record<string, unknown>).map(([key, value]) => {
    const text = typeof value === 'string' ? value : JSON.stringify(value)
    return `${key}: ${(text ?? '').slice(0, 160)}`
  })
  return values.length ? values.join(' · ') : `Calling ${toolName}`
}
