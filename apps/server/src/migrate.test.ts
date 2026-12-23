// @vitest-environment node
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { Pool } from 'pg'
import { afterAll } from 'vitest'
import { MigrationError, applyMigrations, loadMigrations, type SqlMigration } from './migrate'

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')

describe('server migration discovery', () => {
  it('loads only numbered SQL migrations in deterministic filename order', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'forage-migrations-'))
    await Promise.all([
      writeFile(join(directory, '0002_second.sql'), 'SELECT 2;'),
      writeFile(join(directory, '0001_first.sql'), 'SELECT 1;'),
      writeFile(join(directory, 'README.md'), 'ignored'),
    ])
    await expect(loadMigrations(directory)).resolves.toEqual([
      { name: '0001_first.sql', sql: 'SELECT 1;', checksum: sha256('SELECT 1;') },
      { name: '0002_second.sql', sql: 'SELECT 2;', checksum: sha256('SELECT 2;') },
    ])
  })
})

const connectionString = process.env.TEST_DATABASE_URL
if (connectionString && new URL(connectionString).pathname !== '/forage_contract_test') {
  throw new Error('Migration tests require the dedicated forage_contract_test database.')
}

// Each case migrates its own schema, so these tests never touch the tables other suites truncate.
describe.skipIf(!connectionString)('server migration ledger', () => {
  const admin = new Pool({ connectionString, max: 2 })
  const pools: Pool[] = []
  const schemas: string[] = []
  let counter = 0

  async function schemaPool(): Promise<Pool> {
    const schema = `migrate_test_${process.pid}_${counter += 1}`
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
    await admin.query(`CREATE SCHEMA ${schema}`)
    schemas.push(schema)
    const pool = new Pool({ connectionString, max: 2, options: `-c search_path=${schema}` })
    pools.push(pool)
    return pool
  }

  /** What the previous migrator did: run every file, keep no record. */
  async function runWithoutLedger(pool: Pool, migrations: SqlMigration[]): Promise<void> {
    for (const migration of migrations) await pool.query(migration.sql)
  }

  const ledger = async (pool: Pool): Promise<string[]> =>
    (await pool.query<{ name: string }>('SELECT name FROM schema_migrations ORDER BY name')).rows.map((row) => row.name)

  afterAll(async () => {
    await Promise.all(pools.map((pool) => pool.end()))
    for (const schema of schemas) await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
    await admin.end()
  })

  it('applies every migration once to an empty database and runs nothing on the second start', async () => {
    const migrations = await loadMigrations()
    const pool = await schemaPool()
    const first = await applyMigrations(pool, migrations)
    expect(first).toEqual({ applied: migrations.map((migration) => migration.name), adopted: [] })
    expect(await ledger(pool)).toEqual(migrations.map((migration) => migration.name))

    // Record every statement the second start sends; none may be a migration.
    const statements: string[] = []
    const recording = { connect: async () => {
      const client = await pool.connect()
      const query = client.query.bind(client) as (...args: unknown[]) => unknown
      Object.assign(client, { query: (...args: unknown[]) => { statements.push(String(args[0])); return query(...args) } })
      return Object.assign(client, { release: ((release) => () => { Object.assign(client, { query }); release() })(client.release.bind(client)) })
    } } as unknown as Pool
    expect(await applyMigrations(recording, migrations)).toEqual({ applied: [], adopted: [] })
    expect(statements.length).toBeGreaterThan(0)
    for (const migration of migrations) expect(statements).not.toContain(migration.sql)
    expect(statements.some((statement) => statement.startsWith('BEGIN'))).toBe(false)
  })

  it('runs a missing migration once when two instances start together', async () => {
    const migrations = await loadMigrations()
    const pool = await schemaPool()
    await applyMigrations(pool, migrations.slice(0, -1))
    // The last migration is not re-runnable, so a second execution would fail loudly.
    const [left, right] = await Promise.all([applyMigrations(pool, migrations), applyMigrations(pool, migrations)])
    expect([...left.applied, ...right.applied]).toEqual([migrations.at(-1)!.name])
    expect(await ledger(pool)).toEqual(migrations.map((migration) => migration.name))
  })

  it('stops when a recorded migration file has changed', async () => {
    const migrations = await loadMigrations()
    const pool = await schemaPool()
    await applyMigrations(pool, migrations)
    const edited = migrations.map((migration, index) => index === 2 ? { ...migration, checksum: 'f'.repeat(64) } : migration)
    await expect(applyMigrations(pool, edited)).rejects.toThrow(MigrationError)
    await expect(applyMigrations(pool, edited)).rejects.toThrow(/0003_blank_bootstrap\.sql changed after it was applied/)
    await expect(applyMigrations(pool, migrations.slice(1))).rejects.toThrow(/file is missing/)
  })

  it('refuses to apply a migration in one transaction when it fails, leaving it unrecorded', async () => {
    const pool = await schemaPool()
    const broken: SqlMigration[] = [
      { name: '0001_ok.sql', sql: 'CREATE TABLE ok_table (id int);', checksum: 'a' },
      { name: '0002_broken.sql', sql: 'CREATE TABLE half_done (id int); SELECT * FROM table_that_does_not_exist;', checksum: 'b' },
    ]
    await expect(applyMigrations(pool, broken)).rejects.toThrow()
    expect(await ledger(pool)).toEqual(['0001_ok.sql'])
    expect((await pool.query(`SELECT to_regclass('half_done') AS half`)).rows[0].half).toBeNull()
  })

  // Every state the previous migrator could have left: the first N files run, no ledger.
  const historical = [1, 2, 3, 4, 5, 6, 7, 8]
  it.each(historical)('adopts a pre-ledger database that had the first %i migration(s) without running them again', async (count) => {
    const migrations = await loadMigrations()
    const pool = await schemaPool()
    await runWithoutLedger(pool, migrations.slice(0, count))
    const report = await applyMigrations(pool, migrations)
    expect(report.adopted).toEqual(migrations.slice(0, count).map((migration) => migration.name))
    expect(report.applied).toEqual(migrations.slice(count).map((migration) => migration.name))
    expect(await ledger(pool)).toEqual(migrations.map((migration) => migration.name))
    expect(await applyMigrations(pool, migrations)).toEqual({ applied: [], adopted: [] })
  })

  it('stops without recording anything when the existing schema is ambiguous', async () => {
    const migrations = await loadMigrations()
    const pool = await schemaPool()
    await runWithoutLedger(pool, migrations.slice(0, 1))
    // An object from a late migration, without the migrations in between.
    await pool.query('CREATE TABLE agent_durable_commits (id int)')
    await expect(applyMigrations(pool, migrations)).rejects.toThrow(/Cannot tell which migrations this database has/)
    expect(await ledger(pool)).toEqual([])
    expect((await pool.query(`SELECT to_regclass('agent_runs') AS runs`)).rows[0].runs).toBeNull()
  })
})
