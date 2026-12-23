import type { LocalExtensionSnapshot, McpRunConnection } from '@forage/agent-contracts'
import { decodeSidecarRunPayload, SIDECAR_MAX_PAYLOAD_CHARACTERS, type SidecarRunPayload } from '@forage/protocol/sidecar'

import { validateCustomTool, type CustomToolConfig } from './tools'
import { fingerprintAdmission, type PiTurnRequest, type RunThread } from '@forage/pi-runtime'

export const MAX_PAYLOAD_BYTES = SIDECAR_MAX_PAYLOAD_CHARACTERS

/** A validated run payload whose custom tools passed the sidecar's origin policy. */
export interface RunPayload extends Omit<SidecarRunPayload, 'customTools'> {
  customTools: CustomToolConfig[]
  extensionSnapshot?: LocalExtensionSnapshot
  mcpConnections?: McpRunConnection[]
  thread?: RunThread
}

/**
 * Decodes and validates a run payload against the shared contract. Malformed input is
 * rejected, never repaired. Custom tools outside the approved-origin policy are dropped,
 * as before: that is policy, not shape.
 */
export function decodePayload(encoded: string): RunPayload {
  const payload = decodeSidecarRunPayload(encoded)
  return {
    ...payload,
    customTools: payload.customTools.map(validateCustomTool).filter((tool): tool is CustomToolConfig => Boolean(tool)),
  }
}

/** The shared Pi turn for a local run. Desktop agent and skill instructions arrive already combined. */
export function turnRequest(payload: RunPayload): PiTurnRequest {
  return {
    runId: payload.runId,
    admissionFingerprint: fingerprintAdmission({
      customTools: payload.customTools, outlineSnapshot: payload.outlineSnapshot,
      extensionSnapshot: payload.extensionSnapshot,
      mcpSnapshot: payload.mcpConnections?.map(({ connection }) => connection),
    }),
    executionMode: 'local',
    instructions: [payload.instructions],
    prompt: payload.prompt,
    context: payload.context,
    invocationOutline: payload.invocationOutline,
    ...(payload.thread ? { thread: payload.thread } : {}),
    effectiveToolIds: payload.enabledToolIds,
    requiredToolIds: payload.requiredToolIds,
  }
}
