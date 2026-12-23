import { jest } from '@jest/globals'
import { Wallet } from 'ethers'
import express from 'express'
import { Server } from 'http'
import { AddressInfo } from 'net'
import jwt from 'jsonwebtoken'
import { SiweMessage } from 'siwe'
import { UnonboardedUser, User, UserRole } from '@auto-drive/models'
import { config } from '../src/config.js'
import { closeDatabase, getDatabase } from '../src/drivers/pg.js'
import { userController } from '../src/controllers/user.js'
import { organizationController } from '../src/controllers/organization.js'
import { usersRepository } from '../src/repositories/index.js'
import { CustomJWTAuth } from '../src/services/authManager/providers/custom.js'
import { Web3Auth } from '../src/services/authManager/providers/web3.js'
import { ApiKeysUseCases } from '../src/useCases/apikeys.js'
import { UsersUseCases } from '../src/useCases/index.js'
import { dbMigration } from './utils/dbMigrate.js'
import { createUnonboardedUser } from './utils/mocks.js'
import { routesOf } from './utils/routes.js'

const PROFILES: Record<string, { url: string; id: string; profile: object }> = {
  google: {
    url: 'https://www.googleapis.com/oauth2/v1/userinfo',
    id: '1001',
    profile: { id: '1001', email: 'user@example.com', picture: 'picture' },
  },
  discord: {
    url: 'https://discord.com/api/users/@me',
    id: '1002',
    profile: { id: '1002', username: 'user', avatar: null },
  },
  github: {
    url: 'https://api.github.com/user',
    id: '1003',
    profile: { id: 1003, login: 'user', avatar_url: 'avatar' },
  },
}
const PROVIDERS = Object.keys(PROFILES)
const SECRET = config.sessionExchangeSecret!
const EXCHANGE = 'POST /users/@me/accessToken'

