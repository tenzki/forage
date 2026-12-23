// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { InMemoryProviderCredentialStore, ServerCredentialService } from './credentialService'

const encryptionKeys = [{ version: 1, keyBase64: Buffer.alloc(32, 4).toString('base64') }]

const oauth = {
  deviceUrl: 'https://auth.example/api/accounts/deviceauth/usercode',
  deviceTokenUrl: 'https://auth.example/api/accounts/deviceauth/token',
  tokenUrl: 'https://auth.example/oauth/token',
  verificationUri: 'https://auth.example/codex/device',
  redirectUri: 'https://auth.example/deviceauth/callback',
  clientId: 'client',
  timeoutSeconds: 600,
}

function response(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

describe('server credential service', () => {
  it.each(['anthropic', 'openrouter', 'opencode-go', 'openai'] as const)('validates and reconnects one scoped %s account without leaking secrets', async (provider) => {
    const store = new InMemoryProviderCredentialStore()
    const validateApiKey = vi.fn(async () => undefined)
    const service = new ServerCredentialService(store, { encryptionKeys, validateApiKey })
    const original = await service.enrollApiKey('owner', 'outline', 'private-provider-key-one', provider)
    await service.disconnect(original.id, 'owner', 'outline')
    const reconnected = await service.enrollApiKey('owner', 'outline', 'private-provider-key-two', provider)
    expect(reconnected.id).toBe(original.id)
    expect(validateApiKey).toHaveBeenCalledTimes(2)
    expect(await service.accounts('owner', 'outline')).toHaveLength(1)
    expect(await service.accounts('other-owner', 'outline')).toEqual([])
    expect(JSON.stringify(await store.get(original.id))).not.toContain('private-provider-key')
    expect(JSON.stringify(await service.accounts('owner', 'outline'))).not.toContain('private-provider-key')
    await expect(service.resolve(original.id, 'owner', 'outline')).resolves.toEqual({ provider, apiKey: 'private-provider-key-two' })
    await expect(service.resolve(original.id, 'other-owner', 'outline')).rejects.toThrow()
  })

  it('does not enroll a rejected or cancelled key', async () => {
    const store = new InMemoryProviderCredentialStore()
    const service = new ServerCredentialService(store, { encryptionKeys, validateApiKey: async () => { throw new Error('Rejected') } })
    await expect(service.enrollApiKey('owner', 'outline', 'private-provider-key-one', 'anthropic')).rejects.toThrow()
    expect(await service.accounts('owner', 'outline')).toEqual([])
    const controller = new AbortController()
    controller.abort()
    const cancelled = new ServerCredentialService(store, { encryptionKeys, validateApiKey: async () => undefined })
    await expect(cancelled.enrollApiKey('owner', 'outline', 'private-provider-key-one', 'anthropic', controller.signal)).rejects.toThrow()
    expect(await service.accounts('owner', 'outline')).toEqual([])
  })

  it('retains the ChatGPT account reference when reauthorizing an existing identity', async () => {
    const service = new ServerCredentialService(new InMemoryProviderCredentialStore(), { encryptionKeys })
    const original = await service.importCodexCredential('owner', 'outline', { accessToken: 'old', refreshToken: 'old-refresh', accountId: 'account', expiresAt: '2030-01-01T00:00:00.000Z' })
    await service.disconnect(original.id, 'owner', 'outline')
    const reconnected = await service.importCodexCredential('owner', 'outline', { accessToken: 'new', refreshToken: 'new-refresh', accountId: 'account', expiresAt: '2030-01-01T00:00:00.000Z' })
    expect(reconnected.id).toBe(original.id)
    expect(await service.accounts('owner', 'outline')).toHaveLength(1)
    await expect(service.resolve(original.id, 'owner', 'outline')).resolves.toMatchObject({ provider: 'openai-codex', accessToken: 'new' })
  })
  it('enrolls API keys and exposes only sanitized metadata', async () => {
    const service = new ServerCredentialService(new InMemoryProviderCredentialStore(), { encryptionKeys, validateApiKey: async () => undefined })
    const metadata = await service.enrollApiKey('owner', 'outline', 'sk-a-very-long-secret-api-key')
    expect(metadata.provider).toBe('openai')
    expect(JSON.stringify(metadata)).not.toContain('sk-a-very')
    await expect(service.resolve(metadata.id, 'owner', 'outline')).resolves.toEqual({ provider: 'openai', apiKey: 'sk-a-very-long-secret-api-key' })
    await service.disconnect(metadata.id, 'owner', 'outline')
    await expect(service.resolve(metadata.id, 'owner', 'outline')).rejects.toThrow(/authentication/i)
  })

  it('completes device authorization and extracts account identity', async () => {
    const jwtPayload = Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'account-1' } })).toString('base64url')
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(response(200, { device_auth_id: 'auth-1', user_code: 'ABCD-EFGH', interval: 1 }))
      .mockResolvedValueOnce(response(403, { error: 'deviceauth_authorization_pending' }))
      .mockResolvedValueOnce(response(200, { authorization_code: 'code-1', code_verifier: 'verifier-1' }))
      .mockResolvedValueOnce(response(200, { access_token: `x.${jwtPayload}.y`, refresh_token: 'refresh-secret', expires_in: 3600 }))
    const service = new ServerCredentialService(new InMemoryProviderCredentialStore(), { encryptionKeys, fetch, oauth })

    const started = await service.startDeviceAuthorization('owner', 'outline')
    expect(started.userCode).toBe('ABCD-EFGH')
    expect(started.verificationUri).toBe(oauth.verificationUri)
    expect(fetch.mock.calls[0]?.[0]).toBe(oauth.deviceUrl)

    await expect(service.pollDeviceAuthorization(started.authorizationId, 'owner', 'outline')).resolves.toMatchObject({ state: 'pending' })
    await expect(service.pollDeviceAuthorization(started.authorizationId, 'owner', 'outline')).resolves.toMatchObject({
      state: 'connected', credential: { provider: 'openai-codex', accountLabel: 'account-1' },
    })

    expect(fetch.mock.calls[1]?.[0]).toBe(oauth.deviceTokenUrl)
    expect(JSON.parse(String(fetch.mock.calls[1]?.[1]?.body))).toEqual({ device_auth_id: 'auth-1', user_code: 'ABCD-EFGH' })

    const exchange = fetch.mock.calls[3]
    expect(exchange?.[0]).toBe(oauth.tokenUrl)
    expect(String(exchange?.[1]?.headers?.['content-type' as never])).toBe('application/x-www-form-urlencoded')
    expect(Object.fromEntries(new URLSearchParams(String(exchange?.[1]?.body)))).toEqual({
      grant_type: 'authorization_code', client_id: 'client', code: 'code-1',
      code_verifier: 'verifier-1', redirect_uri: oauth.redirectUri,
    })

    await expect(service.resolve(started.authorizationId, 'owner', 'outline')).resolves.toMatchObject({ provider: 'openai-codex', accountId: 'account-1' })
  })

  it('reports a denied authorization without retrying it', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(response(200, { device_auth_id: 'auth-1', user_code: 'ABCD-EFGH', interval: 1 }))
      .mockResolvedValueOnce(response(400, { error: 'access_denied' }))
    const service = new ServerCredentialService(new InMemoryProviderCredentialStore(), { encryptionKeys, fetch, oauth })
    const started = await service.startDeviceAuthorization('owner', 'outline')
    await expect(service.pollDeviceAuthorization(started.authorizationId, 'owner', 'outline')).resolves.toMatchObject({ state: 'denied' })
    expect((await service.metadata(started.authorizationId, 'owner', 'outline')).status).toBe('authentication_required')
  })

  it('serializes refresh rotation and marks invalid_grant authentication-required', async () => {
    const store = new InMemoryProviderCredentialStore()
    const refresh = vi.fn<typeof globalThis.fetch>(async () => response(400, { error: 'invalid_grant' }))
    const service = new ServerCredentialService(store, {
      encryptionKeys, fetch: refresh, oauth,
    })
    const id = await service.importCodexCredentialForTest('owner', 'outline', {
      accessToken: 'expired', refreshToken: 'revoked', accountId: 'account', expiresAt: '2020-01-01T00:00:00.000Z',
    })
    const results = await Promise.allSettled([service.resolve(id, 'owner', 'outline'), service.resolve(id, 'owner', 'outline')])
    expect(results.every((result) => result.status === 'rejected')).toBe(true)
    expect(refresh).toHaveBeenCalledTimes(1)
    expect((await service.metadata(id, 'owner', 'outline')).status).toBe('authentication_required')
  })
  it('fails a hanging token endpoint at its deadline and releases the credential lock', async () => {
    const store = new InMemoryProviderCredentialStore()
    const signals: AbortSignal[] = []
    // An endpoint that accepts the connection and never answers.
    const hangingFetch = vi.fn((_url: unknown, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal
      if (!signal) return
      signals.push(signal)
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    })) as unknown as typeof fetch
    const service = new ServerCredentialService(store, { encryptionKeys, oauth, fetch: hangingFetch, requestTimeoutMs: 40 })
    const credential = await service.importCodexCredential('owner', 'outline', {
      accessToken: 'expired-access', refreshToken: 'refresh', accountId: 'account', expiresAt: new Date(Date.now() - 1_000).toISOString(),
    })

    const started = Date.now()
    await expect(service.resolve(credential.id, 'owner', 'outline')).rejects.toMatchObject({ name: 'TimeoutError' })
    expect(Date.now() - started).toBeLessThan(2_000)
    expect(signals).toHaveLength(1)
    expect(signals[0]!.aborted).toBe(true)

    // The lock is free again: the next caller reaches the endpoint instead of queueing behind a dead request,
    // and the stored credential was not downgraded by a failure that proves nothing about it.
    await expect(service.resolve(credential.id, 'owner', 'outline')).rejects.toMatchObject({ name: 'TimeoutError' })
    expect(signals).toHaveLength(2)
    expect((await service.metadata(credential.id, 'owner', 'outline')).status).toBe('connected')

    // Starting and polling device authorization carry the same deadline.
    await expect(service.startDeviceAuthorization('owner', 'outline')).rejects.toMatchObject({ name: 'TimeoutError' })
    expect(signals).toHaveLength(3)
  })

  it('reports a provider credential that does not exist as unavailable, not as a failed login', async () => {
    const service = new ServerCredentialService(new InMemoryProviderCredentialStore(), { encryptionKeys })
    await expect(service.metadata('credential_missing', 'owner', 'outline')).rejects.toMatchObject({ code: 'credential_unavailable' })
  })
})
