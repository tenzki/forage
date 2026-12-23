import { afterEach, describe, expect, it, vi } from 'vitest'
import { Editor } from '@tiptap/core'
import StarterKit from '@tiptap/starter-kit'
import type { ExtensionCatalog, ExtensionConfiguration, ExtensionSkillDefinition } from '@forage/agent-contracts'
import { BulletAttributes } from '../editor/extensions'
import { InternalLink } from '../editor/internalLinks'
import type { ActivityEvent } from './activity'
import type { ExtensionExecutorBridge, PreparedExtensionExecutorAdmission } from './extensionExecutorClient'
import type { ExtensionExecutorOptions } from './extensionSkillInvocation'
import { runExtensionSkill, type ExtensionSkillDependencies } from './extensionSkillStrategy'
import { createRunActivityEmitter } from './runActivityEmitter'

const skill: ExtensionSkillDefinition = {
  id: 'label-skill', label: 'label-skill', description: 'Label notes', execution: 'extension',
  executor: { extensionId: 'dev.example.notes', executorId: 'label_notes' }, configuration: { contains: 'match' },
}
const manifest = {
  id: 'dev.example.notes', name: 'Notes', version: '1.0.0', description: 'Generic notes fixture.', entry: './index.js',
  contributes: { tools: [], hooks: [], settings: [], executors: [{
    id: 'label_notes', name: 'Label notes', description: 'Label matching notes.', allowEmptyPrompt: true,
    configuration: { fields: [{ key: 'contains', label: 'Contains', type: 'text' as const, required: true }] },
  }] },
}
const catalog: ExtensionCatalog = {
  version: 1, revision: 'a'.repeat(64), entries: [{
    source: { kind: 'local', installationId: 'notes-install', requestedPath: '/notes', canonicalPath: '/notes' },
    manifest,
    provenance: { installationId: 'notes-install', extensionId: manifest.id, sourceKind: 'local', sourceRevision: 'source-1', entryDigest: 'b'.repeat(64) },
    status: 'ready', tools: [], executors: manifest.contributes.executors.map((executor) => ({ ...executor, available: true, diagnostics: [] })), diagnostics: [],
  }],
}
const configuration: ExtensionConfiguration = {
  version: 1, revision: 41, sources: [{
    installationId: 'notes-install', source: { kind: 'local', path: '/notes' }, enabled: true,
    trust: { accepted: true, extensionId: manifest.id }, settings: {}, secretReferences: { token: 'vault/notes-token' },
  }],
}
const executorOptions: ExtensionExecutorOptions = (current) => (current?.entries ?? []).flatMap((entry) => (entry.executors ?? []).map((executor) => ({
  extensionId: entry.manifest!.id, executorId: executor.id, name: executor.name, description: executor.description,
  sourceName: entry.manifest!.name, installationId: entry.source.installationId,
  allowEmptyPrompt: executor.allowEmptyPrompt ?? false, configuration: executor.configuration, available: executor.available,
})))

