import { load, type Store, type StoreOptions } from '@tauri-apps/plugin-store'

/** A key-value file in application data, as provided by the store plugin. */
export type PluginStore = Pick<Store, 'get' | 'set' | 'delete' | 'save'>

export function loadPluginStore(file: string, options?: StoreOptions): Promise<PluginStore> {
  return load(file, options)
}
