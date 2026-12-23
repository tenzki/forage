import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { defineDoc, type JsonObject } from '@earendil-works/pi-durable'

/** One call (thread): which conversation each admitted run owns and where the next turn forks from. */
export type CallState = { completedTurn: number; head: number; runs: Record<string, number> }
export const CallDoc = defineDoc<CallState>({
  kind: 'forage.call', version: 1, scope: 'session', initial: () => ({ completedTurn: 0, head: 0, runs: {} }),
})

/** One admitted run: everything recovery needs to resume without repeating an effect. */
export type RunState = {
  fingerprint: string
  submissionKey?: string
  completed: boolean
  startHook?: 'intent' | 'done'
  endHook?: 'intent' | 'done'
  rounds: number
  counted: Record<string, boolean>
  limitReached: boolean
  sources: string[]
  images: Record<string, { src: string; prompt: string }>
  outcome?: JsonObject
}
export const RunDoc = defineDoc<RunState>({
  kind: 'forage.run', version: 1, scope: 'conversation', history: 'latest', fork: 'initial',
  initial: () => ({ fingerprint: '', completed: false, rounds: 0, counted: {}, limitReached: false, sources: [], images: {} }),
})

export const context = BACKGROUND_CONTEXT

/** Redacts the run's current secrets from any value before it is stored or shown. */
export type Clean = <T>(value: T) => T

export function abortError(): DOMException { return new DOMException('Agent run cancelled.', 'AbortError') }