describe('extension skill strategy', () => {
  let editor: Editor
  afterEach(() => editor?.destroy())

  function fixture(options: { inventory?: 'ready' | 'missing'; mode?: 'local' | 'server' } = {}) {
    editor = new Editor({
      element: document.createElement('div'),
      extensions: [StarterKit.configure({ trailingNode: false }), BulletAttributes, InternalLink],
      content: { type: 'doc', content: [{ type: 'bulletList', content: [{
        type: 'listItem', attrs: { nodeId: 'parent' }, content: [
          { type: 'paragraph', content: [{ type: 'text', text: 'Parent' }] },
          { type: 'bulletList', content: [
            { type: 'listItem', attrs: { nodeId: 'candidate' }, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Match this' }] }] },
            { type: 'listItem', attrs: { nodeId: 'invocation' }, content: [{ type: 'paragraph', content: [{ type: 'text', text: '/label-skill' }] }] },
          ] },
        ],
      }] }] },
    })
    const events: ActivityEvent[] = []
    const release = vi.fn(async () => undefined)
    const execute = vi.fn(async (_secrets: unknown, observers?: { onProgress?: (progress: { message: string; completed?: number; total?: number }) => void; onLog?: (entry: { level: 'debug' | 'info' | 'warn' | 'error'; message: string }) => void }) => {
      observers?.onProgress?.({ message: 'Labelling', completed: 1, total: 2 })
      observers?.onLog?.({ level: 'debug', message: 'hidden' })
      observers?.onLog?.({ level: 'info', message: 'Labelled one note' })
      return { nodes: [{ type: 'text' as const, segments: [{ type: 'text' as const, text: 'Prepared result' }] }] }
    })
    const admit = vi.fn(async (input): Promise<PreparedExtensionExecutorAdmission> => ({
      admissionId: 'admission', executorSnapshot: {
        version: 1, catalogRevision: catalog.revision, configurationRevision: configuration.revision,
        source: { installationId: 'notes-install', extensionId: manifest.id, sourceRevision: 'source-1', entryDigest: 'b'.repeat(64), executorId: 'label_notes' },
      },
      portableConfigurationRevision: input.portableConfigurationRevision,
      configuration: input.configuration,
      context: input.context,
      plan: { selectedNodeIds: ['candidate'], requestedReferenceIds: ['candidate'], admittedReferenceIds: ['candidate'], annotations: [], data: {} },
      execute: execute as unknown as PreparedExtensionExecutorAdmission['execute'],
      release,
    }))
    let inventory = options.inventory === 'missing'
      ? { catalog: null, configuration: null }
      : { catalog, configuration }
    const dependencies = {
      repository: {
        storageMode: vi.fn(async () => options.mode ?? 'local' as const),
        identity: vi.fn(async () => ({ outlineId: 'outline' })),
        admitAgentRun: vi.fn(async () => undefined),
        beginAgentAttempt: vi.fn(async () => 1),
        settleAgentRun: vi.fn(async () => undefined),
        placeAgentRunResult: vi.fn(async () => undefined),
      },
      extensions: {
        snapshot: vi.fn(() => inventory),
        refresh: vi.fn(async () => { inventory = { catalog, configuration } }),
        toolOptions: () => [],
        executorOptions,
      },
      credentialVault: { load: vi.fn(async (reference: string) => `secret:${reference}`) },
      bridge: { admit } satisfies ExtensionExecutorBridge,
      now: () => '2026-11-11T10:00:00.000Z',
    } satisfies ExtensionSkillDependencies
    const controller = new AbortController()
    const times = [1_000, 1_300]
    const run = {
      runId: 'run', editor, origin: editor, invocationNodeId: 'invocation', prompt: '', signal: controller.signal,
      registerCancellation: vi.fn(),
      activity: createRunActivityEmitter({
        report: (event) => { events.push(event) }, callId: 'run', label: 'Run /label-skill', nodeId: 'invocation', timeFailures: false,
        now: () => times.shift() ?? 9_999,
      }),
      onError: vi.fn(), onContextError: vi.fn(), skill,
    }
    return { run, dependencies, events, controller, admit, execute, release }
  }

  it('admits, retains and places the result, reporting one consistent call', async () => {
    const f = fixture()
    await runExtensionSkill(f.run, f.dependencies)

    expect(f.dependencies.extensions.refresh).not.toHaveBeenCalled()
    expect(f.dependencies.credentialVault.load).toHaveBeenCalledWith('vault/notes-token')
    expect(f.execute).toHaveBeenCalledWith({ token: 'secret:vault/notes-token' }, expect.anything())
    expect(f.dependencies.repository.admitAgentRun).toHaveBeenCalledWith(expect.objectContaining({ id: 'run', outlineId: 'outline' }))
    expect(f.dependencies.repository.settleAgentRun).toHaveBeenCalledWith('run', 'completed_unplaced', 'result:run', expect.anything(), null, '2026-11-11T10:00:00.000Z')
    expect(f.dependencies.repository.placeAgentRunResult).toHaveBeenCalledWith('run', '2026-11-11T10:00:00.000Z')
    expect(editor.getText()).toContain('Prepared result')
    expect(f.release).toHaveBeenCalledOnce()
    expect(f.events).toEqual([
      { id: 'run', phase: 'start', kind: 'skill', label: 'Run /label-skill', nodeId: 'invocation' },
      { id: 'progress-run', callId: 'run', phase: 'start', kind: 'thinking', label: 'Labelling', detail: '1 of 2 complete', nodeId: 'invocation' },
      { id: 'extension-log-run-1', callId: 'run', phase: 'complete', kind: 'thinking', label: 'Labelled one note', nodeId: 'invocation' },
      { id: 'outline-run', callId: 'run', phase: 'complete', kind: 'output', label: 'Outline updated', nodeId: expect.any(String) },
      { id: 'run', phase: 'complete', kind: 'skill', label: 'Run /label-skill', nodeId: 'invocation', placementPending: false, durationMs: 300 },
    ])
    expect(f.run.onError.mock.calls).toEqual([[null]])
    expect(f.run.onContextError).toHaveBeenLastCalledWith(null)
  })

  it('refreshes a missing inventory before admission', async () => {
    const f = fixture({ inventory: 'missing' })
    await runExtensionSkill(f.run, f.dependencies)
    expect(f.dependencies.extensions.refresh).toHaveBeenCalledOnce()
    expect(f.admit).toHaveBeenCalledWith(expect.objectContaining({ catalog, localConfiguration: configuration }), expect.anything())
    expect(f.events.slice(-1)[0]).toMatchObject({ id: 'run', phase: 'complete', placementPending: false })
  })

  it('refuses server mode before admission and reports an untimed error', async () => {
    const f = fixture({ mode: 'server' })
    await runExtensionSkill(f.run, f.dependencies)
    const detail = 'This skill uses a device-local extension executor and cannot run in server mode. No desktop fallback was attempted.'
    expect(f.admit).not.toHaveBeenCalled()
    expect(f.events).toEqual([
      { id: 'run', phase: 'start', kind: 'skill', label: 'Run /label-skill', nodeId: 'invocation' },
      { id: 'run', phase: 'error', kind: 'skill', label: 'Run /label-skill', nodeId: 'invocation', detail },
    ])
    expect(f.run.onError).toHaveBeenLastCalledWith(detail)
    expect(f.run.onContextError).toHaveBeenLastCalledWith(detail)
  })

  it('retains the result when placement cannot be finalized', async () => {
    const f = fixture()
    f.dependencies.repository.placeAgentRunResult.mockRejectedValue(new Error('Store is busy.'))
    await runExtensionSkill(f.run, f.dependencies)
    expect(f.events.slice(-2)).toEqual([
      { id: 'run', phase: 'complete', kind: 'skill', label: 'Run /label-skill', nodeId: 'invocation', detail: 'Store is busy.', placementPending: true, durationMs: 300 },
      { id: 'placement-run', callId: 'run', phase: 'complete', kind: 'output', label: 'Result retained — select a bullet and choose Place here', detail: 'Store is busy.' },
    ])
    expect(f.run.onError).toHaveBeenLastCalledWith('The extension result was retained because placement could not be finalized.')
    expect(f.release).toHaveBeenCalledOnce()
  })

  it('reports cancellation during admission without running the executor', async () => {
    const f = fixture()
    f.controller.abort(new DOMException('Skill cancelled by the user.', 'AbortError'))
    await runExtensionSkill(f.run, f.dependencies)
    expect(f.admit).not.toHaveBeenCalled()
    expect(f.execute).not.toHaveBeenCalled()
    expect(f.events.slice(-1)[0]).toEqual({ id: 'run', phase: 'cancelled', kind: 'skill', label: 'Run /label-skill', nodeId: 'invocation' })
    expect(f.run.onError).toHaveBeenLastCalledWith(null)
    expect(f.run.onContextError).toHaveBeenLastCalledWith(null)
  })

  it('releases the admission and settles the run failed when the executor throws', async () => {
    const f = fixture()
    f.execute.mockRejectedValue(new Error('Executor crashed.'))
    await runExtensionSkill(f.run, f.dependencies)
    expect(f.dependencies.repository.settleAgentRun).toHaveBeenCalledWith('run', 'failed', null, null, 'execution_failed', expect.any(String))
    expect(f.release).toHaveBeenCalledOnce()
    expect(f.events.slice(-1)[0]).toMatchObject({ id: 'run', phase: 'error', detail: 'Executor crashed.' })
    expect(editor.getText()).not.toContain('Prepared result')
  })
})
