import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { loadEnv } from 'vite'

const root = fileURLToPath(new URL('..', import.meta.url))
const { Client } = createRequire(new URL('../apps/server/package.json', import.meta.url))('pg')

function fail(reason) {
  console.error(`PostgreSQL tests cannot run: ${reason}

  1. Copy TEST_DATABASE_URL from .env.example to .env
  2. podman compose up -d --wait postgres
  3. podman compose exec postgres createdb -U forage forage_contract_test   (first time only)
`)
  process.exit(1)
}

const connectionString = loadEnv('test', root, '').TEST_DATABASE_URL
if (!connectionString) fail('TEST_DATABASE_URL is not set.')

const client = new Client({ connectionString, connectionTimeoutMillis: 5_000 })
try {
  await client.connect()
  await client.end()
} catch (error) {
  fail(error.message || error.code || 'the database is unreachable.')
}
