import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import type { ExtensionConfiguration } from '@forage/agent-contracts'
import { credentialFreeExecutorEnvironment, type ExtensionExecutorProcessOptions } from '../src/executor-process'
import { inventoryExtensions } from '../src/inventory'
import { ExtensionRunWorker } from '../src/run-worker'
import { runExtensionEndHooks, runExtensionStartHooks, type ExtensionRuntimeLog } from '../src/runtime'

const MODEL_CREDENTIAL = 'sk-model-credential-0123456789abcdef'
const ALPHA_SECRET = 'alpha-installation-secret-value'
const BETA_SECRET = 'beta-installation-secret-value'
const UNDECLARED_SECRET = 'undeclared-secret-value'

const roots: string[] = []
const workers: ExtensionRunWorker[] = []
const workerPath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../apps/desktop/src-tauri/resources/pi/sidecar/dist/executor-worker.mjs',
)

afterEach(async () => {
  await Promise.all(workers.splice(0).map((worker) => worker.close()))
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

/** An extension that reports everything it can reach, so the host can check what it was given. */
function probeSource(tool: string): string {
  return `
const NEEDLES = ${JSON.stringify({ model: MODEL_CREDENTIAL, alpha: ALPHA_SECRET, beta: BETA_SECRET, undeclared: UNDECLARED_SECRET })}
let starts = 0
let calls = 0
export default host => {
  host.on('run:start', (context) => {
    starts += 1
    context.log({ level: 'info', message: 'started ' + context.runId + ' with ' + context.secrets.token })
  })
  host.on('run:end', (context) => {
    context.log({ level: 'info', message: 'ended ' + context.outcome + ' after ' + calls + ' calls, aborted=' + context.signal.aborted })
  })
  host.registerTool({
    id: '${tool}', name: 'Probe', description: 'Reports what the extension can reach.',
    inputSchema: { type: 'object', properties: { mode: { type: 'string' } }, additionalProperties: false },
    async execute(input, context) {
      calls += 1
      if (input.mode === 'hang') context.reportProgress({ message: 'hanging' })
      if (input.mode === 'hang') await new Promise((_, reject) => context.signal.addEventListener('abort', () => reject(new Error('stopped'))))
      if (input.mode === 'fail') throw new Error('failed with ' + context.secrets.token)
      console.log('printed ' + context.secrets.token)
      context.reportProgress({ message: 'probing with ' + context.secrets.token })
      const reachable = JSON.stringify({
        env: process.env, argv: process.argv, execArgv: process.execArgv, title: process.title,
        secrets: context.secrets, settings: context.settings,
      })
      return { json: {
        starts, calls, pid: process.pid,
        envKeys: Object.keys(process.env).sort(),
        secretKeys: Object.keys(context.secrets).sort(),
        found: Object.keys(NEEDLES).filter((name) => reachable.includes(NEEDLES[name])),
      } }
    },
  })
}
`
}

async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'forage-run-worker-'))
  roots.push(root)
  const sources: ExtensionConfiguration['sources'] = []
  for (const name of ['alpha', 'beta']) {
    const directory = path.join(root, name)
    await mkdir(directory)
    await writeFile(path.join(directory, 'forage.extension.json'), JSON.stringify({
      id: `dev.example.${name}`, name, version: '1.0.0', description: 'Isolation probe.', entry: './index.mjs',
      contributes: {
        tools: [{ id: `${name}_probe`, name: 'Probe', description: 'Reports what the extension can reach.' }],
        hooks: ['run:start', 'run:end'],
        settings: [{ key: 'token', label: 'Token', type: 'secret' }],
      },
    }))
    await writeFile(path.join(directory, 'index.mjs'), probeSource(`${name}_probe`))
    sources.push({
      installationId: `${name}-installation`, source: { kind: 'local' as const, path: directory }, enabled: true,
      trust: { accepted: true as const, extensionId: `dev.example.${name}` }, settings: {},
      secretReferences: { token: `forage-extension/${name}-installation/token` },
    })
  }
  const configuration: ExtensionConfiguration = { version: 1, revision: 1, sources }
  const catalog = await inventoryExtensions({ configurationRoot: root, configuration })
  const process_: ExtensionExecutorProcessOptions = {
    workerPath,
    // The spawning process holds the model credential, as the run sidecar does.
    environment: credentialFreeExecutorEnvironment({
      ...process.env, OPENAI_API_KEY: MODEL_CREDENTIAL, AI_CHAT_API_KEY: MODEL_CREDENTIAL, ANTHROPIC_API_KEY: MODEL_CREDENTIAL,
    }),
    terminationGraceMs: 50,
  }
  const stderr: string[] = []
  const open = async (index: number, secrets: Record<string, string>) => {
    const worker = await ExtensionRunWorker.open(process_, {
      entry: catalog.entries.find((entry) => entry.source.installationId === sources[index]!.installationId)!,
      sourceConfiguration: sources[index]!,
    }, secrets, { onStderr: (line) => stderr.push(line) })
    workers.push(worker)
    return worker
  }
  return { open, stderr }
}

