const MODEL_CREDENTIAL_ENVIRONMENT = [
  'AI_CHAT_PROVIDER', 'AI_CHAT_API_KEY', 'AI_CHAT_ACCOUNT_ID', 'AI_CHAT_MODEL_ID', 'AI_CHAT_OAUTH_EXPIRES',
  'OPENAI_API_KEY', 'OPENAI_ACCESS_TOKEN', 'ANTHROPIC_API_KEY',
]

export function scrubModelCredentialEnvironment(environment: NodeJS.ProcessEnv = process.env): void {
  for (const name of MODEL_CREDENTIAL_ENVIRONMENT) delete environment[name]
}

/**
 * Variables an extension worker keeps in addition to the host's allowlist: where to reach the
 * network (proxies, certificate bundles) and where a local Codex login lives. They are locations,
 * not model credentials; everything else, including every provider key, is dropped.
 */
const EXTENSION_WORKER_ENVIRONMENT = [
  'USER', 'LOGNAME', 'SHELL',
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS', 'CODEX_CA_CERTIFICATE', 'CODEX_HOME',
]

export function extensionWorkerEnvironment(base: NodeJS.ProcessEnv, source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const environment = { ...base }
  for (const name of EXTENSION_WORKER_ENVIRONMENT) if (source[name] !== undefined) environment[name] = source[name]
  scrubModelCredentialEnvironment(environment)
  return environment
}
