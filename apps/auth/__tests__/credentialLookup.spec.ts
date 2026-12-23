import { jest } from '@jest/globals'
import express from 'express'
import { Server } from 'http'
import { AddressInfo } from 'net'
import pg from 'pg'
import { v4 } from 'uuid'
import { User, UserRole } from '@auto-drive/models'
import { userController } from '../src/controllers/user.js'
import { closeDatabase, createDB, getDatabase } from '../src/drivers/pg.js'
import { usersRepository } from '../src/repositories/users.js'
import { CustomJWTAuth } from '../src/services/authManager/providers/custom.js'
import { ApiKeysUseCases, UsersUseCases } from '../src/useCases/index.js'
import { dbMigration } from './utils/dbMigrate.js'
import { createUnonboardedUser } from './utils/mocks.js'

describe('A credential lookup', () => {
  let server: Server
  let baseUrl: string
  let user: User
  let credentials: Record<string, string>

  const get = (path: string, provider: string, token: string) =>
    fetch(`${baseUrl}${path}`, {
      headers: { authorization: `Bearer ${token}`, 'x-auth-provider': provider },
    })

  // What a request finds when the server ended the connection while the
  // Lambda was frozen: the socket closes with the first query in flight.
  const dropConnectionOnNextQuery = async () => {
    const db = await getDatabase()
    const query = db.query.bind(db)
    jest.spyOn(db, 'query').mockImplementationOnce(((
      ...args: Parameters<typeof db.query>
    ) => {
      const result = query(...args)
      ;(
        db as unknown as { connection: { stream: { destroy: () => void } } }
      ).connection.stream.destroy()
      return result
    }) as never)
    return db
  }

  const refuseConnections = async () => {
    await closeDatabase()
    jest
      .spyOn(pg.Client.prototype, 'connect')
      .mockImplementation(() => Promise.reject(new Error('refused')))
  }

  beforeAll(async () => {
    await getDatabase()
    await dbMigration.up()
    user = (await UsersUseCases.onboardUser(createUnonboardedUser())) as User
    await usersRepository.updateRole(
      user.oauthProvider,
      user.oauthUserId,
      UserRole.Admin,
    )
    const apiKey = await ApiKeysUseCases.createApiKey(user, {
      name: 'key',
      expiresAt: null,
    })
    const session = await CustomJWTAuth.createSessionTokens(user)
    credentials = { apikey: apiKey.secret, 'custom-jwt': session.accessToken }

    const app = express()
    app.use('/users', userController)
    server = app.listen(0, '127.0.0.1')
    await new Promise((resolve) => server.once('listening', resolve))
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  afterAll(async () => {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
    await closeDatabase()
    await dbMigration.down()
  })

  // Hold the lookup open so PostgreSQL delivers a FATAL message to an
  // active query. Destroying the socket locally skips that message.
  const waitForBlockedQuery = async (blocker: pg.Client, pid: number) => {
    for (let i = 0; i < 200; i++) {
      const { rows } = await blocker.query(
        'SELECT pg_backend_pid() = ANY(pg_blocking_pids($1)) AS blocked',
        [pid],
      )
      if (rows[0].blocked) return
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    throw new Error('Query never waited on the test lock')
  }

  it('drains active and queued work when retiring a connection', async () => {
    const first = await getDatabase()
    const { rows } = await first.query('SELECT pg_backend_pid() AS pid')
    const blocker = await createDB()
    try {
      await blocker.query('BEGIN')
      await blocker.query('LOCK TABLE users.api_keys IN ACCESS EXCLUSIVE MODE')
      const pending = Promise.allSettled([
        first.query('UPDATE users.api_keys SET name = $1 WHERE secret = $2', [
          'renamed',
          credentials.apikey,
        ]),
        first.query('SELECT 1'),
      ])
      await waitForBlockedQuery(blocker, rows[0].pid)

      const start = Date.now()
      const clock = jest.spyOn(Date, 'now').mockReturnValue(start + 55 * 60_000)
      const timers = jest.spyOn(global, 'setTimeout')
      expect(await getDatabase()).not.toBe(first)
      clock.mockReturnValue(start + 56 * 60_000)
      const close = timers.mock.calls.find(([, ms]) => ms === 60_000)
      ;(close![0] as () => void)()
      await new Promise((resolve) => setImmediate(resolve))
      await blocker.query('ROLLBACK')
      expect(await pending).toMatchObject([
        { status: 'fulfilled', value: { rowCount: 1 } },
        { status: 'fulfilled', value: { rowCount: 1 } },
      ])
    } finally {
      await blocker.end()
    }
  })

  describe.each(['apikey', 'custom-jwt'])('of an %s credential', (provider) => {
    it('recovers when PostgreSQL terminates the session during lookup', async () => {
      const first = await getDatabase()
      const { rows } = await first.query('SELECT pg_backend_pid() AS pid')
      const pid = rows[0].pid
      const queries = jest.spyOn(first, 'query')
      const blocker = await createDB()
      try {
        await blocker.query('BEGIN')
        await blocker.query(
          'LOCK TABLE users.api_keys, users.jwt_token_registry IN ACCESS EXCLUSIVE MODE',
        )
        const request = get('/users/@me', provider, credentials[provider])
        await waitForBlockedQuery(blocker, pid)
        await blocker.query('SELECT pg_terminate_backend($1, 1000)', [pid])
        await blocker.query('ROLLBACK')
        const response = await request
        expect(response.status).toBe(200)
        expect(await response.json()).toMatchObject({ publicId: user.publicId })
        expect(queries).toHaveBeenCalledTimes(1)
      } finally {
        await blocker.end()
      }
    })

    it('succeeds when the connection drops under it', async () => {
      const dropped = await dropConnectionOnNextQuery()

      const response = await get('/users/@me', provider, credentials[provider])

      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({ publicId: user.publicId })
      expect(await getDatabase()).not.toBe(dropped)
    })

    it.each(['/users/@me', '/users/admin/search'])(
      'answers 503 on %s while the database is unreachable',
      async (path) => {
        await refuseConnections()

        const response = await get(path, provider, credentials[provider])

        expect(response.status).toBe(503)
        expect(await response.json()).toEqual({
          error: 'Authentication service unavailable',
        })
      },
    )

    it('answers 401, after one lookup, for one that is not valid', async () => {
      const db = await getDatabase()
      const query = jest.spyOn(db, 'query')

      const response = await get('/users/@me', provider, v4())

      expect(response.status).toBe(401)
      expect(await response.json()).toEqual({
        error: 'Failed to authenticate user',
      })
      expect(query.mock.calls.length).toBeLessThanOrEqual(1)
    })
  })
})