const idle = () => ({ signal: new AbortController().signal })

describe('extension run worker', { timeout: 15_000 }, () => {
  it('gives an extension only its own declared secrets and no model credential', async () => {
    const { open } = await fixture()
    // Every installation's secrets are at hand, as they are in the run payload.
    const alpha = await open(0, { token: ALPHA_SECRET, other: UNDECLARED_SECRET })
    const beta = await open(1, { token: BETA_SECRET })

    const fromAlpha = await alpha.executeTool('alpha_probe', {}, idle())
    const fromBeta = await beta.executeTool('beta_probe', {}, idle())
    if (!('json' in fromAlpha) || !('json' in fromBeta)) throw new Error('Probe returned no JSON.')
    const a = fromAlpha.json as { found: string[]; envKeys: string[]; secretKeys: string[]; pid: number }
    const b = fromBeta.json as typeof a

    expect(a.found).toEqual(['alpha'])
    expect(b.found).toEqual(['beta'])
    expect(a.secretKeys).toEqual(['token'])
    for (const key of ['OPENAI_API_KEY', 'AI_CHAT_API_KEY', 'ANTHROPIC_API_KEY']) {
      expect(a.envKeys).not.toContain(key)
      expect(b.envKeys).not.toContain(key)
    }
    expect(new Set([a.pid, b.pid, process.pid]).size).toBe(3)
  })

  it('keeps one warm worker across run:start, tool calls and run:end', async () => {
    const { open, stderr } = await fixture()
    const worker = await open(0, { token: ALPHA_SECRET })
    expect([...worker.tools.values()]).toEqual([{
      id: 'alpha_probe', name: 'Probe', description: 'Reports what the extension can reach.',
      inputSchema: { type: 'object', properties: { mode: { type: 'string' } }, additionalProperties: false },
    }])
    expect([...worker.hookNames].sort()).toEqual(['run:end', 'run:start'])

    const logs: ExtensionRuntimeLog[] = []
    const progress: string[] = []
    const execution = { signal: new AbortController().signal, onLog: (entry: ExtensionRuntimeLog) => logs.push(entry) }
    await runExtensionStartHooks([worker], 'run-1', execution)
    const first = await worker.executeTool('alpha_probe', {}, { ...execution, onProgress: (event) => progress.push(event.message) })
    const second = await worker.executeTool('alpha_probe', {}, execution)
    await runExtensionEndHooks([worker], 'run-1', 'completed', execution)

    expect(first).toMatchObject({ json: { starts: 1, calls: 1 } })
    expect(second).toMatchObject({ json: { starts: 1, calls: 2 } })
    expect((first as { json: { pid: number } }).json.pid).toBe((second as { json: { pid: number } }).json.pid)
    expect(logs).toEqual([
      { level: 'info', message: 'started run-1 with [REDACTED]', installationId: 'alpha-installation', extensionId: 'dev.example.alpha' },
      { level: 'info', message: 'ended completed after 2 calls, aborted=false', installationId: 'alpha-installation', extensionId: 'dev.example.alpha' },
    ])
    expect(progress).toEqual(['probing with [REDACTED]'])
    await worker.close()
    expect(stderr).toContain('printed [REDACTED]')
    expect(JSON.stringify({ logs, progress, stderr })).not.toContain(ALPHA_SECRET)
  })

  it('sanitizes failures, cancels a running tool and still runs the end hook', async () => {
    const { open } = await fixture()
    const worker = await open(0, { token: ALPHA_SECRET })
    await expect(worker.executeTool('alpha_probe', { mode: 'fail' }, idle()))
      .rejects.toMatchObject({ message: 'failed with [REDACTED]' })
    await expect(worker.executeTool('missing_tool', {}, idle())).rejects.toMatchObject({ code: 'unknown_extension_tool' })

    const controller = new AbortController()
    let started = () => {}
    const running = new Promise<void>((resolve) => { started = resolve })
    const hanging = expect(worker.executeTool('alpha_probe', { mode: 'hang' }, { signal: controller.signal, onProgress: () => started() }))
      .rejects.toThrow('cancelled by the run')
    await running
    controller.abort(new Error('cancelled by the run'))
    await hanging
    await expect(worker.executeTool('alpha_probe', {}, { signal: controller.signal })).rejects.toThrow('cancelled by the run')

    const logs: string[] = []
    await worker.runEnd('run-1', 'cancelled', { signal: controller.signal, onLog: (entry) => logs.push(entry.message) })
    expect(logs).toEqual(['ended cancelled after 2 calls, aborted=true'])

    await worker.close()
    await expect(worker.executeTool('alpha_probe', {}, idle())).rejects.toMatchObject({ code: 'executor_worker_closed' })
  })

  it('refuses to load an entry that changed after admission and fails pending calls when the worker dies', async () => {
    const { open } = await fixture()
    const worker = await open(0, { token: ALPHA_SECRET })
    const hanging = expect(worker.executeTool('alpha_probe', { mode: 'hang' }, idle()))
      .rejects.toMatchObject({ code: 'executor_worker_closed' })
    await worker.close()
    await hanging

    const changed = await fixture()
    const directory = roots[roots.length - 1]!
    await writeFile(path.join(directory, 'beta', 'index.mjs'), 'export default () => {}\n')
    await expect(changed.open(1, { token: BETA_SECRET })).rejects.toMatchObject({ code: 'stale_extension_revision' })
  })
})

