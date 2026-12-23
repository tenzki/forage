/**
 * The JSONL contract between the desktop webview and the Pi Durable run sidecar.
 *
 * Both sides import these schemas. A line that does not parse is rejected by the
 * receiver; nothing is repaired by guessing. Import this module as
 * `@forage/protocol/sidecar` so the sidecar bundle does not pull in the sync protocol.
 */
import { z } from 'zod'
import {
  extensionLogEntrySchema,
  extensionProgressSchema,
  localExtensionSnapshotSchema,
  mcpOAuthRequiredSchema,
  mcpOAuthTokenRequestSchema,
  mcpOAuthTokenResponseSchema,
  mcpRunConnectionsSchema,
  runThreadSchema,
  structuredResultSchema,
} from '@forage/agent-contracts'

/** Largest encoded run payload the sidecar accepts, in base64url characters. */
export const SIDECAR_MAX_PAYLOAD_CHARACTERS = 512_000
/** Largest single stdout line the desktop accepts from the sidecar, in characters. */
export const SIDECAR_MAX_EVENT_CHARACTERS = 8_000_000
/** Combined character budget of outline context and invocation outline. */
export const SIDECAR_MAX_CONTEXT_CHARACTERS = 40_000
export const SIDECAR_MAX_CONTEXT_LINES = 500

const identifier = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/)
const toolName = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/)
const boundedText = (maximum: number) => z.string().transform((value) => value.slice(0, maximum))
const toolIds = z.array(z.string()).transform((value) => value.slice(0, 64))

function boundedJson(maximum: number) {
  return z.unknown().refine((value) => {
    try {
      return (JSON.stringify(value) ?? '').length <= maximum
    } catch {
      return false
    }
  }, 'value is too large')
}

/** Declared shape of a custom HTTP tool. The sidecar applies its origin policy on top. */
export const sidecarCustomToolSchema = z.object({
  name: z.string(),
  description: z.string(),
  urlTemplate: z.string(),
}).passthrough()

const extensionSecretsSchema = z.record(
  identifier,
  z.record(z.string().regex(/^[a-z][a-z0-9_]{0,63}$/), z.string().max(20_000))
    .refine((secrets) => Object.keys(secrets).length <= 64, 'too many secrets'),
).refine((installations) => Object.keys(installations).length <= 128, 'too many installations')

export const sidecarRunPayloadSchema = z.object({
  runId: identifier,
  instructions: boundedText(20_000),
  prompt: boundedText(20_000),
  context: z.array(z.string()),
  /** Current bullets under the invocation, sent on follow-up turns. */
  invocationOutline: z.array(z.string()).default([]),
  enabledToolIds: toolIds.default([]),
  requiredToolIds: toolIds.default([]),
  customTools: z.array(sidecarCustomToolSchema).max(25).default([]),
  /** Serialized outline snapshot for the `search_outline` tool. */
  outlineSnapshot: z.string().max(SIDECAR_MAX_PAYLOAD_CHARACTERS).default(''),
  extensionSnapshot: localExtensionSnapshotSchema.optional(),
  extensionSecrets: extensionSecretsSchema.default({}),
  mcpConnections: mcpRunConnectionsSchema.optional(),
  /** The call conversation turn; replies resume the call's stored session. */
  thread: runThreadSchema.optional(),
}).superRefine((payload, context) => {
  const lines = [...payload.context, ...payload.invocationOutline]
  const characters = lines.reduce((total, line) => total + line.length, 0)
  if (lines.length > SIDECAR_MAX_CONTEXT_LINES || characters > SIDECAR_MAX_CONTEXT_CHARACTERS) {
    context.addIssue({ code: 'custom', message: 'outline context exceeds the safety limit', path: ['context'] })
  }
})

/** What the desktop builds. */
export type SidecarRunPayloadInput = z.input<typeof sidecarRunPayloadSchema>
/** What the sidecar runs. */
export type SidecarRunPayload = z.output<typeof sidecarRunPayloadSchema>

// ── commands (desktop → sidecar) ─────────────────────────────────────────────

export const sidecarCommandSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('run'), payload: z.string().min(1).max(SIDECAR_MAX_PAYLOAD_CHARACTERS) }).strict(),
  z.object({ type: z.literal('abort') }).strict(),
  mcpOAuthTokenResponseSchema,
])

