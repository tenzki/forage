import { SidecarProcess, SidecarProcessError } from '../native/sidecarProcess'
import { mcpCandidateConfigurationSchema, mcpConnectionSchema, mcpDiscoverySchema, type McpConnection, type McpServerConfig } from '@forage/agent-contracts'

export function discoverLocalMcp(id: string, name: string, config: McpServerConfig, accessToken?: string): Promise<McpConnection> {
  return request({ id, name, config, ...(accessToken ? { accessToken } : {}) }, (response) => {
    const connection = mcpConnectionSchema.parse(response.connection)
    if (connection.id !== id || connection.environment !== 'local') throw new Error('Unexpected connection')
    return connection
  })
}

export const scanLocalMcp = () => request({ action: 'scan' }, (response) => mcpDiscoverySchema.parse(response.discovery))
export const resolveLocalMcpCandidate = (id: string, values: Record<string, string>) => request({ action: 'resolve', id, values }, (response) => mcpCandidateConfigurationSchema.parse(response.configuration))

async function request<T>(payload: unknown, parse: (response: Record<string, unknown>) => T): Promise<T> {
  let settled = false
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const result = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  // A spawn failure may happen before we start awaiting the result.
  void result.catch(() => undefined)
  const fail = (message: string) => {
    if (settled) return
    settled = true
    reject(new Error(message))
  }
  const timer = setTimeout(() => fail('MCP connection timed out. Check the server configuration.'), 30_000)
  let process: SidecarProcess | undefined
  try {
    process = await SidecarProcess.spawn({
      entry: 'mcp-management',
      label: 'MCP discovery',
      maxLineCharacters: 1_000_000,
      onMessage: (message) => {
        if (settled) return
        try {
          const response = message as Record<string, unknown>
          if (!response.ok) { fail(typeof response.error === 'string' ? response.error.slice(0, 500) : 'MCP discovery failed.'); return }
          const value = parse(response)
          settled = true
          resolve(value)
        } catch { fail('MCP discovery returned an invalid response.') }
      },
      onFailure: (error) => fail(failureMessage(error)),
    }).catch((error: unknown) => {
      fail(error instanceof SidecarProcessError ? failureMessage(error) : 'Could not start MCP discovery. Check that Node.js is installed.')
      return undefined
    })
    if (!process || settled) return await result
    await process.write(payload)
    return await result
  } finally {
    clearTimeout(timer)
    await process?.kill()
  }
}

function failureMessage(error: SidecarProcessError): string {
  if (error.kind === 'oversized') return 'MCP inventory exceeded the size limit.'
  if (error.kind === 'malformed') return 'MCP discovery returned an invalid response.'
  if (error.kind === 'exit') return 'MCP discovery exited without a result.'
  return 'Could not start MCP discovery. Check that Node.js is installed.'
}
