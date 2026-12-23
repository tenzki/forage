import { getVersion } from './native/app'
import { isTauri } from './native/invoke'
import application from '../package.json'

export async function applicationVersion(): Promise<string> {
  return isTauri() ? getVersion() : `${application.version} (development)`
}
