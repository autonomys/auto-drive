import pg from 'pg'
import { config } from '../config.js'
import { DsqlSigner } from '@aws-sdk/dsql-signer'
import { env } from '../utils/misc.js'
import { createLogger } from './logger.js'

let db: Promise<pg.Client> | undefined
let connectedAt = 0

// Aurora DSQL ends every connection after 60 minutes.
const MAX_CONNECTION_AGE_MS = 55 * 60_000
const RETIRED_CONNECTION_GRACE_MS = 60_000

const logger = createLogger('auth:pg')

export const createPgDB = async (
  dbConfig: string | pg.ClientConfig = config.postgres.url,
): Promise<pg.Client> => {
  const client = new pg.Client(dbConfig)

  await client.connect()

  logger.info('Connected to PostgreSQL')

  const originalPgQuery = client.query.bind(client)
  client.query = ((...args: Parameters<typeof client.query>) => {
    logger.trace(
      'SQL Query: %s',
      typeof args[0] === 'string' ? args[0] : '<prepared>',
    )
    return originalPgQuery(...args)
  }) as typeof client.query

  return client
}

export const createDSQLConnection = async (): Promise<pg.Client> => {
  const signer = new DsqlSigner({
    hostname: env('DSQL_CLUSTER_ENDPOINT'),
    region: env('AWS_REGION'),
  })

  const token = await signer.getDbConnectAdminAuthToken()

  const client = new pg.Client({
    host: env('DSQL_CLUSTER_ENDPOINT'),
    port: Number(env('DSQL_CLUSTER_PORT', '5432')),
    user: env('DSQL_CLUSTER_USER', 'admin'),
    password: token,
    database: env('DB_NAME', 'postgres'),
    ssl: { rejectUnauthorized: false },
  })

  await client.connect()

  logger.info('Connected to DSQL cluster')

  const originalDsqlQuery = client.query.bind(client)
  client.query = ((...args: Parameters<typeof client.query>) => {
    logger.trace(
      'SQL (DSQL) Query: %s',
      typeof args[0] === 'string' ? args[0] : '<prepared>',
    )
    return originalDsqlQuery(...args)
  }) as typeof client.query

  return client
}

export const createDB = async () => {
  const isDSQL = !!process.env.DSQL_CLUSTER_ENDPOINT
  if (isDSQL) {
    return createDSQLConnection()
  }

  return createPgDB()
}

const forget = (connection: Promise<pg.Client>) => {
  if (db === connection) {
    db = undefined
  }
}

/**
 * Stops handing out a connection, and closes it once the queries already on
 * their way to it are done.
 */
const retire = (connection: Promise<pg.Client>) => {
  forget(connection)
  setTimeout(() => {
    connection
      // Queries run in order, so this one ends after any still running.
      .then((client) =>
        client.query('SELECT 1').finally(() => client.end()),
      )
      .catch((error) => {
        logger.error('Failed to close retired connection', error)
      })
  }, RETIRED_CONNECTION_GRACE_MS).unref()
}

/**
 * The connection every request shares, replaced before it is old enough for
 * the server to end it. Callers get the same promise, so requests that arrive
 * while it connects wait for it instead of opening a connection each.
 */
export const getDatabase = (): Promise<pg.Client> => {
  if (db && Date.now() - connectedAt >= MAX_CONNECTION_AGE_MS) {
    retire(db)
  }

  if (!db) {
    connectedAt = Date.now()
    const connection: Promise<pg.Client> = createDB().then((client) => {
      // A connection the server ends leaves its client unusable, and without
      // a listener the 'error' would end the process. Forgetting the client
      // makes the next caller connect again.
      client.on('error', (error) => {
        logger.error('Shared connection error', error)
        forget(connection)
        client.end().catch((endError) => {
          logger.error('Failed to close shared connection', endError)
        })
      })
      client.on('end', () => forget(connection))
      // A server ending the connection fails the running query before the
      // socket closes, and a retry must not get the same connection.
      const query = client.query.bind(client)
      client.query = ((...args: Parameters<typeof client.query>) => {
        const result = query(...args) as unknown as Promise<unknown>
        result.catch((error) => {
          if (error.severity === 'FATAL') forget(connection)
        })
        return result
      }) as typeof client.query
      return client
    })
    connection.catch(() => forget(connection))
    db = connection
  }

  return db
}

// Aurora DSQL takes no locks. Of two transactions that write, or read FOR
// UPDATE, the same row, the one that commits last fails with 40001 and is
// meant to be run again. PostgreSQL answers 40P01 to a deadlock.
const RETRYABLE_CODES = new Set(['40001', '40P01'])
const TRANSACTION_ATTEMPTS = 5

const isRetryable = (error: unknown) =>
  error instanceof Error &&
  RETRYABLE_CODES.has((error as Error & { code?: string }).code ?? '')

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** A transaction still conflicted with others after every attempt. */
export class TransactionConflictError extends Error {
  constructor(cause: unknown) {
    super('Too many concurrent changes, try again', { cause })
    this.name = 'TransactionConflictError'
  }
}

/**
 * Runs `fn` in a transaction on its own connection. The shared client from
 * `getDatabase` serves concurrent requests, so a `BEGIN` on it would pull
 * their queries into this transaction.
 *
 * A transaction that conflicts with another runs again, up to five times in
 * all, so `fn` must do nothing outside the database and build its result
 * afresh on each run.
 */
export const withTransaction = async <T>(
  fn: (db: pg.Client) => Promise<T>,
): Promise<T> => {
  const client = await createDB()
  // Without a listener, a dropped connection would crash the process. The
  // failed query rejects as well, so the error reaches the caller.
  client.on('error', (error) => {
    logger.error('Transaction connection error', error)
  })
  try {
    for (let attempt = 1; ; attempt++) {
      try {
        await client.query('BEGIN')
        const result = await fn(client)
        await client.query('COMMIT')
        return result
      } catch (error) {
        await client.query('ROLLBACK').catch((rollbackError) => {
          logger.error('Failed to roll back transaction', rollbackError)
        })
        if (!isRetryable(error)) {
          throw error
        }
        if (attempt === TRANSACTION_ATTEMPTS) {
          throw new TransactionConflictError(error)
        }
        logger.warn('Transaction conflict, attempt %d, retrying', attempt)
        // Full jitter, so the transactions that conflicted don't meet again.
        await sleep(Math.random() * 25 * 2 ** attempt)
      }
    }
  } finally {
    // The outcome is already settled; failing to close must not change it.
    await client.end().catch((endError) => {
      logger.error('Failed to close transaction connection', endError)
    })
  }
}

export const closeDatabase = async () => {
  const connection = db
  db = undefined
  if (connection) {
    const client = await connection
    await client.end()
  }
}
