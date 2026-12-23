import { z } from 'zod'

const environmentSchema = z.object({
  DATABASE_URL: z.string().url().startsWith('postgres'),
  FORAGE_INSTANCE_ID: z.string().trim().min(1).max(128),
  FORAGE_ASSET_DIR: z.string().trim().min(1),
  FORAGE_HOST: z.string().trim().min(1).default('127.0.0.1'),
  FORAGE_PORT: z.coerce.number().int().min(1).max(65_535).default(3210),
  FORAGE_AGENT_ENCRYPTION_KEY: z.string({ error: 'Agent credential encryption key is required; every server process executes agent runs.' }).trim().min(1),
  FORAGE_AGENT_PREVIOUS_ENCRYPTION_KEYS: z.string().trim().optional(),
  FORAGE_AGENT_WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(32).default(2),
  FORAGE_AGENT_POLL_MS: z.coerce.number().int().min(100).max(60_000).default(1_000),
  FORAGE_AGENT_LEASE_SECONDS: z.coerce.number().int().min(15).max(900).default(60),
  FORAGE_AGENT_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(20).default(3),
  FORAGE_AGENT_MAX_BACKOFF_SECONDS: z.coerce.number().int().min(1).max(86_400).default(300),
  FORAGE_AGENT_CONVERSATION_MAX_BYTES: z.coerce.number().int().min(64 * 1024).max(64 * 1024 * 1024).default(2 * 1024 * 1024),
  FORAGE_AGENT_CONVERSATION_MAX_AGE_DAYS: z.coerce.number().int().min(1).max(3_650).default(90),
  FORAGE_OAUTH_DEVICE_URL: z.string().url().default('https://auth.openai.com/api/accounts/deviceauth/usercode'),
  FORAGE_OAUTH_DEVICE_TOKEN_URL: z.string().url().default('https://auth.openai.com/api/accounts/deviceauth/token'),
  FORAGE_OAUTH_TOKEN_URL: z.string().url().default('https://auth.openai.com/oauth/token'),
  FORAGE_OAUTH_VERIFICATION_URL: z.string().url().default('https://auth.openai.com/codex/device'),
  FORAGE_OAUTH_REDIRECT_URI: z.string().url().default('https://auth.openai.com/deviceauth/callback'),
  FORAGE_OAUTH_CLIENT_ID: z.string().trim().min(1).max(500).default('app_EMoamEEZ73f0CkXaXp7hrann'),
  FORAGE_OAUTH_TIMEOUT_SECONDS: z.coerce.number().int().min(30).max(1_800).default(600),
  FORAGE_SUPADATA_API_URL: z.string().url().optional(),
  FORAGE_SUPADATA_API_KEY: z.string().trim().min(1).max(2_000).optional(),
}).passthrough()

export interface AgentEncryptionKey { version: number; keyBase64: string }

/** The Pi Durable the server runs agents on requires this Node.js version. */
export const MINIMUM_NODE_VERSION = '22.19.0'

/** Fail fast when the running Node.js is older than the Pi Durable supports. */
export function assertSupportedNodeVersion(version: string = process.versions.node): void {
  const [major = 0, minor = 0, patch = 0] = version.replace(/^v/, '').split('.').map((part) => Number.parseInt(part, 10) || 0)
  const [minimumMajor, minimumMinor, minimumPatch] = MINIMUM_NODE_VERSION.split('.').map(Number) as [number, number, number]
  const supported = major !== minimumMajor ? major > minimumMajor
    : minor !== minimumMinor ? minor > minimumMinor
      : patch >= minimumPatch
  if (!supported) {
    throw new Error(`Forage server requires Node.js ${MINIMUM_NODE_VERSION} or newer to run agents; this is Node.js ${version}.`)
  }
}

export interface ServerConfig {
  databaseUrl: string
  instanceId: string
  assetDir: string
  host: string
  port: number
  agent: {
    /** Call transcripts: a reply to a call over `maxBytes` is refused; finished calls older than `maxAgeDays` are deleted. */
    conversations: { maxBytes: number; maxAgeDays: number }
    worker: { concurrency: number; pollMs: number; leaseSeconds: number; maxAttempts: number; maxBackoffSeconds: number }
    encryptionKeys: AgentEncryptionKey[]
    oauth: {
      deviceUrl: string; deviceTokenUrl: string; tokenUrl: string
      verificationUri: string; redirectUri: string; timeoutSeconds: number; clientId: string
    }
    supadata: { apiUrl: string; apiKey: string } | null
  }
}

