import { jest } from '@jest/globals'
import express, { NextFunction, Request, Response } from 'express'
import { Server } from 'http'
import { AddressInfo } from 'net'
import { v4 } from 'uuid'
import { User } from '@auto-drive/models'
import { config } from '../src/config.js'
import { organizationController } from '../src/controllers/organization.js'
import { userController } from '../src/controllers/user.js'
import { closeDatabase, getDatabase } from '../src/drivers/pg.js'
import { organizationMembersRepository } from '../src/repositories/organizationMembers.js'
import { AuthManager } from '../src/services/authManager/index.js'
import { UsersUseCases } from '../src/useCases/index.js'
import { asyncSafeRouter } from '../src/utils/express.js'
import { dbMigration } from './utils/dbMigrate.js'
import { createUnonboardedUser } from './utils/mocks.js'
import { routesOf } from './utils/routes.js'

const fail = async () => {
  throw new Error('connection lost')
}

// Routes in the other forms Express takes handlers in.
const probes = asyncSafeRouter()
probes.get('/array', [fail])
probes.get(
  '/error-handler',
  (_req: Request, _res: Response, next: NextFunction) => next(new Error()),
  // Express takes a handler for an error handler by its four parameters.
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  (_error: Error, _req: Request, res: Response, _next: NextFunction) => {
    res.status(418).end()
  },
)
probes.get('/answered', async (_req: Request, res: Response) => {
  res.json({ answered: true })
  await fail()
})

describe('A request whose handler fails', () => {
  let server: Server
  let baseUrl: string
  let member: User

  // Aborts instead of waiting for jest's timeout when a route never answers.
  const send = (
    route: string,
    { token = 'token', body = {} }: { token?: string; body?: unknown } = {},
  ) => {
    const [method, path] = route.split(' ')
    return fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        'x-auth-provider': 'custom-jwt',
        'content-type': 'application/json',
      },
      body: method === 'GET' ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(3000),
    })
  }

  const signInAs = (user: User) =>
    jest.spyOn(AuthManager, 'getUserFromAccessToken').mockResolvedValue({
      provider: user.oauthProvider,
      id: user.oauthUserId,
    })

  const createMember = async () =>
    (await UsersUseCases.onboardUser(createUnonboardedUser())) as User

  beforeAll(async () => {
    await getDatabase()
    await dbMigration.up()
    member = await createMember()

    const app = express()
    app.use(express.json())
    app.use('/users', userController)
    app.use('/organizations', organizationController)
    app.use('/probes', probes)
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

  describe('a lookup by public ID', () => {
    const lookUp = (publicId: string) =>
      send(`GET /users/${publicId}`, { token: config.apiSecret })

    it('still finds a member', async () => {
      const response = await lookUp(member.publicId)

      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({
        publicId: member.publicId,
        organizationId: expect.any(String),
      })
    })

    it('answers a user in no organization as the batch route does', async () => {
      const user = await createMember()
      await organizationMembersRepository.removeUserMemberships(
        user.oauthProvider,
        user.oauthUserId,
      )

      const response = await lookUp(user.publicId)
      const batch = await send('POST /users/batch', {
        token: config.apiSecret,
        body: { publicIds: [user.publicId] },
      })

      expect(response.status).toBe(200)
      const found = await response.json()
      expect(found).toMatchObject({
        publicId: user.publicId,
        organizationId: null,
      })
      expect([found]).toEqual(await batch.json())
    })

    it('answers an unknown public ID with a 404', async () => {
      const response = await lookUp(v4())

      expect(response.status).toBe(404)
      expect(await response.json()).toEqual({ error: 'User not found' })
    })
  })

  describe('on a router of async handlers', () => {
    it('is answered with a 500 when the handler is given in an array', async () => {
      const response = await send('GET /probes/array')

      expect(response.status).toBe(500)
    })

    it('still reaches an error handler of the route', async () => {
      const response = await send('GET /probes/error-handler')

      expect(response.status).toBe(418)
    })

    it('keeps the answer a handler gave before it failed', async () => {
      const response = await send('GET /probes/answered')

      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ answered: true })
    })
  })

  // The user credential reaches the lookup every auth helper ends in; the
  // service secret skips it and reaches the handlers of the admin and service
  // routes.
  it.each([
    ['a user credential', 'token'],
    ['the service secret', config.apiSecret],
  ])(
    'every route answers %s while the database is failing',
    async (_, token) => {
      signInAs(member)
      const db = await getDatabase()
      jest
        .spyOn(db, 'query')
        .mockImplementation((() =>
          Promise.reject(new Error('connection lost'))) as never)
      const routes = [
        ...routesOf('/users', userController),
        ...routesOf('/organizations', organizationController),
      ]

      const answers = await Promise.all(
        routes.map(async (route) => [
          route,
          await send(route.replace(/:\w+/g, 'x'), { token }).then(
            () => 'answered',
            () => 'no answer',
          ),
        ]),
      )

      expect(answers).toEqual(routes.map((route) => [route, 'answered']))
    },
  )
})
