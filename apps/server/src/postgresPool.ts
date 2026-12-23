import { Pool } from 'pg'

/**
 * The server's connection pool. A connection that drops emits `error`, which ends the process
 * when nothing listens; the pool itself listens only while a connection is idle. The query that
 * was using the connection still rejects, and the pool opens a new one for the next query.
 */
export function createServerPool(connectionString: string, onConnectionError: (error: Error) => void): Pool {
  const pool = new Pool({ connectionString, max: 10 })
  pool.on('connect', (client) => { client.on('error', onConnectionError) })
  // Repeats the client's own event for an idle connection.
  pool.on('error', () => undefined)
  return pool
}
