import { watchEvents, type ConversationId, type Harness } from '@earendil-works/pi-durable'
import { EMIT_OUTLINE_TOOL, isEmittedOutline } from '../emit-outline'
import type { PiSessionEvent } from '../tools'
import { context } from './state'

export interface TurnEventBridge {
  stop: () => Promise<void>
  /** Text streamed for the assistant message in progress; replaying an outcome sends only the rest. */
  streamedAnswer: () => string
  /** Whether a live `emit_outline` result was already forwarded. */
  outlineEmitted: () => boolean
}

/** Translate durable conversation events into Forage's stable session-event vocabulary. */
export async function bridgeTurnEvents(
  harness: Harness,
  conversationId: ConversationId,
  sink: { emit: (event: PiSessionEvent) => void; onDelta?: (text: string) => void },
): Promise<TurnEventBridge> {
  let streamedAnswer = ''
  let outlineEmitted = false
  const stream = await watchEvents(harness, conversationId, context)
  stream.start(async (events) => {
    for (const event of events) {
      if (event.type === 'message_start' && event.message.role === 'assistant') {
        streamedAnswer = ''
      } else if (event.type === 'message_update') {
        for (const change of event.changes) if (change.type === 'text_delta') {
          streamedAnswer += change.delta
          sink.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: change.delta } })
          sink.onDelta?.(change.delta)
        }
      } else if (event.type === 'message_end') {
        for (const message of event.entry.model ?? []) sink.emit({ type: 'message_end', message })
      } else if (event.type === 'tool_execution_start') {
        sink.emit({ type: 'tool_execution_start', toolCallId: event.toolCallId, toolName: event.toolName, args: event.args })
      } else if (event.type === 'tool_execution_end' && event.entry) {
        const result = event.entry.model?.find((message) => message.role === 'toolResult')
        if (result?.role === 'toolResult') {
          const details = result.details
          if (event.toolName === EMIT_OUTLINE_TOOL && isEmittedOutline(details)) outlineEmitted = true
          sink.emit({ type: 'tool_execution_end', toolCallId: event.toolCallId, toolName: event.toolName,
            result: { content: result.content, details }, isError: result.isError })
        }
      }
    }
  })
  let stopped = false
  return {
    stop: async () => {
      if (stopped) return
      stopped = true
      await stream.stop()
    },
    streamedAnswer: () => streamedAnswer,
    outlineEmitted: () => outlineEmitted,
  }
}
