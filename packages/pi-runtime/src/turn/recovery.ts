import type { Message } from '@earendil-works/pi-ai'
import type {
  Conversation, ConversationId, EntryDraft, EntryRecord, Harness, Storage,
} from '@earendil-works/pi-durable'
import { AgentRuntimeError, type RunThread } from '@forage/agent-contracts'
import { CONVERSATION_UNAVAILABLE, type ConversationTurn } from '../conversation-store'
import { parsePersistedOutcome, type PiTurnOutcome } from '../persisted-outcome'
import { CallDoc, RunDoc, context, type Clean, type RunState } from './state'

type AgentOptions = Parameters<Harness['createConversation']>[0]['agent']

export type OpenedRun =
  /** The admitted run already finished; its stored outcome is returned without running anything. */
  | { status: 'completed'; root: Conversation; outcome: PiTurnOutcome }
  /** A new or interrupted run. `resumed` means earlier tool receipts stay in context. */
  | { status: 'open'; root: Conversation; run: RunState | undefined; submissionKey: string; resumed: boolean }

/**
 * Find the conversation an admitted run owns, or create it by forking the call's last completed
 * turn. A run recovered after a crash keeps its conversation, so completed tool calls are never
 * repeated; only the failed generation is retried under a fresh submission key.
 */
export async function openOrRecoverRun(options: {
  harness: Harness
  storage: Storage
  opened: ConversationTurn
  thread: RunThread
  followUp: boolean
  /** Identifies this admitted run within its call. */
  key: string
  fingerprint: string
  agent: () => AgentOptions
  clean: Clean
}): Promise<OpenedRun> {
  const { harness, storage, opened, thread, followUp, key, fingerprint } = options
  const base = await harness.root(context)
  let call = await harness.snapshot(CallDoc, context)
  if (!call) {
    const imported = await importTranscript(base, opened.legacyEntries ?? [], options.clean, thread.turn)
    if (followUp && !imported) throw new AgentRuntimeError('conversation_unavailable', CONVERSATION_UNAVAILABLE)
    call = (await harness.snapshot(CallDoc, context))!
  }
  const existing = call.runs[key]
  let root = existing ? await harness.conversation(existing as ConversationId, context) : undefined
  let run = root ? await harness.snapshot(RunDoc, root.id, context) : undefined
  if (run && run.fingerprint !== fingerprint) throw new Error('An admitted run cannot change during recovery.')
  if (root && run?.completed && run.outcome) {
    return { status: 'completed', root, outcome: parsePersistedOutcome(run.outcome) }
  }
  let submissionKey = run?.submissionKey ?? key
  if (root) {
    const recovered = root
    const previous = await storage.submissionByRequest(recovered.id, submissionKey, context)
    if (previous && (previous.status === 'unanswered' || (previous.status === 'done' && !run?.outcome))) {
      // Retry the failed generation on the same admitted run. Its completed tool
      // receipts must stay in context; starting the whole turn over could repeat
      // an external write. A different user run still forks the successful head.
      submissionKey = `${key}:retry:${previous.id}`
      await harness.commit(async (tx) => { (await tx.doc(RunDoc, recovered.id)).submissionKey = submissionKey }, context)
    }
  } else {
    if (thread.turn > call.completedTurn + 1 || thread.turn <= call.completedTurn) throw new AgentRuntimeError('conversation_unavailable', CONVERSATION_UNAVAILABLE)
    const parent = call.head ? await harness.conversation(call.head as ConversationId, context) : undefined
    const tail = parent ? (await parent.entries({}, 1, undefined, context)).items[0] : undefined
    const agent = options.agent()
    const created = parent && tail
      ? await parent.fork(tail.id, { ownership: { kind: 'ownerless' }, agent }, context)
      : await harness.createConversation({ ownership: { kind: 'ownerless' }, agent }, context)
    await harness.commit(async (tx) => {
      ;(await tx.doc(CallDoc)).runs[key] = created.id
      ;(await tx.doc(RunDoc, created.id)).fingerprint = fingerprint
    }, context)
    root = created
    run = await harness.snapshot(RunDoc, created.id, context)
  }
  return { status: 'open', root, run, submissionKey, resumed: submissionKey !== key }
}

export async function allEntries(root: Conversation): Promise<EntryRecord[]> {
  const result: EntryRecord[] = []
  let cursor
  do {
    const page = await root.entries({ order: 'ascending' }, 100, cursor, context)
    result.push(...page.items)
    cursor = page.next
  } while (cursor)
  return result
}

/** Hand the run's own entries to the store's atomic result/turn contract. */
export async function captureEntries(root: Conversation, opened: ConversationTurn): Promise<void> {
  const entries = (await allEntries(root)).filter((entry) => entry.conversationId === root.id)
  opened.complete?.(entries)
}

/** SDK entries and durable entries can both seed a new backend during an upgrade. */
async function importTranscript(root: Conversation, entries: readonly unknown[], clean: Clean, turn: number): Promise<boolean> {
  const drafts: EntryDraft[] = []
  const records = entries.filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === 'object')
  // SDK sessions may contain abandoned branches. Follow parent IDs from the latest leaf.
  const legacy = records.filter((entry) => typeof entry.id === 'string' && entry.type !== 'session')
  let selected = records
  if (legacy.length) {
    const byId = new Map(legacy.map((entry) => [entry.id, entry]))
    selected = []
    let current: Record<string, unknown> | undefined = legacy[legacy.length - 1]
    const seen = new Set<unknown>()
    while (current && !seen.has(current.id)) {
      seen.add(current.id); selected.unshift(current); current = byId.get(current.parentId)
    }
  }
  const appendMessages = (entry: Record<string, unknown>) => {
    const messages = Array.isArray(entry.model) ? entry.model : entry.type === 'message' ? [entry.message] : []
    for (const raw of messages) {
      if (!raw || typeof raw !== 'object' || !['user', 'assistant', 'toolResult'].includes((raw as { role: string }).role)) continue
      drafts.push({ kind: 'forage.imported', model: [clean(raw as Message)] })
    }
  }
  selected.forEach((entry, index) => {
    appendMessages(entry)
    if (entry.type === 'compaction' && typeof entry.summary === 'string') {
      drafts.push({ kind: 'forage.imported-summary', head: 'self',
        model: [{ role: 'user', content: clean(entry.summary), timestamp: Date.now() }] })
      const firstKept = selected.findIndex((candidate) => candidate.id === entry.firstKeptEntryId)
      if (firstKept >= 0) for (const kept of selected.slice(firstKept, index)) appendMessages(kept)
    }
  })
  if (!drafts.length && turn > 1) return false
  // Import and its readiness marker commit together. A crash cannot leave half an imported transcript.
  await root.commit(async (tx) => {
    for (const draft of drafts) await tx.appendEntry(root.id, draft)
    const state = await tx.doc(CallDoc)
    state.head = drafts.length ? root.id : 0
    state.completedTurn = drafts.length ? turn - 1 : 0
  }, context)
  return drafts.length > 0
}