describe('Google, Discord and GitHub tokens', () => {
  let server: Server
  let baseUrl: string
  let providerCalls: string[]

  beforeAll(async () => {
    await getDatabase()
    await dbMigration.up()
    const app = express()
    app.use(express.json())
    app.use('/users', userController)
    app.use('/organizations', organizationController)
    server = app.listen(0, '127.0.0.1')
    await new Promise((resolve) => server.once('listening', resolve))
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve))
    await closeDatabase()
    await dbMigration.down()
  })

  // The providers accept every token. Requests to the service go through.
  beforeEach(() => {
    providerCalls = []
    const realFetch = globalThis.fetch
    jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input)
      if (url.startsWith(baseUrl)) return realFetch(input, init)

      providerCalls.push(url)
      const provider = PROVIDERS.find((name) => PROFILES[name].url === url)
      if (!provider) throw new Error(`Unexpected request to ${url}`)
      return Response.json(PROFILES[provider].profile)
    })
  })

  afterEach(() => {
    jest.restoreAllMocks()
    config.sessionExchangeSecret = SECRET
  })

  const send = (
    route: string,
    provider: string,
    { token = 'token', secret }: { token?: string; secret?: string } = {},
  ) => {
    const [method, path] = route.split(' ')
    return fetch(`${baseUrl}${path.replace(/:\w+/g, 'x')}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        'x-auth-provider': provider,
        'content-type': 'application/json',
        ...(secret !== undefined && { 'x-session-exchange-secret': secret }),
      },
      body: method === 'GET' ? undefined : '{}',
    })
  }

  const expectRefused = async (response: Response) => {
    expect(response.status).toBe(401)
    expect(response.headers.get('set-cookie')).toBeNull()
    expect(await response.json()).toEqual({
      error: 'Failed to authenticate user',
    })
    expect(providerCalls).toEqual([])
  }

  const onboardAdmin = async (
    identity: Partial<UnonboardedUser> = {},
  ): Promise<User> => {
    const user = await UsersUseCases.onboardUser({
      ...createUnonboardedUser(),
      ...identity,
    })
    await usersRepository.updateRole(
      user!.oauthProvider,
      user!.oauthUserId,
      UserRole.Admin,
    )
    return user!
  }

  it.each(PROVIDERS)(
    'gives a session for a %s token with the secret',
    async (provider) => {
      const response = await send(EXCHANGE, provider, { secret: SECRET })

      expect(response.status).toBe(200)
      expect(response.headers.get('set-cookie')).toMatch(/^refreshToken=/)
      const { accessToken } = await response.json()
      expect(jwt.decode(accessToken)).toMatchObject({
        oauthProvider: provider,
        oauthUserId: PROFILES[provider].id,
      })
      expect(providerCalls).toEqual([PROFILES[provider].url])
    },
  )

  it.each(PROVIDERS)(
    'gives no session for a %s token without the secret',
    async (provider) => {
      await expectRefused(await send(EXCHANGE, provider))
      for (const secret of [
        '',
        'wrong',
        SECRET.slice(0, -1),
        `${SECRET}x`,
        config.apiSecret,
      ]) {
        await expectRefused(await send(EXCHANGE, provider, { secret }))
      }
    },
  )

  it.each(PROVIDERS)(
    'gives no session for a %s token when no secret is configured',
    async (provider) => {
      for (const configured of [undefined, '']) {
        config.sessionExchangeSecret = configured

        await expectRefused(await send(EXCHANGE, provider))
        for (const secret of ['', 'undefined', SECRET]) {
          await expectRefused(await send(EXCHANGE, provider, { secret }))
        }
      }
    },
  )

  it.each(PROVIDERS)(
    'refuses a %s token on every other route, with the secret',
    async (provider) => {
      await onboardAdmin({
        oauthProvider: provider,
        oauthUserId: PROFILES[provider].id,
      })
      const routes = [
        ...routesOf('/users', userController),
        ...routesOf('/organizations', organizationController),
      ].filter((route) => route !== EXCHANGE)

      const answeredOtherwise: [string, number][] = []
      for (const route of routes) {
        const { status } = await send(route, provider, { secret: SECRET })
        if (status !== 401) answeredOtherwise.push([route, status])
      }

      // The routes that take no user credential.
      expect(answeredOtherwise).toEqual([
        ['POST /users/web3/nonce', 200],
        ['DELETE /users/@me/invalidateToken', 400],
      ])
      expect(providerCalls).toEqual([])
    },
  )

  it('takes sessions and API keys without the secret', async () => {
    const user = await onboardAdmin()
    const { accessToken, refreshToken } =
      await CustomJWTAuth.createSessionTokens(user)
    const apiKey = await ApiKeysUseCases.createApiKey(user, {
      name: 'Key',
      expiresAt: null,
    })

    for (const [provider, token] of [
      ['custom-jwt', accessToken],
      ['apikey', apiKey.secret],
    ]) {
      for (const route of ['GET /users/@me', 'GET /users/list']) {
        expect((await send(route, provider, { token })).status).toBe(200)
      }
      expect((await send(EXCHANGE, provider, { token })).status).toBe(403)
    }

    const refreshed = await fetch(`${baseUrl}/users/@me/refreshToken`, {
      method: 'POST',
      headers: { cookie: `refreshToken=${refreshToken}` },
    })
    expect(refreshed.status).toBe(200)
  })

  it('gives a session for a wallet signature without the secret', async () => {
    const wallet = Wallet.createRandom()
    const [origin] = config.web3Auth.allowedOrigins
    const message = new SiweMessage({
      address: wallet.address,
      chainId: 870,
      domain: new URL(origin).host,
      statement: 'Sign in to Auto Drive.',
      uri: origin,
      version: '1',
      nonce: Web3Auth.createNonce().nonce,
      issuedAt: new Date().toISOString(),
    }).prepareMessage()
    const signature = await wallet.signMessage(message)
    const token = jwt.sign(
      JSON.stringify({ address: wallet.address, message, signature }),
      '<secret>',
      { algorithm: 'none' },
    )

    config.sessionExchangeSecret = undefined
    const response = await send(EXCHANGE, 'web3-wallet', { token })

    expect(response.status).toBe(200)
    expect(response.headers.get('set-cookie')).toMatch(/^refreshToken=/)
    const { accessToken } = await response.json()
    expect(jwt.decode(accessToken)).toMatchObject({
      oauthProvider: 'web3-wallet',
      oauthUserId: wallet.address,
    })
  })
})
