import { createAssistantMessageEventStream, type Models } from '@earendil-works/pi-ai'
import { redactCredentialText, redactValue } from './redaction'

/** Model access whose streamed events, results and errors never carry a known secret. */
export function redactedModels(models: Models, secrets: () => readonly string[], assertOwnership?: () => Promise<void>): Models {
  return new Proxy(models, {
    get(target, key) {
      if (key === 'streamSimple' || key === 'streamDeferred') {
        return (...args: Parameters<Models['streamSimple']>) => {
          const stream = createAssistantMessageEventStream()
          const signal = args[2]?.signal
          const fail = (error: unknown, aborted = false) => {
            const message = {
              role: 'assistant' as const, content: [], api: args[0].api, provider: args[0].provider, model: args[0].id,
              usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
              stopReason: aborted ? 'aborted' as const : 'error' as const, timestamp: Date.now(),
              errorMessage: redactCredentialText(error instanceof Error ? error.message : 'Model request failed.', secrets()),
            }
            stream.push({ type: 'error', reason: aborted ? 'aborted' : 'error', error: message })
          }
          // A provider that ignores cancellation must not hold shutdown open.
          const abort = () => fail(new Error('Model request aborted.'), true)
          signal?.addEventListener('abort', abort, { once: true })
          void (async () => {
            try {
              if (signal?.aborted) { abort(); return }
              await assertOwnership?.()
              if (signal?.aborted) return
              const source = Reflect.apply(target[key], target, args) as ReturnType<Models['streamSimple']>
              for await (const event of source) {
                if (signal?.aborted) break
                stream.push(redactValue(event, secrets(), event.type !== 'done' && event.type !== 'error'))
              }
              if (!signal?.aborted) stream.end(redactValue(await source.result(), secrets()))
            } catch (error) { fail(error, signal?.aborted) }
            finally { signal?.removeEventListener('abort', abort) }
          })()
          return stream
        }
      }
      const value = Reflect.get(target, key)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}
