import { createHash } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Pool, type PoolClient } from 'pg'
import { z } from 'zod'
import { databaseUrl, readEnvironment, runCli } from './cli.js'

export interface SqlMigration {
  name: string
  sql: string
  /** SHA-256 of the file's contents, recorded when the migration is applied. */
  checksum: string
}

export const MIGRATIONS_DIRECTORY = resolve(dirname(fileURLToPath(import.meta.url)), '../migrations')

/** Serializes migrators across processes; any 64-bit constant no other feature uses. */
const MIGRATION_LOCK_KEY = 0x464f524d

/**
 * How to recognise each migration the previous migrator may already have run. That migrator
 * re-ran every file on each start and kept no record, so the first ledgered start derives the
 * applied set from the newest object each of those files creates. Later migrations are only
 * ever applied through the ledger and need no entry.
 */
const PRE_LEDGER_MARKERS: Record<string, string> = {
  '0001_server.sql': `SELECT to_regclass('assets') IS NOT NULL AS present`,
  '0002_agent_executor.sql': `SELECT to_regclass('agent_run_results') IS NOT NULL AS present`,
  '0003_blank_bootstrap.sql': `SELECT to_regclass('outlines_one_per_owner') IS NOT NULL AS present`,
  '0004_authority_and_execution.sql': `SELECT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conrelid = to_regclass('agent_runs') AND conname = 'agent_runs_status_check'
      AND pg_get_constraintdef(oid) LIKE '%completed_unplaced%') AS present`,
  '0005_outline_stream.sql': `SELECT EXISTS (
    SELECT 1 FROM pg_trigger WHERE tgrelid = to_regclass('agent_runs') AND tgname = 'trg_notify_agent_run_status') AS present`,
  '0006_call_conversations.sql': `SELECT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conrelid = to_regclass('agent_runs') AND conname = 'agent_runs_retry_of_run_id_fkey'
      AND confdeltype = 'n') AS present`,
  '0007_model_providers.sql': `SELECT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conrelid = to_regclass('agent_compute_profiles')
      AND conname = 'agent_compute_profiles_provider_check'
      AND pg_get_constraintdef(oid) LIKE '%anthropic%') AS present`,
  '0008_pi_durable.sql': `SELECT to_regclass('agent_durable_commits') IS NOT NULL AS present`,
}

export class MigrationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'MigrationError'
  }
}

export async function loadMigrations(directory: string = MIGRATIONS_DIRECTORY): Promise<SqlMigration[]> {
  const names = (await readdir(directory))
    .filter((name) => /^\d{4}_[a-z0-9_]+\.sql$/.test(name))
    .sort((left, right) => left.localeCompare(right))
  return Promise.all(names.map(async (name) => {
    const sql = await readFile(resolve(directory, name), 'utf8')
    return { name, sql, checksum: createHash('sha256').update(sql).digest('hex') }
  }))
}

export interface MigrationReport {
  /** Migrations executed by this call, in order. */
  applied: string[]
  /** Migrations recorded without execution because a pre-ledger database already had them. */
  adopted: string[]
}

/**
 * Brings a database to the given migration list: each unrecorded migration runs once, in order,
 * in its own transaction, under a session advisory lock. A recorded migration whose file has
 * changed stops the run.
 */
export async function applyMigrations(pool: Pool, migrations: SqlMigration[]): Promise<MigrationReport> {
  const client = await pool.connect()
  try {
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_KEY])
    try {
      await client.query(
        `CREATE TABLE IF NOT EXISTS schema_migrations (
           name text PRIMARY KEY,
           checksum text NOT NULL,
           applied_at timestamptz NOT NULL DEFAULT now()
         )`,
      )
      const adopted = await adoptPreLedgerDatabase(client, migrations)
      const recorded = await client.query<{ name: string; checksum: string }>('SELECT name, checksum FROM schema_migrations')
      const checksums = new Map(recorded.rows.map((row) => [row.name, row.checksum]))
      const known = new Set(migrations.map((migration) => migration.name))
      for (const name of checksums.keys()) {
        if (!known.has(name)) throw new MigrationError(`Migration ${name} is recorded as applied but its file is missing.`)
      }
      const applied: string[] = []
      let pending = false
      for (const migration of migrations) {
        const checksum = checksums.get(migration.name)
        if (checksum !== undefined) {
          if (pending) throw new MigrationError(`Migration ${migration.name} is recorded as applied but an earlier migration is not.`)
          if (checksum !== migration.checksum) {
            throw new MigrationError(`Migration ${migration.name} changed after it was applied. Restore the file or add a new migration.`)
          }
          continue
        }
        pending = true
        await client.query('BEGIN')
        try {
          await client.query(migration.sql)
          await client.query('INSERT INTO schema_migrations(name, checksum) VALUES ($1, $2)', [migration.name, migration.checksum])
          await client.query('COMMIT')
        } catch (error) {
          await client.query('ROLLBACK')
          throw error
        }
        applied.push(migration.name)
      }
      return { applied, adopted }
    } finally {
      await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_KEY])
    }
  } finally {
    client.release()
  }
}

/**
 * One-time, read-only detection for a database the previous migrator created. Records the
 * leading run of migrations whose objects are present. Anything else — a later migration
 * present while an earlier one is not — is ambiguous and stops with an error.
 */
async function adoptPreLedgerDatabase(client: PoolClient, migrations: SqlMigration[]): Promise<string[]> {
  const ledger = await client.query('SELECT 1 FROM schema_migrations LIMIT 1')
  if (ledger.rowCount) return []
  const present: boolean[] = []
  for (const migration of migrations) {
    const marker = PRE_LEDGER_MARKERS[migration.name]
    if (!marker) break
    const result = await client.query<{ present: boolean }>(marker)
    present.push(result.rows[0]?.present === true)
  }
  const firstAbsent = present.indexOf(false)
  const adoptedCount = firstAbsent < 0 ? present.length : firstAbsent
  const stray = present.findIndex((value, index) => value && index > adoptedCount)
  if (stray >= 0) {
    throw new MigrationError(
      `Cannot tell which migrations this database has: ${migrations[stray]!.name} appears applied but `
      + `${migrations[adoptedCount]!.name} does not. Nothing was changed.`,
    )
  }
  const adopted = migrations.slice(0, adoptedCount)
  if (!adopted.length) return []
  await client.query('BEGIN')
  try {
    for (const migration of adopted) {
      await client.query('INSERT INTO schema_migrations(name, checksum) VALUES ($1, $2)', [migration.name, migration.checksum])
    }
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  }
  return adopted.map((migration) => migration.name)
}

export async function migrate(databaseUrl: string, directory: string = MIGRATIONS_DIRECTORY): Promise<MigrationReport> {
  const pool = new Pool({ connectionString: databaseUrl, max: 1 })
  try {
    return await applyMigrations(pool, await loadMigrations(directory))
  } finally {
    await pool.end()
  }
}

const entry = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : ''
if (import.meta.url === entry) {
  await runCli(async () => {
    const environment = readEnvironment(z.object({ DATABASE_URL: databaseUrl }))
    const report = await migrate(environment.DATABASE_URL)
    if (report.adopted.length) process.stdout.write(`Recorded ${report.adopted.length} existing migration(s) without running them.\n`)
    process.stdout.write(report.applied.length ? `Applied: ${report.applied.join(', ')}\n` : 'Database is up to date.\n')
  })
}