export type SidecarCommand = z.infer<typeof sidecarCommandSchema>

// ── events (sidecar → desktop) ───────────────────────────────────────────────

const toolIdentity = {
  toolName,
  toolCallId: z.string().max(128).optional(),
}

export const SIDECAR_EVENT_TYPES = [
  'ready',
  'process_error',
  'agent_settled',
  'message_update',
  'tool_execution_start',
  'tool_execution_end',
  'extension_progress',
  'extension_log',
  'mcp_oauth_token_request',
  'mcp_oauth_required',
] as const

export const sidecarEventSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('ready') }).passthrough(),
  z.object({ type: z.literal('process_error'), error: z.string().max(2_000) }).passthrough(),
  z.object({
    type: z.literal('agent_settled'),
    outcome: z.enum(['outline', 'text']).optional(),
    text: z.string().max(100_000).optional(),
    /** Present for a text-only outline: the structured result, converted as the server converts it. */
    result: structuredResultSchema.optional(),
  }).passthrough(),
  z.object({ type: z.literal('message_update'), assistantMessageEvent: z.record(z.string(), z.unknown()) }).passthrough(),
  z.object({ type: z.literal('tool_execution_start'), ...toolIdentity, args: boundedJson(100_000) }).passthrough(),
  z.object({
    type: z.literal('tool_execution_end'),
    ...toolIdentity,
    result: boundedJson(SIDECAR_MAX_EVENT_CHARACTERS),
    isError: z.boolean().optional(),
  }).passthrough(),
  z.object({
    type: z.literal('extension_progress'),
    ...toolIdentity,
    installationId: identifier,
    progress: extensionProgressSchema,
  }).passthrough(),
  z.object({
    type: z.literal('extension_log'),
    installationId: identifier,
    extensionId: z.string().max(128),
  }).passthrough().refine(({ type: _type, installationId: _installationId, extensionId: _extensionId, ...entry }) => (
    extensionLogEntrySchema.safeParse(entry).success
  ), 'invalid extension log entry'),
  mcpOAuthTokenRequestSchema,
  mcpOAuthRequiredSchema,
])

export type SidecarEvent = z.infer<typeof sidecarEventSchema>

/** True when `type` names an event of this contract. Unknown types are dropped, not fatal. */
export function isSidecarEventType(type: unknown): type is (typeof SIDECAR_EVENT_TYPES)[number] {
  return typeof type === 'string' && (SIDECAR_EVENT_TYPES as readonly string[]).includes(type)
}

// ── payload envelope ─────────────────────────────────────────────────────────

function toBase64Url(bytes: Uint8Array): string {
  let binary = ''
  for (let offset = 0; offset < bytes.length; offset += 8_192) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 8_192))
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function fromBase64Url(encoded: string): Uint8Array {
  const binary = atob(encoded.replace(/-/g, '+').replace(/_/g, '/'))
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
  return bytes
}

/** Validates a run payload and wraps it in the base64url envelope sent as `run.payload`. */
export function encodeSidecarRunPayload(payload: SidecarRunPayloadInput): string {
  sidecarRunPayloadSchema.parse(payload)
  const encoded = toBase64Url(new TextEncoder().encode(JSON.stringify(payload)))
  if (encoded.length > SIDECAR_MAX_PAYLOAD_CHARACTERS) throw new Error('Agent invocation payload is too large.')
  return encoded
}

/** Opens the envelope and validates its contents. Throws on anything malformed. */
export function decodeSidecarRunPayload(encoded: string): SidecarRunPayload {
  if (!encoded || encoded.length > SIDECAR_MAX_PAYLOAD_CHARACTERS) throw new Error('Invalid agent invocation payload.')
  let value: unknown
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(fromBase64Url(encoded)))
  } catch {
    throw new Error('Invalid agent invocation payload.')
  }
  const parsed = sidecarRunPayloadSchema.safeParse(value)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    const field = issue?.path.join('.') || 'payload'
    throw new Error(`Agent invocation has invalid ${field}: ${issue?.message ?? 'unknown error'}.`)
  }
  return parsed.data
}
