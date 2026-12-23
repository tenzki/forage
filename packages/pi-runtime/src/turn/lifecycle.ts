import type { ConversationId, Harness } from '@earendil-works/pi-durable'
import { AgentRuntimeError } from '@forage/agent-contracts'
import { RunDoc, context } from './state'

export type LifecycleHook = 'startHook' | 'endHook'

/**
 * Run a lifecycle callback at most once per admitted run. Intent is journaled before the
 * callback and completion after it, so recovery can tell "never ran" from "may have run".
 */
export function journaledLifecycle(harness: Harness, conversationId: ConversationId) {
  return async function lifecycle(key: LifecycleHook, callback?: () => Promise<void>): Promise<void> {
    if (!callback) return
    const state = await harness.snapshot(RunDoc, conversationId, context)
    if (state?.[key] === 'done') return
    if (state?.[key] === 'intent') {
      if (key === 'startHook') throw new AgentRuntimeError('extension_hook_interrupted', 'Extension start hooks were interrupted. Retry explicitly to start a new run.')
      // A possibly completed end hook must never be repeated during result recovery.
      return
    }
    await harness.commit(async (tx) => { (await tx.doc(RunDoc, conversationId))[key] = 'intent' }, context)
    try { await callback() }
    finally { await harness.commit(async (tx) => { (await tx.doc(RunDoc, conversationId))[key] = 'done' }, context) }
  }
}
