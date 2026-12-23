import { jest } from '@jest/globals'
import express from 'express'
import { Server } from 'http'
import { AddressInfo } from 'net'
import pg from 'pg'
import { v4 } from 'uuid'
import { User, UserRole } from '@auto-drive/models'
import { userController } from '../src/controllers/user.js'
import { closeDatabase, getDatabase } from '../src/drivers/pg.js'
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

  describe.each(['apikey', 'custom-jwt'])('of an %s credential', (provider) => {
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
