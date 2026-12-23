import { afterEach, describe, expect, it, vi } from 'vitest'
import { clearBackgroundErrors, recentBackgroundErrors } from './errors'
import { createTypedBus } from './typedBus'

interface Events {
  opened: { id: string }
  closed: number
}

describe('typed bus', () => {
  afterEach(() => {
    clearBackgroundErrors()
    vi.restoreAllMocks()
  })

  it('delivers a payload synchronously to the listeners of that event only', () => {
    const bus = createTypedBus<Events>('test')
    const opened = vi.fn()
    const closed = vi.fn()
    bus.on('opened', opened)
    bus.on('closed', closed)

    bus.emit('opened', { id: 'a' })

    expect(opened).toHaveBeenCalledWith({ id: 'a' })
    expect(closed).not.toHaveBeenCalled()
  })

  it('stops delivering after the listener is removed', () => {
    const bus = createTypedBus<Events>('test')
    const listener = vi.fn()
    const off = bus.on('closed', listener)
    off()
    bus.emit('closed', 1)
    expect(listener).not.toHaveBeenCalled()
  })

  it('reports a throwing listener and still reaches the others', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const bus = createTypedBus<Events>('test')
    const later = vi.fn()
    bus.on('closed', () => { throw new Error('listener failed') })
    bus.on('closed', later)

    expect(() => bus.emit('closed', 2)).not.toThrow()

    expect(later).toHaveBeenCalledWith(2)
    expect(recentBackgroundErrors()).toContainEqual(
      expect.objectContaining({ source: 'test:closed', message: 'listener failed' }),
    )
  })
})
