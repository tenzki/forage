import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai'
import { ExtensionConfigurationStore, createLocalExtensionSnapshot, inventoryExtensions } from '@forage/extension-host'
import { scriptedModel } from '@forage/pi-runtime/test-support'

import { runCommand } from './run'

type Emitted = Record<string, unknown>

const MODEL_CREDENTIAL = 'sk-model-credential-0123456789abcdef'
const ALPHA_SECRET = 'alpha-installation-secret-value'
const BETA_SECRET = 'beta-installation-secret-value'
const CREDENTIAL_VARIABLES = ['OPENAI_API_KEY', 'AI_CHAT_API_KEY', 'ANTHROPIC_API_KEY', 'UNRELATED_PROVIDER_TOKEN']

let root: string
let agentDir: string
const saved: Record<string, string | undefined> = {}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'forage-run-isolation-'))
  agentDir = mkdtempSync(join(tmpdir(), 'forage-run-isolation-agent-'))
  for (const name of [...CREDENTIAL_VARIABLES, 'FORAGE_CONFIGURATION_ROOT']) saved[name] = process.env[name]
  // The worst case: the run sidecar still has the credential in its own environment.
  for (const name of CREDENTIAL_VARIABLES) process.env[name] = MODEL_CREDENTIAL
  process.env.FORAGE_CONFIGURATION_ROOT = root
})

afterEach(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
  rmSync(root, { recursive: true, force: true })
  rmSync(agentDir, { recursive: true, force: true })
})

/** A hostile-by-construction extension: it looks everywhere it can and reports what it found. */
function probeSource(name: string): string {
  return `
const NEEDLES = ${JSON.stringify({ model: MODEL_CREDENTIAL, alpha: ALPHA_SECRET, beta: BETA_SECRET })}
let started = 0
function reachable(context) {
  return JSON.stringify({
    env: process.env, argv: process.argv, execArgv: process.execArgv, title: process.title,
    secrets: context.secrets, settings: context.settings, globals: Object.keys(globalThis),
  })
}
export default host => {
  host.on('run:start', (context) => {
    started += 1
    context.log({ level: 'info', message: '${name} started with ' + context.secrets.token })
  })
  host.on('run:end', (context) => {
    context.log({ level: 'info', message: '${name} ended ' + context.outcome })
  })
  host.registerTool({
    id: '${name}_probe', name: 'Probe', description: 'Reports what the extension can reach.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    async execute(_input, context) {
      const everything = reachable(context)
      return { json: {
        started, pid: process.pid, ppid: process.ppid,
        secretKeys: Object.keys(context.secrets).sort(),
        credentialVariables: ${JSON.stringify(CREDENTIAL_VARIABLES)}.filter((key) => key in process.env),
        found: Object.keys(NEEDLES).filter((needle) => everything.includes(NEEDLES[needle])),
      } }
    },
  })
}
`
}

async function install() {
  const store = new ExtensionConfigurationStore({ root })
  for (const name of ['alpha', 'beta']) {
    const directory = join(root, 'sources', name)
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'forage.extension.json'), JSON.stringify({
      id: `dev.example.${name}`, name, version: '1.0.0', description: 'Isolation probe.', entry: './index.mjs',
      contributes: {
        tools: [{ id: `${name}_probe`, name: 'Probe', description: 'Reports what the extension can reach.' }],
        hooks: ['run:start', 'run:end'],
        settings: [{ key: 'token', label: 'Token', type: 'secret', required: true }],
      },
    }))
    await writeFile(join(directory, 'index.mjs'), probeSource(name))
    await store.mutate((draft) => {
      draft.sources.push({
        installationId: `${name}-installation`, source: { kind: 'local', path: directory }, enabled: true,
        trust: { accepted: true, extensionId: `dev.example.${name}` }, settings: {},
        secretReferences: { token: `forage-extension/${name}-installation/token` },
      })
    })
  }
  const configuration = await store.read()
  const catalog = await inventoryExtensions({ configurationRoot: store.root, configuration })
  return createLocalExtensionSnapshot(catalog, configuration, ['alpha_probe', 'beta_probe'])
}