function encryptionKey(value: string): AgentEncryptionKey {
  const match = /^(\d+):([A-Za-z0-9+/]+={0,2})$/.exec(value)
  const version = Number(match?.[1])
  const keyBase64 = match?.[2] ?? ''
  if (!Number.isInteger(version) || version < 1 || Buffer.from(keyBase64, 'base64').length !== 32
    || Buffer.from(keyBase64, 'base64').toString('base64') !== keyBase64) {
    throw new Error('Agent credential encryption key must be VERSION:BASE64 with a 32-byte key.')
  }
  return { version, keyBase64 }
}

/**
 * `FORAGE_AGENT_ENGINE` used to select between the shared Pi turn and a `legacy` loop. Only the Pi
 * turn remains, so the variable is no longer a choice: `pi` is tolerated, anything else stops startup.
 */
function assertNoRemovedAgentEngine(value: string | undefined): void {
  if (value === undefined || value === 'pi') return
  if (value === 'legacy') {
    throw new Error('FORAGE_AGENT_ENGINE=legacy is no longer supported: the legacy agent engine was removed and every run uses the Pi engine. Unset FORAGE_AGENT_ENGINE.')
  }
  throw new Error('FORAGE_AGENT_ENGINE is no longer a setting: every run uses the Pi engine. Unset FORAGE_AGENT_ENGINE.')
}

export function loadServerConfig(environment: Record<string, string | undefined>): ServerConfig {
  assertNoRemovedAgentEngine(environment.FORAGE_AGENT_ENGINE)
  const value = environmentSchema.parse(environment)
  const encryptionKeys = [value.FORAGE_AGENT_ENCRYPTION_KEY, ...(value.FORAGE_AGENT_PREVIOUS_ENCRYPTION_KEYS?.split(',') ?? [])]
    .filter((candidate): candidate is string => Boolean(candidate))
    .map(encryptionKey)
  if (new Set(encryptionKeys.map((key) => key.version)).size !== encryptionKeys.length) {
    throw new Error('Agent credential encryption key versions must be unique.')
  }
  if (Boolean(value.FORAGE_SUPADATA_API_URL) !== Boolean(value.FORAGE_SUPADATA_API_KEY)) {
    throw new Error('Supadata API URL and API key must be configured together.')
  }
  return {
    databaseUrl: value.DATABASE_URL,
    instanceId: value.FORAGE_INSTANCE_ID,
    assetDir: value.FORAGE_ASSET_DIR,
    host: value.FORAGE_HOST,
    port: value.FORAGE_PORT,
    agent: {
      conversations: {
        maxBytes: value.FORAGE_AGENT_CONVERSATION_MAX_BYTES,
        maxAgeDays: value.FORAGE_AGENT_CONVERSATION_MAX_AGE_DAYS,
      },
      worker: {
        concurrency: value.FORAGE_AGENT_WORKER_CONCURRENCY,
        pollMs: value.FORAGE_AGENT_POLL_MS,
        leaseSeconds: value.FORAGE_AGENT_LEASE_SECONDS,
        maxAttempts: value.FORAGE_AGENT_MAX_ATTEMPTS,
        maxBackoffSeconds: value.FORAGE_AGENT_MAX_BACKOFF_SECONDS,
      },
      encryptionKeys,
      oauth: {
        deviceUrl: value.FORAGE_OAUTH_DEVICE_URL,
        deviceTokenUrl: value.FORAGE_OAUTH_DEVICE_TOKEN_URL,
        tokenUrl: value.FORAGE_OAUTH_TOKEN_URL,
        verificationUri: value.FORAGE_OAUTH_VERIFICATION_URL,
        redirectUri: value.FORAGE_OAUTH_REDIRECT_URI,
        timeoutSeconds: value.FORAGE_OAUTH_TIMEOUT_SECONDS,
        clientId: value.FORAGE_OAUTH_CLIENT_ID,
      },
      supadata: value.FORAGE_SUPADATA_API_URL && value.FORAGE_SUPADATA_API_KEY
        ? { apiUrl: value.FORAGE_SUPADATA_API_URL, apiKey: value.FORAGE_SUPADATA_API_KEY }
        : null,
    },
  }
}

export function publicConfigForLogging(config: ServerConfig): string {
  const database = new URL(config.databaseUrl)
  return JSON.stringify({
    instanceId: config.instanceId,
    assetDir: config.assetDir,
    host: config.host,
    port: config.port,
    database: `${database.protocol}//${database.hostname}:${database.port || '5432'}${database.pathname}`,
    conversationMaxBytes: config.agent.conversations.maxBytes,
    conversationMaxAgeDays: config.agent.conversations.maxAgeDays,
    workerConcurrency: config.agent.worker.concurrency,
    transcriptProviderConfigured: config.agent.supadata !== null,
    credentialKeyVersions: config.agent.encryptionKeys.map((key) => key.version),
  })
}
