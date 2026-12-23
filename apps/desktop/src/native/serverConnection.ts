import { invoke } from './invoke'

/** Where the workspace's authoritative event history lives. */
export type StorageMode = 'local' | 'server'

/** The enrolled server, without its access token. */
export interface ServerConnectionInfo {
  origin: string
  instanceId: string
  outlineId: string
}

export function storageMode(): Promise<StorageMode> {
  return invoke<StorageMode>('event_store_storage_mode')
}

export function setStorageMode(mode: StorageMode): Promise<void> {
  return invoke('event_store_set_storage_mode', { mode })
}

export function serverConnectionInfo(): Promise<ServerConnectionInfo | null> {
  return invoke<ServerConnectionInfo | null>('server_connection_info')
}

export function enrollServer(origin: string, deviceToken: string): Promise<void> {
  return invoke('server_enroll', { origin, deviceToken })
}

/** Checks that the server answers and accepts this device's token. */
export function verifyServerConnection(): Promise<void> {
  return invoke('server_verify_connection')
}

export function disconnectServer(): Promise<void> {
  return invoke('server_disconnect')
}

export function serverMcpInventory(): Promise<unknown> {
  return invoke('server_mcp_inventory')
}
