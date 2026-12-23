import { z } from 'zod'

export const extensionIdSchema = z.string().trim().min(3).max(128)
  .regex(
    /^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*){2,}$/,
    'Extension id must be a reverse-DNS identifier',
  )
export const extensionInstallationIdSchema = z.string().trim().min(1).max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/, 'Invalid installation identifier')
export const extensionToolIdSchema = z.string().trim().min(1).max(64)
  .regex(/^[a-z][a-z0-9_]*$/, 'Invalid tool identifier')

export const extensionHookNameSchema = z.enum(['run:start', 'run:end'])
export const extensionExecutorIdSchema = z.string().trim().min(1).max(64)
  .regex(/^[a-z][a-z0-9_-]*$/, 'Invalid executor identifier')
