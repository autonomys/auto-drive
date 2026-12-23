import { jest } from '@jest/globals'
import express from 'express'
import { Server } from 'http'
import { AddressInfo } from 'net'
import jwt from 'jsonwebtoken'
import { v4 } from 'uuid'
import { CustomAccessTokenPayload } from '@auto-drive/models'
import { config } from '../src/config.js'
import { closeDatabase, getDatabase } from '../src/drivers/pg.js'
import { jwtTokenRegistry } from '../src/repositories/jwt.js'
import { AuthManager } from '../src/services/authManager/index.js'
import { UsersUseCases } from '../src/useCases/index.js'
import { userController } from '../src/controllers/user.js'
import { dbMigration } from './utils/dbMigrate.js'
import { createUnonboardedUser } from './utils/mocks.js'

describe('Session exchange', () => {
  let server: Server
  let baseUrl: string

  beforeAll(async () => {
    await getDatabase()
    await dbMigration.up()
    const app = express()
    app.use(express.json())
    app.use('/users', userController)
    server = app.listen(0, '127.0.0.1')
    await new Promise((resolve) => server.once('listening', resolve))
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  afterAll(async () => {
    jest.restoreAllMocks()
    await new Promise((resolve) => server.close(resolve))
    await closeDatabase()
    await dbMigration.down()
  })

  const exchange = (provider: string, token: string) =>
    fetch(`${baseUrl}/users/@me/accessToken`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'x-auth-provider': provider,
        'x-session-exchange-secret': config.sessionExchangeSecret!,
      },
    })

  const me = (accessToken: string) =>
    fetch(`${baseUrl}/users/@me`, {
      headers: {
        authorization: `Bearer ${accessToken}`,
        'x-auth-provider': 'custom-jwt',
      },
    })

  const refresh = (refreshToken: string) =>
    fetch(`${baseUrl}/users/@me/refreshToken`, {
      method: 'POST',
      headers: { cookie: `refreshToken=${refreshToken};` },
    })

  const invalidate = (token: string) =>
    fetch(`${baseUrl}/users/@me/invalidateToken`, {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token }),
    })

  // The same token, signed by this service, that expired a minute ago.
  const expired = (token: string) =>
    jwt.sign(
      {
        ...(jwt.decode(token) as jwt.JwtPayload),
        exp: Math.floor(Date.now() / 1000) - 60,
      },
      Buffer.from(config.jwtSecret, 'base64').toString('utf-8'),
      { algorithm: config.jwtSecretAlgorithm as jwt.Algorithm },
    )

  const refreshCookie = (response: Response) =>
    response.headers.get('set-cookie')?.match(/refreshToken=([^;]+)/)?.[1]

  const registeredSessions = async (): Promise<number> => {
    const db = await getDatabase()
    const { rows } = await db.query(
      'SELECT COUNT(*)::int AS count FROM users.jwt_token_registry',
    )
    return rows[0].count
  }

  // Only the provider's check of the proof is replaced.
  const signIn = async (provider: string, oauthUserId: string) => {
    jest
      .spyOn(AuthManager, 'getUserFromAccessToken')
      .mockResolvedValueOnce({ provider, id: oauthUserId })
    const response = await exchange(provider, 'sign-in-proof')
    const { accessToken } = await response.json()

    return { response, accessToken, refreshToken: refreshCookie(response) }
  }

  const signInAsMember = async () => {
    const user = await UsersUseCases.onboardUser(createUnonboardedUser())
    if (!user) throw new Error('Failed to onboard user')

    const session = await signIn(user.oauthProvider, user.oauthUserId)
    if (!session.refreshToken) throw new Error('No refresh token')
    return { ...session, refreshToken: session.refreshToken, user }
  }

  it.each(['google', 'discord', 'github', 'web3-wallet'])(
    'gives a session for a %s sign-in',
    async (provider) => {
      const oauthUserId = v4()
      const sessionsBefore = await registeredSessions()

      const { response, accessToken, refreshToken } = await signIn(
        provider,
        oauthUserId,
      )

      expect(response.status).toBe(200)
      expect(jwt.decode(accessToken)).toMatchObject({
        oauthProvider: provider,
        oauthUserId,
        isRefreshToken: false,
      })
      expect(refreshToken).toBeDefined()
      expect(await registeredSessions()).toBe(sessionsBefore + 1)
    },
  )

  it('gives no session for a session token', async () => {
    const { accessToken, refreshToken } = await signInAsMember()
    const sessionsBefore = await registeredSessions()

    const response = await exchange('custom-jwt', accessToken)

    expect(response.status).toBe(403)
    expect(await response.json()).toEqual({
      error: 'Not available to session tokens',
    })
    expect(response.headers.get('set-cookie')).toBeNull()
    expect((await exchange('custom-jwt', refreshToken)).status).toBe(401)
    expect(await registeredSessions()).toBe(sessionsBefore)
  })

  it('keeps a session refreshing until it is invalidated', async () => {
    const { accessToken, refreshToken, user } = await signInAsMember()

    const asMember = await me(accessToken)
    expect(asMember.status).toBe(200)
    expect(await asMember.json()).toMatchObject({ publicId: user.publicId })

    const refreshed = await refresh(refreshToken)
    expect(refreshed.status).toBe(200)
    const { accessToken: refreshedToken } = await refreshed.json()
    const decoded = jwt.decode(refreshedToken) as CustomAccessTokenPayload
    expect(decoded.refreshTokenId).toBe(
      (jwt.decode(accessToken) as CustomAccessTokenPayload).refreshTokenId,
    )
    expect((await me(refreshedToken)).status).toBe(200)

    expect((await invalidate(refreshToken)).status).toBe(200)
    expect((await refresh(refreshToken)).status).toBe(401)
    expect((await me(accessToken)).status).toBe(401)
    expect((await me(refreshedToken)).status).toBe(401)
  })

  it('refuses an expired or malformed token without ending the session', async () => {
    const { refreshToken } = await signInAsMember()

    for (const token of [
      expired(refreshToken),
      'not-a-token',
      // The header says JWT but the payload isn't JSON.
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.YWJj.sig',
    ]) {
      const refreshed = await refresh(token)
      expect(refreshed.status).toBe(401)
      expect(await refreshed.json()).toEqual({ error: 'Unauthorized' })

      const invalidated = await invalidate(token)
      expect(invalidated.status).toBe(400)
      expect(await invalidated.json()).toEqual({ error: 'Invalid token' })
    }
    expect((await refresh(refreshToken)).status).toBe(200)
  })

  it('answers 500 when the session store fails', async () => {
    const { refreshToken } = await signInAsMember()
    const failure = new Error('connection terminated')

    jest
      .spyOn(jwtTokenRegistry, 'addTokenToRegistry')
      .mockRejectedValueOnce(failure)
    const { response } = await signIn('google', v4())
    expect(response.status).toBe(500)

    jest
      .spyOn(jwtTokenRegistry, 'isPresentOnRegistry')
      .mockRejectedValueOnce(failure)
    expect((await refresh(refreshToken)).status).toBe(500)

    jest
      .spyOn(jwtTokenRegistry, 'removeTokenFromRegistry')
      .mockRejectedValueOnce(failure)
    expect((await invalidate(refreshToken)).status).toBe(500)
    expect((await refresh(refreshToken)).status).toBe(200)
  })

  it('leaves no session behind when a sign-in fails', async () => {
    const user = await UsersUseCases.onboardUser(createUnonboardedUser())
    if (!user) throw new Error('Failed to onboard user')
    const sessionsBefore = await registeredSessions()
    jest
      .spyOn(UsersUseCases, 'getUserWithOrganization')
      .mockRejectedValueOnce(new Error('connection terminated'))

    const { response } = await signIn(user.oauthProvider, user.oauthUserId)

    expect(response.status).toBe(500)
    expect(response.headers.get('set-cookie')).toBeNull()
    expect(await registeredSessions()).toBe(sessionsBefore)
  })

  it('leaves no session behind when the refresh token cannot be signed', async () => {
    const user = await UsersUseCases.onboardUser(createUnonboardedUser())
    if (!user) throw new Error('Failed to onboard user')
    const sessionsBefore = await registeredSessions()
    // The access token is signed first.
    const sign = jwt.sign
    jest
      .spyOn(jwt, 'sign')
      .mockImplementationOnce(sign)
      .mockImplementationOnce(() => {
        throw new Error('signing failed')
      })

    const { response } = await signIn(user.oauthProvider, user.oauthUserId)

    expect(response.status).toBe(500)
    expect(response.headers.get('set-cookie')).toBeNull()
    expect(await registeredSessions()).toBe(sessionsBefore)
  })
})
