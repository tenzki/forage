import type { CodexAuthMode } from '../store/settingsStore'
import {
  validCodexCredential,
  type CodexOAuthCredential,
} from './codexAuth'
import type { AgentDefinition } from './definitions'
import type { LegacySkillDefinition, LlmSkillDefinition } from '@forage/agent-contracts'
import { apiKeyProviderSchema, type ApiKeyProvider } from '@forage/agent-contracts'
import type { CustomHttpToolConfig } from './tools'

export interface GenerateOptions {
  onDelta: (textSoFar: string) => void
  onToolActivity?: (notes: string[]) => void
  signal?: AbortSignal
}

export interface GenerateInput {
  skill: LegacySkillDefinition | LlmSkillDefinition
  agent?: AgentDefinition
  prompt: string
  context: string[]
  siblings?: string[]
  enabledToolIds?: string[]
  customTools?: CustomHttpToolConfig[]
}

export interface CodexAuthConfig {
  provider?: ApiKeyProvider | 'openai-codex'
  mode: CodexAuthMode
  apiKey: string
  oauthCredential: CodexOAuthCredential | null
  modelId: string
  onCredentialRefresh?: (credential: CodexOAuthCredential) => Promise<void>
}

export type ResolvedCodexAuth =
  | { mode: 'api_key'; accessToken: string }
  | { mode: 'subscription'; accessToken: string; accountId: string; expires: number }

export async function resolveCodexAuth(
  auth: CodexAuthConfig,
  signal?: AbortSignal,
): Promise<ResolvedCodexAuth> {
  if (auth.mode === 'api_key') {
    if (auth.provider) apiKeyProviderSchema.parse(auth.provider)
    if (!auth.apiKey.trim()) {
      throw new Error('No OpenAI API key set. Open Settings and add your API key.')
    }
    return { mode: 'api_key', accessToken: auth.apiKey.trim() }
  }
  if (!auth.oauthCredential) {
    throw new Error('Not signed in to ChatGPT. Open Settings and connect your subscription.')
  }
  if (auth.provider && auth.provider !== 'openai-codex') throw new Error('Provider does not support subscription authentication.')
  const credential = await validCodexCredential(auth.oauthCredential, signal)
  if (credential !== auth.oauthCredential) await auth.onCredentialRefresh?.(credential)
  return {
    mode: 'subscription',
    accessToken: credential.access,
    accountId: credential.accountId,
    expires: credential.expires,
  }
}
