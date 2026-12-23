import { beforeEach, describe, expect, it, vi } from 'vitest'

const shell = vi.hoisted(() => ({
  stdout: undefined as ((data: string) => void) | undefined,
  stderr: undefined as ((data: string) => void) | undefined,
  handlers: new Map<string, (value: unknown) => void>(),
  kill: vi.fn(async () => undefined),
  written: [] as string[],
  create: vi.fn(),
}))

vi.mock('@tauri-apps/plugin-shell', () => ({
  Command: {
    create: shell.create.mockImplementation(() => ({
      stdout: { on: (_event: string, handler: (data: string) => void) => { shell.stdout = handler } },
      stderr: { on: (_event: string, handler: (data: string) => void) => { shell.stderr = handler } },
      on: (event: string, handler: (value: unknown) => void) => shell.handlers.set(event, handler),
      spawn: async () => ({ kill: shell.kill, write: async (line: string) => { shell.written.push(line) } }),
    })),
  },
}))

import { SidecarProcess, type SidecarProcessError } from './sidecarProcess'

async function spawn(maxLineCharacters = 100) {
  const messages: unknown[] = []
  const failures: SidecarProcessError[] = []
  const process = await SidecarProcess.spawn({
    entry: 'index',
    label: 'Test sidecar',
    env: {},
    maxLineCharacters,
    maxStderrCharacters: 20,
    redact: (text) => text.replace('secret', '[REDACTED]'),
    onMessage: (message) => messages.push(message),
    onFailure: (failure) => failures.push(failure),
  })
  return { process, messages, failures }
}

beforeEach(() => {
  shell.kill.mockClear()
  shell.create.mockClear()
  shell.written.length = 0
  shell.handlers.clear()
})

describe('SidecarProcess', () => {
  it('spawns a named entry without a caller-supplied path, frames lines across chunks and writes JSONL', async () => {
    const { process, messages } = await spawn()
    expect(shell.create).toHaveBeenCalledWith('node-sidecar-index', [], { env: {} })
    shell.stdout?.('{"a":1}\n{"b"')
    shell.stdout?.(':2}\n\n')
    expect(messages).toEqual([{ a: 1 }, { b: 2 }])
    await process.write({ type: 'abort' })
    expect(shell.written).toEqual(['{"type":"abort"}\n'])
  })

  it('fails and kills the process on an oversized line', async () => {
    const { process, failures } = await spawn(10)
    shell.stdout?.('x'.repeat(11))
    expect(failures.map(({ kind, message }) => ({ kind, message }))).toEqual([
      { kind: 'oversized', message: 'Test sidecar output exceeded the allowed message size.' },
    ])
    expect(shell.kill).toHaveBeenCalledTimes(1)
    expect(process.running).toBe(false)
    await expect(process.write({})).rejects.toThrow('not running')
  })

  it('fails once on malformed output and ignores what follows', async () => {
    const { messages, failures } = await spawn()
    shell.stdout?.('not json\n{"a":1}\n')
    shell.handlers.get('close')?.({ code: 1, signal: null })
    expect(messages).toEqual([])
    expect(failures.map(({ kind }) => kind)).toEqual(['malformed'])
  })

  it('reports an unexpected exit but not a deliberate stop', async () => {
    const first = await spawn()
    shell.handlers.get('close')?.({ code: 3, signal: null })
    expect(first.failures[0]).toMatchObject({ kind: 'exit', exit: { code: 3, signal: null } })

    const second = await spawn()
    await second.process.kill()
    shell.handlers.get('close')?.({ code: 0, signal: null })
    expect(second.failures).toEqual([])
  })

  it('keeps a bounded, redacted stderr tail', async () => {
    const { process } = await spawn()
    shell.stderr?.('the secret leaked')
    shell.stderr?.('0123456789abcdefghij')
    expect(process.stderr).not.toContain('secret')
    expect(process.stderr.length).toBeLessThanOrEqual(20)
  })
})
