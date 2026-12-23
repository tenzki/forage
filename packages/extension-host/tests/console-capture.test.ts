import { afterEach, describe, expect, it } from 'vitest'
import { withRedirectedConsole } from '../src/console-capture'

const METHODS = ['log', 'info', 'warn', 'error', 'debug'] as const
const original = Object.fromEntries(METHODS.map((method) => [method, console[method]]))
afterEach(() => { Object.assign(console, original) })

function deferred() {
  let release = () => {}
  const promise = new Promise<void>((resolve) => { release = resolve })
  return { promise, release }
}

function expectConsoleRestored() {
  for (const method of METHODS) expect(console[method]).toBe(original[method])
}

describe('console capture', () => {
  it('restores the console after overlapping captures that finish out of order', async () => {
    const first: string[] = []
    const second: string[] = []
    const firstGate = deferred()
    const secondGate = deferred()

    const a = withRedirectedConsole((line) => first.push(line), async () => {
      console.log('first before')
      await firstGate.promise
      console.warn('first after')
    })
    const b = withRedirectedConsole((line) => second.push(line), async () => {
      console.log('second before')
      await secondGate.promise
      console.error('second after', { n: 1 })
    })

    // The capture that started first ends first: a save/restore pair per capture would now put
    // the first capture's writer back when the second one ends.
    firstGate.release()
    await a
    expect(console.log).not.toBe(original.log)
    secondGate.release()
    await b

    expectConsoleRestored()
    expect(first).toEqual(['first before', 'first after'])
    expect(second).toEqual(['second before', 'second after {"n":1}'])
  })

  it('restores the console when nested captures unwind and when an operation throws', async () => {
    const outer: string[] = []
    const inner: string[] = []
    await withRedirectedConsole((line) => outer.push(line), async () => {
      console.log('outer 1')
      await expect(withRedirectedConsole((line) => inner.push(line), async () => {
        console.log('inner')
        throw new Error('failed')
      })).rejects.toThrow('failed')
      expect(console.log).not.toBe(original.log)
      console.log('outer 2')
    })
    expectConsoleRestored()
    expect(outer).toEqual(['outer 1', 'outer 2'])
    expect(inner).toEqual(['inner'])
  })

  it('bounds each captured line', async () => {
    const lines: string[] = []
    await withRedirectedConsole((line) => lines.push(line), () => { console.log('x'.repeat(5_000)) })
    expect(lines[0]).toHaveLength(2_000)
    expectConsoleRestored()
  })
})
