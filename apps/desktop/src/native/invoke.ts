import { invoke as tauriInvoke, isTauri, type InvokeArgs, type InvokeOptions } from '@tauri-apps/api/core'

export { isTauri }

/** Code used when a rejection carried no code: a legacy string, or a failure outside the command. */
export const UNKNOWN_NATIVE_ERROR = 'unknown'

/**
 * A rejected native command. `code` is the native layer's stable error code;
 * `serverCode` is set when the command relayed a server refusal. Branch on these,
 * never on `message`, which exists only to be shown.
 */
export class NativeCommandError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly serverCode?: string,
  ) {
    super(message)
    this.name = 'NativeCommandError'
  }
}

function fromRejection(value: unknown): unknown {
  if (value instanceof Error) return value
  if (value && typeof value === 'object') {
    const { code, message, serverCode } = value as { code?: unknown; message?: unknown; serverCode?: unknown }
    if (typeof code === 'string' && typeof message === 'string') {
      return new NativeCommandError(code, message, typeof serverCode === 'string' ? serverCode : undefined)
    }
  }
  return new NativeCommandError(UNKNOWN_NATIVE_ERROR, typeof value === 'string' ? value : String(value))
}

/** The one way the desktop calls a native command. Rejections are always `Error`s. */
export async function invoke<T>(command: string, args?: InvokeArgs, options?: InvokeOptions): Promise<T> {
  try {
    // Forward only what the caller gave, so the native call is exactly the caller's call.
    if (options !== undefined) return await tauriInvoke<T>(command, args, options)
    if (args !== undefined) return await tauriInvoke<T>(command, args)
    return await tauriInvoke<T>(command)
  } catch (error) {
    throw fromRejection(error)
  }
}

export interface NativeErrorInfo {
  code: string
  /** The server's own code when the native layer relayed a server refusal. */
  serverCode?: string
  message: string
}

/** Reads the codes of any caught value. Values that are not native errors get the unknown code. */
export function nativeError(error: unknown): NativeErrorInfo {
  if (error instanceof NativeCommandError) {
    return { code: error.code, message: error.message, ...(error.serverCode ? { serverCode: error.serverCode } : {}) }
  }
  return { code: UNKNOWN_NATIVE_ERROR, message: error instanceof Error ? error.message : String(error) }
}

/** True when the error is a native error with this code, or relays this server code. */
export function hasErrorCode(error: unknown, code: string): boolean {
  const info = nativeError(error)
  return info.code === code || info.serverCode === code
}
