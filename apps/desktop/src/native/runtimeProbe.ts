import { Command } from '@tauri-apps/plugin-shell'

export interface RuntimeStatus {
  available: boolean
  version?: string
  error?: string
}

/** Runs an allowlisted `--version` command to learn whether a runtime is installed. */
export async function probeRuntime(commandName: string, label: string): Promise<RuntimeStatus> {
  const command = Command.create(commandName, ['--version'])
  let stdout = ''
  let stderr = ''
  command.stdout.on('data', (data) => { stdout += data })
  command.stderr.on('data', (data) => { stderr += data })
  const closed = new Promise<{ code: number | null; error?: string }>((resolve) => {
    command.on('error', (error) => resolve({ code: null, error }))
    command.on('close', ({ code }) => resolve({ code }))
  })
  try {
    await command.spawn()
    const result = await closed
    const version = stdout.trim()
    return result.code === 0 && version
      ? { available: true, version }
      : { available: false, error: result.error || stderr.trim() || `${label} exited with code ${result.code}.` }
  } catch (error) {
    return { available: false, error: error instanceof Error ? error.message : String(error) }
  }
}
