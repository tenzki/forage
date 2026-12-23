import { describe, expect, it } from 'vitest'
import { redactSecrets, redactStrings, redactValue } from './redaction'
import { redactedModels } from './redacted-models'
import { scriptedModel, fauxAssistantMessage } from './scripted-model.test-support'

it('redacts known secrets, credential patterns and incomplete credential suffixes before checkpointing', () => {
  const secret = 'opaque-provider-credential'
  expect(redactValue({ content: ['key ' + secret, 'Bearer opaque-token', 'api_key=opaque-token'] }, [secret]))
    .toEqual({ content: ['key [redacted]', '[redacted]', 'api_key=[redacted]'] })
  expect(redactValue('text opaque-provider-creden', [secret], true)).toBe('text [redacted]')
  expect(redactValue('ordinary text', [secret], true)).toBe('ordinary text')
})

describe('fenced model streams', () => {
  it('never calls a provider after execution ownership is lost', async () => {
    const model = await scriptedModel([fauxAssistantMessage('Must not execute.')])
    const models = redactedModels(model.modelRuntime, () => [], async () => { throw new Error('lease_lost') })
    const result = await models.streamSimple(model.model, { messages: [{ role: 'user', content: 'Hello', timestamp: 1 }] }).result()
    expect(result.stopReason).toBe('error')
    expect(model.faux.state.callCount).toBe(0)
  })
})

it('removes the longest secret first and applies one walker to keys and values', () => {
  expect(redactSecrets('token abcdef', ['abc', 'abcdef'])).toBe('token [redacted]')
  expect(redactSecrets('ab abcdefgh', ['ab', 'abcdefgh'], { minimumLength: 8, marker: '[X]' })).toBe('ab [X]')
  expect(redactSecrets('kept', [undefined, ''])).toBe('kept')
  const upper = (text: string) => text.toUpperCase()
  expect(redactStrings({ a: ['b', { c: 1 }] }, upper)).toEqual({ a: ['B', { c: 1 }] })
  expect(redactStrings({ a: 'b' }, upper, { keys: true })).toEqual({ A: 'B' })
})
