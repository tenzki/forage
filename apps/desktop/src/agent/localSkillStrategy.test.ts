import { afterEach, describe, expect, it, vi } from 'vitest'
import { Editor } from '@tiptap/core'
import StarterKit from '@tiptap/starter-kit'
import type { ActivityEvent as RuntimeActivityEvent, LocalRunResult, McpConnection, RunInput } from '@forage/agent-contracts'
import { BulletAttributes } from '../editor/extensions'
import type { LocalAgentActivity } from '../persistence/eventStore'
import type { ActivityEvent } from './activity'
import { resolveAgentContext, resolveFollowUpContext } from './context'
import type { AgentDefinition, SkillDefinition } from './definitions'
import type { AgentInvocationOptions } from './localExecutor'
import { runLocalSkill, type LocalSkillDependencies } from './localSkillStrategy'
import type { PiLocalRunnerDependencies } from './piLocalRunner'
import { createRunActivityEmitter } from './runActivityEmitter'

const allowedTool = {
  id: `mcp_l_${'a'.repeat(48)}`, remoteName: 'search', name: 'Search',
  description: 'Search data', inputSchema: { type: 'object' }, fingerprint: 'a'.repeat(64),
}
const deniedTool = { ...allowedTool, id: `mcp_l_${'b'.repeat(48)}`, remoteName: 'write', fingerprint: 'b'.repeat(64) }
const connection: McpConnection = { id: 'fixture', name: 'Fixture', environment: 'local', enabled: true, tools: [allowedTool, deniedTool] }
const agent: AgentDefinition = { id: 'agent', name: 'Agent', description: '', systemPrompt: 'Help.', toolIds: [allowedTool.id] }
const skill = { id: 'ask', label: 'ask', description: '', execution: 'llm', agentId: 'agent', systemPrompt: 'Answer.', requiredToolIds: [] } satisfies SkillDefinition
const outline: LocalRunResult = { version: 1, nodes: [{ type: 'text', text: 'Final result' }], sources: [] }

function recorded(count: number): LocalAgentActivity[] {
  return Array.from({ length: count }, (_unused, index) => ({
    runId: 'run', sequence: index + 1, createdAt: '2026-11-11T10:00:00.000Z',
    event: { id: `tool-${index + 1}`, sequence: index + 1, phase: 'complete' as const, kind: 'tool' as const, label: 'Tool' },
  }))
}