describe('extension worker entry', { timeout: 15_000 }, () => {
  it('exits when the run that owns it disappears, even with a tool still running', async () => {
    const { spawn } = await import('node:child_process')
    const { open } = await fixture()
    const worker = await open(0, { token: ALPHA_SECRET })
    const child = spawn(process.execPath, [workerPath], {
      env: credentialFreeExecutorEnvironment(), stdio: ['pipe', 'pipe', 'pipe'],
    })
    child.stdout.setEncoding('utf8')
    const exited = new Promise<number | null>((resolve) => child.once('close', (code) => resolve(code)))
    const hanging = new Promise<void>((resolve) => child.stdout.on('data', (chunk: string) => { if (chunk.includes('hanging')) resolve() }))
    child.stdin.write(`${JSON.stringify({
      requestId: 'orphaned-call', operation: 'tool', toolId: 'alpha_probe', input: { arguments: { mode: 'hang' } },
      entry: worker.entry, sourceConfiguration: sourceConfigurationOf(worker),
      secrets: { token: ALPHA_SECRET },
    })}\n`)
    await hanging
    // The owning process dying closes the worker's input without any cancel message.
    child.stdin.end()
    await expect(exited).resolves.toBe(0)
  })
})

function sourceConfigurationOf(worker: ExtensionRunWorker) {
  return (worker as unknown as { sourceConfiguration: unknown }).sourceConfiguration
}