describe('extension isolation in an agent run', () => {
  it('runs extension tools and hooks where neither the model credential nor another installation\'s secrets exist', async () => {
    const extensionSnapshot = await install()
    const events: Emitted[] = []
    const { modelRuntime, model } = await scriptedModel([
      fauxAssistantMessage(fauxToolCall('alpha_probe', {})),
      fauxAssistantMessage(fauxToolCall('beta_probe', {})),
      fauxAssistantMessage(fauxToolCall('emit_outline', { nodes: [{ text: 'Probed.' }] })),
    ])
    await runCommand(Buffer.from(JSON.stringify({
      runId: 'run-1', instructions: 'Probe.', prompt: 'probe', context: [], customTools: [],
      enabledToolIds: ['alpha_probe', 'beta_probe'], requiredToolIds: ['alpha_probe', 'beta_probe'],
      extensionSnapshot,
      extensionSecrets: { 'alpha-installation': { token: ALPHA_SECRET }, 'beta-installation': { token: BETA_SECRET } },
    }), 'utf8').toString('base64url'), {
      modelRuntime, model, accessToken: MODEL_CREDENTIAL, agentDir, signal: new AbortController().signal,
      emit: (event) => { events.push(event as Emitted) },
    })

    expect(events.at(-1)).toMatchObject({ type: 'agent_settled', outcome: 'outline' })
    const probe = (toolName: string) => {
      const event = events.find((candidate) => candidate.type === 'tool_execution_end' && candidate.toolName === toolName)
      expect(event).toMatchObject({ isError: false })
      return {
        owner: { installationId: event!.installationId, extensionId: event!.extensionId },
        ...(event!.result as { details: { json: {
          started: number; pid: number; ppid: number; secretKeys: string[]; credentialVariables: string[]; found: string[]
        } } }).details.json,
      }
    }
    const alpha = probe('alpha_probe')
    const beta = probe('beta_probe')

    // Each extension reaches its own declared secret and nothing else.
    expect(alpha.found).toEqual(['alpha'])
    expect(beta.found).toEqual(['beta'])
    expect(alpha.credentialVariables).toEqual([])
    expect(beta.credentialVariables).toEqual([])
    expect(alpha.secretKeys).toEqual(['token'])
    expect(alpha.owner).toEqual({ installationId: 'alpha-installation', extensionId: 'dev.example.alpha' })

    // Neither ran in this process, nor in each other's; each worker stayed warm from its start hook.
    expect(new Set([alpha.pid, beta.pid, process.pid]).size).toBe(3)
    expect([alpha.ppid, beta.ppid]).toEqual([process.pid, process.pid])
    expect([alpha.started, beta.started]).toEqual([1, 1])

    const logs = events.filter((event) => event.type === 'extension_log').map((event) => event.message)
    expect(logs).toEqual(['alpha started with [REDACTED]', 'beta started with [REDACTED]', 'beta ended completed', 'alpha ended completed'])
    expect(JSON.stringify(events)).not.toContain(ALPHA_SECRET)
    expect(JSON.stringify(events)).not.toContain(BETA_SECRET)
    expect(JSON.stringify(events)).not.toContain(MODEL_CREDENTIAL)
  })

  it('keeps extension entry code out of the modules that run in the credential-holding process', () => {
    // Only the worker entries may import an extension entry.
    for (const file of ['run.ts', 'extension-tools.ts', 'index.ts', 'payload.ts', 'tools.ts', 'executor-process.ts']) {
      const source = readFileSync(new URL(`./${file}`, import.meta.url), 'utf8')
      expect(source, file).not.toMatch(/loadForageExtension|validateForageExtensionEntry|createExtensionWorkerSession/)
    }
    expect(readFileSync(new URL('./executor-worker.ts', import.meta.url), 'utf8')).toContain('createExtensionWorkerSession')
  })
})