describe('local skill strategy', () => {
  let editor: Editor
  afterEach(() => editor?.destroy())

  function fixture(options: {
    followUp?: boolean
    credentials?: LocalSkillDependencies['settings']['localCredentials']
    mcpLoaded?: boolean
    inventory?: 'ready' | 'missing'
    recordedActivity?: number
    execution?: (input: RunInput, observers: AgentInvocationOptions) => Promise<LocalRunResult>
  } = {}) {
    editor = new Editor({
      element: document.createElement('div'),
      extensions: [StarterKit.configure({ trailingNode: false }), BulletAttributes],
      content: { type: 'doc', content: [{ type: 'bulletList', content: [{ type: 'listItem', attrs: { nodeId: 'invocation' }, content: [{ type: 'paragraph', content: [{ type: 'text', text: '/ask Why?' }] }] }] }] },
    })
    const followUp = options.followUp ?? false
    const events: ActivityEvent[] = []
    const stored = recorded(options.recordedActivity ?? 0)
    const cancel = vi.fn(async () => undefined)
    const inputs: RunInput[] = []
    const runnerDependencies: PiLocalRunnerDependencies[] = []
    let loaded = options.mcpLoaded ?? true
    const ready = { catalog: { version: 1 as const, revision: 'a'.repeat(64), entries: [] }, configuration: { version: 1 as const, revision: 1, sources: [] } }
    let inventory: typeof ready | { catalog: null; configuration: null } = options.inventory === 'missing' ? { catalog: null, configuration: null } : ready
    const dependencies = {
      settings: {
        localCompute: { provider: 'openai', modelId: 'gpt-5', credentialRef: 'local-openai' },
        localCredentials: options.credentials ?? [{ id: 'local-openai', provider: 'openai', status: 'connected' }],
        enabledToolIds: [allowedTool.id, deniedTool.id], customTools: [],
        setOAuthCredential: vi.fn(async () => undefined),
      },
      repository: {
        identity: vi.fn(async () => ({ outlineId: 'outline' })),
        admitAgentRun: vi.fn(async () => undefined),
        agentRun: vi.fn(async () => null),
        beginAgentAttempt: vi.fn(async () => 1),
        appendAgentActivity: vi.fn(async (runId: string, event: RuntimeActivityEvent, createdAt: string) => {
          stored.push({ runId, sequence: stored.length + 1, event, createdAt })
          return stored.length
        }),
        agentActivityAfter: vi.fn(async (_runId: string, afterSequence: number, limit = 100) => stored.filter((record) => record.sequence > afterSequence).slice(0, Math.min(limit, 200))),
        cancelAgentRun: vi.fn(async () => undefined),
        settleAgentRun: vi.fn(async () => undefined),
        retryAgentRun: vi.fn(async () => undefined),
      },
      extensions: {
        snapshot: vi.fn(() => inventory),
        refresh: vi.fn(async () => { inventory = ready }),
        toolOptions: vi.fn(() => []),
        executorOptions: () => [],
      },
      mcp: {
        loaded: () => loaded,
        load: vi.fn(async () => { loaded = true }),
        connections: () => (loaded ? [connection] : []),
        toolOptions: (connections: readonly McpConnection[]) => connections.flatMap((entry) => entry.tools.map((tool) => ({ id: tool.id, available: true }))),
        resolve: vi.fn(async () => []),
      },
      credentialVault: { load: vi.fn(async () => 'sk-test') },
      createRunner: vi.fn((runner: PiLocalRunnerDependencies) => { runnerDependencies.push(runner); return async () => outline }),
      createExecutor: vi.fn(() => ({
        invoke: vi.fn(async (input: RunInput, observers: AgentInvocationOptions = {}) => {
          inputs.push(input)
          return { runId: input.runId, cancel, completion: (options.execution ?? (async () => outline))(input, observers) }
        }),
      })),
      now: () => '2026-11-11T10:00:05.000Z',
    } satisfies LocalSkillDependencies
    const controller = new AbortController()
    const times = [1_000, 1_800]
    const followUpContext = followUp ? resolveFollowUpContext(editor.state.doc, 'invocation') : null
    const run = {
      runId: 'run', editor, origin: editor, invocationNodeId: 'invocation', prompt: 'Why?', signal: controller.signal,
      registerCancellation: vi.fn(),
      activity: createRunActivityEmitter({
        report: (event) => { events.push(event) }, callId: 'run', label: 'Run /ask Why?', nodeId: 'invocation', timeFailures: true,
        now: () => times.shift() ?? 9_999,
      }),
      onError: vi.fn(), onContextError: vi.fn(),
      skill, agent, followUp, followUpContext,
      context: followUpContext?.context ?? resolveAgentContext(editor.state.doc, 'invocation'),
      ...(followUp ? { conversation: { callId: 'first-run', turn: 2 }, steering: { basePrompt: 'Original question', note: 'shorter', iteration: 2 } } : {}),
    }
    return { run, dependencies, events, controller, cancel, inputs, runnerDependencies, stored }
  }

  it('admits an immutable input, streams into a live bullet and records the placed result after earlier activity', async () => {
    const f = fixture({
      recordedActivity: 203,
      execution: async (_input, observers) => {
        observers.onDelta?.('Streaming answer')
        expect(editor.getText()).toContain('Streaming answer')
        await observers.onActivity?.({ id: 'tool-live', sequence: 1, phase: 'complete', kind: 'tool', label: 'Searched', status: 'success' })
        return outline
      },
    })
    await runLocalSkill(f.run, f.dependencies)

    expect(f.inputs).toHaveLength(1)
    expect(f.inputs[0]).toMatchObject({
      runId: 'run', runtime: 'pi-durable', executionMode: 'local', outlineId: 'outline', credentialRef: 'local-openai',
      source: { nodeId: 'invocation', text: 'Why?' }, target: { parentId: 'invocation' },
      computeProfile: { provider: 'openai', modelId: 'gpt-5', credentialRef: 'local-openai' },
      effectiveToolIds: [allowedTool.id], mcpSnapshot: [{ id: 'fixture', tools: [allowedTool] }],
      thread: { callId: 'run', turn: 1 }, prompt: 'Why?',
    })
    expect(editor.getText()).toContain('Final result')
    expect(editor.getText()).not.toContain('Streaming answer')
    const result = f.stored.slice(-1)[0]!
    expect(result).toMatchObject({ sequence: 204, createdAt: '2026-11-11T10:00:05.000Z', event: { id: 'result-run', sequence: 204, callId: 'run', label: 'Open result', status: 'success' } })
    expect(f.events).toEqual([
      { id: 'run', phase: 'start', kind: 'skill', label: 'Run /ask Why?', nodeId: 'invocation', thread: { callId: 'run', turn: 1 } },
      { id: 'tool-live', callId: 'run', phase: 'complete', kind: 'tool', label: 'Searched', status: 'complete' },
      { id: 'result-run', callId: 'run', phase: 'complete', kind: 'output', label: 'Open result', nodeId: result.event.nodeId, status: 'complete' },
      { id: 'run', phase: 'complete', kind: 'skill', label: 'Run /ask Why?', nodeId: 'invocation', durationMs: 800 },
    ])
    expect(f.run.onError).not.toHaveBeenCalled()
    expect(f.run.registerCancellation.mock.calls.map(([registered]) => typeof registered)).toEqual(['function', 'object'])
  })

  it('streams a reply into its thread and completes with the inline answer without touching the outline', async () => {
    const f = fixture({
      followUp: true,
      execution: async (_input, observers) => {
        observers.onDelta?.('Bec')
        return { version: 1, type: 'answer', text: 'Because.' }
      },
    })
    const before = editor.getJSON()
    await runLocalSkill(f.run, f.dependencies)

    expect(f.inputs[0]).toMatchObject({ source: { text: 'Original question' }, prompt: 'Why?', thread: { callId: 'first-run', turn: 2 } })
    expect(editor.getJSON()).toEqual(before)
    expect(f.dependencies.repository.appendAgentActivity).not.toHaveBeenCalled()
    expect(f.events).toEqual([
      { id: 'run', phase: 'start', kind: 'skill', label: 'Run /ask Why?', nodeId: 'invocation', thread: { callId: 'first-run', turn: 2 } },
      { id: 'run', phase: 'start', kind: 'skill', label: 'Run /ask Why?', nodeId: 'invocation', answer: 'Bec' },
      { id: 'run', phase: 'complete', kind: 'skill', label: 'Run /ask Why?', nodeId: 'invocation', answer: 'Because.', durationMs: 800 },
    ])
  })

  it('resolves the admitted credential, MCP connections and extension secrets through its dependencies', async () => {
    const f = fixture()
    await runLocalSkill(f.run, f.dependencies)
    const runner = f.runnerDependencies[0]!
    await expect(runner.resolveCredential('local-openai')).resolves.toMatchObject({
      apiKey: 'sk-test', modelId: 'gpt-5', onCredentialRefresh: f.dependencies.settings.setOAuthCredential,
    })
    await expect(runner.resolveCredential('other')).rejects.toThrow('The local credential reference changed before execution.')
    await runner.resolveMcpConnections!(f.inputs[0]!.mcpSnapshot!)
    expect(f.dependencies.mcp.resolve).toHaveBeenCalledWith(f.inputs[0]!.mcpSnapshot)
    await expect(runner.resolveExtensionSecrets!({ version: 1, catalogRevision: 'a'.repeat(64), configurationRevision: 1, sources: [] })).resolves.toEqual({})
  })

  it('loads the MCP inventory and refreshes a missing extension inventory before admission', async () => {
    const f = fixture({ mcpLoaded: false, inventory: 'missing' })
    await runLocalSkill(f.run, f.dependencies)
    expect(f.dependencies.mcp.load).toHaveBeenCalledOnce()
    expect(f.dependencies.extensions.refresh).toHaveBeenCalledOnce()
    expect(f.inputs[0]).toMatchObject({ effectiveToolIds: [allowedTool.id] })
  })

  it('reports a provider that needs authentication without creating an executor', async () => {
    const f = fixture({ credentials: [] })
    await runLocalSkill(f.run, f.dependencies)
    const detail = 'The selected local provider requires authentication. Open Connection settings to repair it.'
    expect(f.dependencies.createExecutor).not.toHaveBeenCalled()
    expect(f.dependencies.repository.identity).not.toHaveBeenCalled()
    expect(f.events).toEqual([{ id: 'run', phase: 'error', kind: 'skill', label: 'Run /ask Why?', nodeId: 'invocation', detail, durationMs: 800 }])
    expect(f.run.onError).toHaveBeenLastCalledWith(detail)
    expect(f.run.onContextError).toHaveBeenLastCalledWith(detail)
  })

  it('removes the live bullet and reports the error when execution fails', async () => {
    const f = fixture({
      execution: async (_input, observers) => {
        observers.onDelta?.('Partial')
        throw new Error('Model failed.')
      },
    })
    const before = editor.getText()
    await runLocalSkill(f.run, f.dependencies)
    expect(editor.getText()).toBe(before)
    expect(f.events.slice(-1)[0]).toEqual({ id: 'run', phase: 'error', kind: 'skill', label: 'Run /ask Why?', nodeId: 'invocation', detail: 'Model failed.', durationMs: 800 })
    expect(f.run.onError).toHaveBeenLastCalledWith('Model failed.')
  })

  it('reports a cancelled reply with a cleared answer and no error', async () => {
    const f = fixture({ followUp: true, execution: async () => { throw new DOMException('Agent run cancelled.', 'AbortError') } })
    await runLocalSkill(f.run, f.dependencies)
    expect(f.events.slice(-1)[0]).toEqual({ id: 'run', phase: 'cancelled', kind: 'skill', label: 'Run /ask Why?', nodeId: 'invocation', durationMs: 800, answer: '' })
    expect(f.run.onError).toHaveBeenLastCalledWith(null)
    expect(f.run.onContextError).not.toHaveBeenCalled()
  })

  it('does not write to the outline or start an executor once cancelled', async () => {
    const f = fixture()
    f.controller.abort(new DOMException('Skill cancelled by the user.', 'AbortError'))
    const before = editor.getJSON()
    await runLocalSkill(f.run, f.dependencies)
    expect(f.dependencies.createExecutor).not.toHaveBeenCalled()
    expect(editor.getJSON()).toEqual(before)
    expect(f.events.slice(-1)[0]).toMatchObject({ id: 'run', phase: 'cancelled' })
  })
})
