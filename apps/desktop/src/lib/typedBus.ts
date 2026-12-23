import { reportBackgroundError } from './errors'

/**
 * A synchronous publish/subscribe channel whose event names and payloads are
 * checked by the compiler. A listener that throws is reported and does not stop
 * the other listeners or the emitter.
 */
export interface TypedBus<Events> {
  emit<Name extends keyof Events>(name: Name, payload: Events[Name]): void
  /** Returns the function that removes the listener. */
  on<Name extends keyof Events>(name: Name, listener: (payload: Events[Name]) => void): () => void
}

export function createTypedBus<Events>(source: string): TypedBus<Events> {
  const listeners = new Map<keyof Events, Set<(payload: never) => void>>()
  return {
    emit(name, payload) {
      for (const listener of [...(listeners.get(name) ?? [])]) {
        try {
          (listener as (value: typeof payload) => void)(payload)
        } catch (error) {
          reportBackgroundError(`${source}:${String(name)}`, error)
        }
      }
    },
    on(name, listener) {
      const registered = listeners.get(name) ?? new Set()
      listeners.set(name, registered)
      registered.add(listener as (payload: never) => void)
      return () => { registered.delete(listener as (payload: never) => void) }
    },
  }
}
