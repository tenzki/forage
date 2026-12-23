import type { Editor } from '@tiptap/core'
import type { ExtensionCatalog, ExtensionConfiguration, McpConnection, McpRunConnection, McpSnapshot } from '@forage/agent-contracts'
import { showSkillContextError } from '../editor/contextPreview'
import type { ExtensionExecutorOptions } from './extensionSkillInvocation'
import type { RunActivityEmitter } from './runActivityEmitter'

/** What every execution strategy knows about the invocation it runs. */
export interface SkillRun {
  runId: string
  /** The canonical document editor; survives the invoking pane. */
  editor: Editor
  /** The invoking view, used only for its contextual preview. */
  origin: Editor
  invocationNodeId: string
  prompt: string
  signal: AbortSignal
  /** Hands the executor's own cancellation to the caller once work is admitted. */
  registerCancellation: (cancel: (() => void) | null) => void
  activity: RunActivityEmitter
  onError: (message: string | null) => void
  onContextError?: (message: string | null) => void
}

/** A tool as the inventories list it for admission. */
export interface ToolAvailability {
  id: string
  available: boolean
}

/** The installed extensions as execution reads them. `snapshot` is always the current state. */
export interface ExtensionInventory {
  snapshot(): { catalog: ExtensionCatalog | null; configuration: ExtensionConfiguration | null }
  refresh(): Promise<void>
  toolOptions(catalog: ExtensionCatalog | null): readonly ToolAvailability[]
  executorOptions: ExtensionExecutorOptions
}

/** The device-local MCP connections as execution reads them. */
export interface McpInventory {
  loaded(): boolean
  load(): Promise<void>
  connections(): McpConnection[]
  toolOptions(connections: readonly McpConnection[]): readonly ToolAvailability[]
  resolve(snapshot: McpSnapshot): Promise<McpRunConnection[]>
}

export interface CredentialVault {
  load(reference: string): Promise<string>
}

export function isAbortError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'name' in error && error.name === 'AbortError'
}

export function errorDetail(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Settle a failed or cancelled agent run the same way for every strategy.
 * A failed or cancelled reply keeps no partial answer; the outline was never touched.
 */
export function reportAgentRunFailure(
  run: SkillRun,
  error: unknown,
  options: { followUp: boolean; detail: string },
): void {
  const clearAnswer = options.followUp ? { answer: '' } : {}
  if (isAbortError(error)) {
    run.activity.cancelled(clearAnswer)
    run.onError(null)
    return
  }
  run.activity.error(options.detail, clearAnswer)
  run.onError(options.detail)
  showSkillContextError(run.origin, run.invocationNodeId, options.detail)
  run.onContextError?.(options.detail)
}
