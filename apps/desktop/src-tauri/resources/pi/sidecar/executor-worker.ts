#!/usr/bin/env node
import { createExtensionWorkerSession } from '@forage/extension-host'

/**
 * The only sidecar entry that imports extension code. It is started with an allowlisted
 * environment and reads its requests, one JSON document per line, from standard input. A
 * one-shot caller writes a single request and closes the stream; an agent run keeps the stream
 * open so the loaded extension stays warm until the run ends.
 */
const MAX_INPUT = 1_000_000
let buffer = ''
let ended = false
let warm = false
const ORPHAN_GRACE_MS = 250

const session = createExtensionWorkerSession((event) => {
  process.stdout.write(`${JSON.stringify(event)}\n`)
})

process.on('SIGTERM', () => {
  session.abortAll(new Error('Executor worker cancelled.'))
  // A run worker has no request to finish once its host asks it to stop.
  if (!ended) void session.idle().then(() => process.exit(0))
})
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk: string) => {
  buffer += chunk
  let newline = buffer.indexOf('\n')
  while (newline >= 0) {
    warm = true
    accept(buffer.slice(0, newline))
    buffer = buffer.slice(newline + 1)
    newline = buffer.indexOf('\n')
  }
  if (buffer.length > MAX_INPUT) fail('Executor worker input exceeded the allowed size.')
})
process.stdin.on('end', () => {
  ended = true
  if (warm) {
    // The run that owned this worker is gone, cleanly or not. Nothing may outlive it.
    session.abortAll(new Error('Executor worker cancelled.'))
    setTimeout(() => process.exit(0), ORPHAN_GRACE_MS).unref()
    void session.idle().then(() => process.exit(0))
    return
  }
  accept(buffer)
  buffer = ''
  void session.idle().then(() => { process.exitCode ??= 0 })
})

function accept(line: string): void {
  if (!line.trim()) return
  if (line.length > MAX_INPUT) fail('Executor worker input exceeded the allowed size.')
  let value: unknown
  try {
    value = JSON.parse(line)
  } catch {
    fail('Executor worker input was not valid JSON.')
  }
  session.handle(value).catch((error: unknown) => fail(error instanceof Error ? error.message : String(error)))
}

function fail(reason: string): never {
  process.stderr.write(`${reason}\n`)
  process.exit(1)
}
