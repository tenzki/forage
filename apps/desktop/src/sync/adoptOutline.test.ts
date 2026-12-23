import { describe, expect, it, vi } from 'vitest'
import { adoptLocalOutline, type AdoptionRepository } from './adoptOutline'
import type { StoredCheckpoint } from '../persistence/eventStore'
import { NativeCommandError } from '../native/invoke'

import { sha256Hex, type OutlineState } from '@forage/domain'

function emptyState(): OutlineState {
  return { doc: { type: 'doc', content: [] }, trash: [], shortcuts: [], schemaEpoch: 1 }
}

function repositoryFixture(state: OutlineState = emptyState()): AdoptionRepository & {
  seedOutline: ReturnType<typeof vi.fn>
  markSeeded: ReturnType<typeof vi.fn>
} {
  let attempt: StoredCheckpoint | null = null
  return {
    loadReplayInput: vi.fn(async () => ({
      checkpoint: {
        id: 'c1', outlineId: 'outline_1', documentVersion: 1, schemaEpoch: 1,
        localSequence: 4, serverRevision: 0, stateJson: '{}', integrityHash: '', createdAt: '',
      },
      state,
      events: [],
    })),
    seedOutline: vi.fn(async () => ({ outlineId: 'outline_1', revision: 0, integrityHash: 'b'.repeat(64) })),
    markSeeded: vi.fn(async () => { attempt = null }),
    seedAttempt: vi.fn(async () => attempt),
    setSeedAttempt: vi.fn(async (value: StoredCheckpoint | null) => { attempt = value }),
  } as never
}

describe('adoptLocalOutline', () => {
  it('seeds the replayed state and then settles the outbox', async () => {
    const repository = repositoryFixture()
    const result = await adoptLocalOutline(repository, 'outline_1')

    expect(result.integrityHash).toBe('b'.repeat(64))
    expect(repository.seedOutline).toHaveBeenCalledBefore(repository.markSeeded)
    expect(repository.markSeeded.mock.calls[0][1]).toMatchObject({ serverRevision: 0 })
  })

  it('stores a checkpoint that the native store can verify', async () => {
    const repository = repositoryFixture()
    await adoptLocalOutline(repository, 'outline_1')

    const checkpoint = repository.markSeeded.mock.calls[0][1]
    expect(checkpoint.integrityHash).toBe(await sha256Hex(checkpoint.stateJson))
  })

  it('settles only the events that the copied state contains', async () => {
    const repository = repositoryFixture()
    const replay = await repository.loadReplayInput('outline_1')
    repository.loadReplayInput = vi.fn(async () => ({ ...replay!, latestLocalSequence: 9 }))
    await adoptLocalOutline(repository, 'outline_1')

    expect(repository.markSeeded.mock.calls[0][1].localSequence).toBe(9)
  })

  it('does not settle the outbox when seeding fails', async () => {
    const repository = repositoryFixture()
    repository.seedOutline = vi.fn(async () => { throw new Error('conflict') })

    await expect(adoptLocalOutline(repository, 'outline_1')).rejects.toThrow('conflict')
    expect(repository.markSeeded).not.toHaveBeenCalled()
  })

  it('counts the assets the seed references', async () => {
    const withImage: OutlineState = {
      ...emptyState(),
      doc: {
        type: 'doc',
        content: [{ type: 'generatedImageItem', attrs: { assetId: 'a'.repeat(64), alt: 'x' } }],
      },
    }
    const repository = repositoryFixture(withImage)
    const progress: string[] = []

    const result = await adoptLocalOutline(repository, 'outline_1', (entry) => {
      progress.push(`${entry.phase}:${entry.assetCount}`)
    })

    expect(result.assetCount).toBe(1)
    expect(progress).toEqual(['replaying:0', 'seeding:1', 'settling:1'])
  })

  it('refuses to adopt when the device has no local outline', async () => {
    const repository = repositoryFixture()
    repository.loadReplayInput = vi.fn(async () => null)

    await expect(adoptLocalOutline(repository, 'outline_1')).rejects.toThrow(/no local outline/i)
  })

  describe('after a copy without an answer', () => {
    const edited = { ...emptyState(), shortcuts: [{ id: 'later' }] }
    async function unanswered() {
      const repository = repositoryFixture()
      repository.seedOutline.mockRejectedValueOnce(new NativeCommandError('server_unavailable', 'offline'))
      await expect(adoptLocalOutline(repository, 'outline_1')).rejects.toThrow('offline')
      const replay = (await repository.loadReplayInput('outline_1'))!
      repository.loadReplayInput = vi.fn(async () => ({ ...replay, state: edited, latestLocalSequence: 9 }))
      return repository
    }

    it('sends the same content again and settles only what it contains', async () => {
      const repository = await unanswered()
      await adoptLocalOutline(repository, 'outline_1')
      expect(repository.seedOutline.mock.calls[1]).toEqual(repository.seedOutline.mock.calls[0])
      expect(repository.markSeeded.mock.calls[0][1].localSequence).toBe(4)
    })

    it('keeps the copy while the server stays unreachable', async () => {
      const repository = await unanswered()
      repository.seedOutline.mockRejectedValueOnce(new NativeCommandError('server_unavailable', 'offline'))
      await expect(adoptLocalOutline(repository, 'outline_1')).rejects.toThrow('offline')
      expect(await repository.seedAttempt('outline_1')).not.toBeNull()
    })

    it('sends the current content when the server refuses the old copy', async () => {
      const repository = await unanswered()
      repository.seedOutline.mockRejectedValueOnce(new NativeCommandError('server_rejected', 'no Inbox', 'conflict'))
      await adoptLocalOutline(repository, 'outline_1')
      expect(repository.seedOutline.mock.calls[2][0]).toEqual(edited)
      expect(repository.markSeeded.mock.calls[0][1].localSequence).toBe(9)
    })

    it('stops when the server holds other content', async () => {
      const repository = await unanswered()
      repository.seedOutline.mockRejectedValueOnce(new NativeCommandError('server_rejected', 'seeded', 'outline_already_seeded'))
      await expect(adoptLocalOutline(repository, 'outline_1')).rejects.toThrow('seeded')
      expect(repository.seedOutline).toHaveBeenCalledTimes(2)
      expect(repository.markSeeded).not.toHaveBeenCalled()
      expect(await repository.seedAttempt('outline_1')).toBeNull()
    })
  })
})
