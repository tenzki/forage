import { describe, expect, it } from 'vitest'
import {
  decodeSidecarRunPayload,
  encodeSidecarRunPayload,
  isSidecarEventType,
  sidecarCommandSchema,
  sidecarEventSchema,
  SIDECAR_EVENT_TYPES,
} from './sidecar'

const payload = {
  runId: 'run-1',
  instructions: 'Research the topic.',
  prompt: 'Compare tides — and “quote” them.',
  context: ['- Oceans', '  - Tides'],
  enabledToolIds: ['web_search'],
  requiredToolIds: [],
  customTools: [{ name: 'weather', description: 'Forecast', urlTemplate: 'https://api.open-meteo.com/v1/{{q}}' }],
  thread: { callId: 'run-1', turn: 2 },
}

describe('sidecar run payload', () => {
  it('round-trips through the envelope with defaults applied', () => {
    expect(decodeSidecarRunPayload(encodeSidecarRunPayload(payload))).toEqual({
      ...payload, invocationOutline: [], outlineSnapshot: '', extensionSecrets: {},
    })
  })

  it('rejects malformed payloads on both sides', () => {
    expect(() => encodeSidecarRunPayload({ ...payload, runId: '../x' })).toThrow()
    const raw = (value: unknown) => Buffer.from(JSON.stringify(value), 'utf8').toString('base64url')
    expect(() => decodeSidecarRunPayload(raw({ ...payload, runId: 7 }))).toThrow(/invalid runId/)
    expect(() => decodeSidecarRunPayload(raw({ ...payload, context: 'text' }))).toThrow(/invalid context/)
    expect(() => decodeSidecarRunPayload(raw({ ...payload, context: ['x'.repeat(40_001)] }))).toThrow(/safety limit/)
    expect(() => decodeSidecarRunPayload(raw({ ...payload, thread: { callId: '../x', turn: 1 } }))).toThrow(/invalid thread/)
    expect(() => decodeSidecarRunPayload('***')).toThrow(/Invalid agent invocation payload/)
  })
})

describe('sidecar commands', () => {
  it('accepts the three commands and nothing else', () => {
    expect(sidecarCommandSchema.parse({ type: 'abort' })).toEqual({ type: 'abort' })
    expect(sidecarCommandSchema.parse({ type: 'run', payload: 'abc' })).toEqual({ type: 'run', payload: 'abc' })
    expect(sidecarCommandSchema.safeParse({ type: 'run' }).success).toBe(false)
    expect(sidecarCommandSchema.safeParse({ type: 'run', payload: 'abc', extra: true }).success).toBe(false)
    expect(sidecarCommandSchema.safeParse({ type: 'shutdown' }).success).toBe(false)
  })
})

describe('sidecar events', () => {
  const events = [
    { type: 'ready' },
    { type: 'process_error', error: 'boom' },
    { type: 'agent_settled', outcome: 'text', text: 'done' },
    { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'a' } },
    { type: 'tool_execution_start', toolName: 'web_search', toolCallId: 'call-1', args: { query: 'tides' } },
    { type: 'tool_execution_end', toolName: 'web_search', toolCallId: 'call-1', result: { content: [] }, isError: false },
    { type: 'extension_progress', toolName: 'count_words', installationId: 'installation-1', extensionId: 'app.example', progress: { message: 'Half way' } },
    { type: 'extension_log', installationId: 'installation-1', extensionId: 'app.example', level: 'info', message: 'started' },
    { type: 'mcp_oauth_required', connectionId: 'connection-1' },
  ]

  it('round-trips every event type through JSON', () => {
    for (const event of events) {
      expect(sidecarEventSchema.parse(JSON.parse(JSON.stringify(event)))).toEqual(event)
    }
    const covered = new Set(events.map((event) => event.type))
    expect(SIDECAR_EVENT_TYPES.filter((type) => !covered.has(type))).toEqual(['mcp_oauth_token_request'])
  })

  it('rejects malformed known events and classifies unknown ones', () => {
    expect(sidecarEventSchema.safeParse({ type: 'process_error' }).success).toBe(false)
    expect(sidecarEventSchema.safeParse({ type: 'tool_execution_start', toolName: 'Bad Name', args: {} }).success).toBe(false)
    expect(sidecarEventSchema.safeParse({ type: 'extension_log', installationId: 'i', extensionId: 'e', level: 'loud', message: 'x' }).success).toBe(false)
    expect(isSidecarEventType('agent_settled')).toBe(true)
    expect(isSidecarEventType('future_event')).toBe(false)
  })
})
