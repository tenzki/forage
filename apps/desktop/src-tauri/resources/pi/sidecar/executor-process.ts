import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  NodeExtensionExecutorProcess,
  credentialFreeExecutorEnvironment,
  type ExtensionExecutorProcessOptions,
} from '@forage/extension-host'
import { extensionWorkerEnvironment } from './credential-env'

interface SidecarWorkerOptions {
  validationDeadlineMs?: number
  preparationDeadlineMs?: number
  executionDeadlineMs?: number
  terminationGraceMs?: number
  environment?: NodeJS.ProcessEnv
}

/** Where the worker entry lives and how to start it, from source (tsx) or from the packaged bundle. */
function workerOptions(options: SidecarWorkerOptions, environment: NodeJS.ProcessEnv): ExtensionExecutorProcessOptions {
  const currentFile = fileURLToPath(import.meta.url)
  const directory = path.dirname(currentFile)
  const bundled = path.extname(currentFile) === '.mjs'
  return {
    workerPath: path.join(directory, bundled ? 'executor-worker.mjs' : 'executor-worker.ts'),
    ...(bundled ? {} : { nodeArguments: ['--import', 'tsx'] }),
    cwd: directory,
    environment,
    validationDeadlineMs: options.validationDeadlineMs,
    preparationDeadlineMs: options.preparationDeadlineMs,
    executionDeadlineMs: options.executionDeadlineMs,
    terminationGraceMs: options.terminationGraceMs,
  }
}

export function createSidecarExtensionExecutorProcess(options: SidecarWorkerOptions = {}): NodeExtensionExecutorProcess {
  return new NodeExtensionExecutorProcess(workerOptions(options, options.environment ?? credentialFreeExecutorEnvironment()))
}

/**
 * How an agent run starts the worker that hosts one extension's tools and hooks. The worker
 * never inherits this process's environment: it gets the host allowlist plus network and
 * Codex-login locations, with every model credential variable removed.
 */
export function sidecarExtensionRunWorkerOptions(options: SidecarWorkerOptions = {}): ExtensionExecutorProcessOptions {
  return workerOptions(options, options.environment ?? extensionWorkerEnvironment(credentialFreeExecutorEnvironment()))
}
