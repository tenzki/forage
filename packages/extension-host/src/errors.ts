export class ExtensionRuntimeError extends Error {
  constructor(readonly code: string, message: string) {
    super(message)
    this.name = 'ExtensionRuntimeError'
  }
}

export function boundedError(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 2_000) || 'Extension validation failed.'
}
