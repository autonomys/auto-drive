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

type OAuthProvider = keyof typeof config.oauthClients

const CLIENTS = structuredClone(config.oauthClients)
const GOOGLE_TOKENINFO = 'https://oauth2.googleapis.com/tokeninfo'
const GOOGLE_USERINFO = 'https://www.googleapis.com/oauth2/v1/userinfo'
const DISCORD_AUTHORIZATION = 'https://discord.com/api/v10/oauth2/@me'
const GITHUB_CHECK = `https://api.github.com/applications/${CLIENTS.github.id}/token`
const DISCORD_USER = { id: '1002', username: 'user', avatar: null }
const GITHUB_USER = { id: 1003, login: 'user', avatar_url: 'avatar' }

// What the providers answer for a token issued to the web app's client.
const ANSWERS: Record<string, () => Response> = {
  [GOOGLE_TOKENINFO]: () => Response.json({ aud: CLIENTS.google.id }),
  [GOOGLE_USERINFO]: () =>
    Response.json({ id: '1001', email: 'user@example.com', picture: 'p' }),
  [DISCORD_AUTHORIZATION]: () =>
    Response.json({
      application: { id: CLIENTS.discord.id },
      user: DISCORD_USER,
    }),
  [GITHUB_CHECK]: () =>
    Response.json({ app: { client_id: CLIENTS.github.id }, user: GITHUB_USER }),
}

// And for a token issued to another client. GitHub only knows its own
// client's tokens.
const OTHER_CLIENT_ANSWERS: Record<string, [string, () => Response]> = {
  google: [GOOGLE_TOKENINFO, () => Response.json({ aud: 'other-client' })],
  discord: [
    DISCORD_AUTHORIZATION,
    () =>
      Response.json({
        application: { id: 'other-client' },
        user: DISCORD_USER,
      }),
  ],
  github: [GITHUB_CHECK, () => new Response(null, { status: 404 })],
}

// Each provider's user, and the requests a sign-in makes to it.
const PROFILES: Record<string, { id: string; urls: string[] }> = {
  google: { id: '1001', urls: [GOOGLE_TOKENINFO, GOOGLE_USERINFO] },
  discord: { id: '1002', urls: [DISCORD_AUTHORIZATION] },
  github: { id: '1003', urls: [GITHUB_CHECK] },
}
const PROVIDERS = Object.keys(PROFILES) as OAuthProvider[]
const SECRET = config.sessionExchangeSecret!
const EXCHANGE = 'POST /users/@me/accessToken'

describe('Google, Discord and GitHub tokens', () => {
  let server: Server
  let baseUrl: string
  let providerCalls: string[]
  let providerRequests: (RequestInit | undefined)[]
  // Answers that replace ANSWERS', by URL.
  let overrides: Record<string, () => Response>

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
    providerRequests = []
    overrides = {}
    const realFetch = globalThis.fetch
    jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input)
      if (url.startsWith(baseUrl)) return realFetch(input, init)

      providerCalls.push(url)
      providerRequests.push(init)
      const answer = overrides[url] ?? ANSWERS[url]
      if (!answer) throw new Error(`Unexpected request to ${url}`)
      return answer()
    })
  })

  afterEach(() => {
    jest.restoreAllMocks()
    config.sessionExchangeSecret = SECRET
    config.oauthClients = structuredClone(CLIENTS)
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

  // `calls`: the requests to the provider before it was refused.
  const expectRefused = async (response: Response, calls: string[] = []) => {
    expect(response.status).toBe(401)
    expect(response.headers.get('set-cookie')).toBeNull()
    expect(await response.json()).toEqual({
      error: 'Failed to authenticate user',
    })
    expect(providerCalls).toEqual(calls)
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
      expect(providerCalls).toEqual(PROFILES[provider].urls)
      for (const request of providerRequests) {
        expect(request?.signal).toBeInstanceOf(AbortSignal)
      }
    },
  )

  it('sends Google the token to check', async () => {
    await send(EXCHANGE, 'google', { secret: SECRET })

    expect(providerRequests[0]?.method).toBe('POST')
    expect(String(providerRequests[0]?.body)).toBe('access_token=token')
  })

  it('checks GitHub tokens with the client ID and secret', async () => {
    await send(EXCHANGE, 'github', { secret: SECRET })

    const [request] = providerRequests
    expect(request?.method).toBe('POST')
    expect(new Headers(request?.headers).get('authorization')).toBe(
      `Basic ${Buffer.from('test-github-client:test-github-secret').toString('base64')}`,
    )
    expect(JSON.parse(String(request?.body))).toEqual({ access_token: 'token' })
  })

  it.each(PROVIDERS)(
    'gives no session for a %s token issued to another client',
    async (provider) => {
      const [url, answer] = OTHER_CLIENT_ANSWERS[provider]
      overrides[url] = answer

      await expectRefused(await send(EXCHANGE, provider, { secret: SECRET }), [
        url,
      ])
    },
  )

  it.each(PROVIDERS)(
    'gives no session for a %s token when its client is not set',
    async (provider) => {
      for (const id of [undefined, '']) {
        config.oauthClients[provider].id = id

        await expectRefused(await send(EXCHANGE, provider, { secret: SECRET }))
      }
    },
  )

  it('gives no session for a GitHub token when the client secret is not set', async () => {
    for (const secret of [undefined, '']) {
      config.oauthClients.github.secret = secret

      await expectRefused(await send(EXCHANGE, 'github', { secret: SECRET }))
    }
  })

  it('gives no session unless GitHub answers 200 for the client', async () => {
    const authorization = {
      app: { client_id: CLIENTS.github.id },
      user: GITHUB_USER,
    }
    const answers = [
      ...[201, 401, 404, 422, 500].map(
        (status) => () => Response.json(authorization, { status }),
      ),
      () => Response.json({ ...authorization, app: { client_id: 'other' } }),
      () => Response.json({ ...authorization, user: null }),
    ]
    for (const answer of answers) {
      providerCalls = []
      overrides[GITHUB_CHECK] = answer

      await expectRefused(await send(EXCHANGE, 'github', { secret: SECRET }), [
        GITHUB_CHECK,
      ])
    }
  })

  it('gives no session for a Discord token without the identify scope', async () => {
    overrides[DISCORD_AUTHORIZATION] = () =>
      Response.json({ application: { id: CLIENTS.discord.id } })

    await expectRefused(await send(EXCHANGE, 'discord', { secret: SECRET }), [
      DISCORD_AUTHORIZATION,
    ])
  })

  it('gives no session for a token Google does not know', async () => {
    overrides[GOOGLE_TOKENINFO] = () =>
      Response.json({ error: 'invalid_token' }, { status: 400 })

    await expectRefused(await send(EXCHANGE, 'google', { secret: SECRET }), [
      GOOGLE_TOKENINFO,
    ])
  })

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
