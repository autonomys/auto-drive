import {
  jest,
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  beforeEach,
} from '@jest/globals'
import http from 'http'
import { ok } from 'neverthrow'
import { UserRole, type UserWithOrganization } from '@auto-drive/models'
import { createFrontendApp } from '../../../src/app/apis/frontendApp.js'
import { config } from '../../../src/config.js'
import { AuthManager } from '../../../src/infrastructure/services/auth/index.js'
import { IntentsUseCases } from '../../../src/core/users/intents.js'

describe('intents admin reconciliation routes outside buyCredits (#1015)', () => {
  const admin = {
    id: 'u-admin',
    publicId: 'admin-1',
    oauthProvider: 'google',
    oauthUsername: 'admin@example.test',
    role: UserRole.Admin,
    organizationId: 'org-1',
  } as unknown as UserWithOrganization

  const githubAdmin = {
    ...admin,
    id: 'u-gh-admin',
    publicId: 'gh-admin-1',
    oauthProvider: 'github',
    oauthUsername: 'gh-admin',
  } as unknown as UserWithOrganization

  const buyer = {
    ...admin,
    id: 'u-buyer',
    publicId: 'buyer-1',
    oauthUsername: 'buyer@example.test',
    role: UserRole.User,
  } as unknown as UserWithOrganization

  const buyCredits = config.featureFlags.flags.buyCredits
  const flagDefaults = { ...buyCredits }
  const staffDomains = [...config.featureFlags.staffDomains]
  const allowlist = [...config.featureFlags.allowlistedUsernames]

  let server: http.Server
  let base: string

  beforeAll(async () => {
    const app = createFrontendApp()
    server = http.createServer(app)
    await new Promise<void>((resolve) => server.listen(0, resolve))
    const addr = server.address() as { port: number }
    base = `http://127.0.0.1:${addr.port}`
  })

  afterAll(async () => {
    Object.assign(buyCredits, flagDefaults)
    config.featureFlags.staffDomains = staffDomains
    config.featureFlags.allowlistedUsernames = allowlist
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })

  beforeEach(() => {
    jest.restoreAllMocks()
    config.featureFlags.staffDomains = []
    config.featureFlags.allowlistedUsernames = []
    buyCredits.active = false
    buyCredits.staffOnly = false

    jest
      .spyOn(AuthManager, 'getUserFromAccessToken')
      .mockImplementation(async (_provider, token) => {
        if (token === 'admin') return admin
        if (token === 'gh-admin') return githubAdmin
        return buyer
      })
  })

  const headersFor = (
    token: string | null,
    provider = 'google',
  ): Record<string, string> =>
    token
      ? { Authorization: `Bearer ${token}`, 'X-Auth-Provider': provider }
      : {}

  it('keeps buyer routes gated by buyCredits (404) while admin reconciliation routes remain accessible when buying is off', async () => {
    const intentId = `0x${'a'.repeat(64)}`

    // Buyer routes gated by buyCredits
    expect(
      (
        await fetch(`${base}/intents`, {
          method: 'POST',
          headers: {
            ...headersFor('buyer'),
            'Content-Type': 'application/json',
          },
          body: '{}',
        })
      ).status,
    ).toBe(404)
    expect(
      (
        await fetch(`${base}/intents/${intentId}`, {
          headers: headersFor('buyer'),
        })
      ).status,
    ).toBe(404)
    expect(
      (
        await fetch(`${base}/intents/${intentId}/watch`, {
          method: 'POST',
          headers: {
            ...headersFor('buyer'),
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ txHash: `0x${'b'.repeat(64)}` }),
        })
      ).status,
    ).toBe(404)

    // Unauthenticated -> 401; non-admin -> 403
    expect((await fetch(`${base}/intents/over-cap`)).status).toBe(401)
    expect((await fetch(`${base}/intents/mispayments`)).status).toBe(401)
    expect(
      (await fetch(`${base}/intents/${intentId}/reprocess`, { method: 'POST' }))
        .status,
    ).toBe(401)

    expect(
      (
        await fetch(`${base}/intents/over-cap`, {
          headers: headersFor('buyer'),
        })
      ).status,
    ).toBe(403)
    expect(
      (
        await fetch(`${base}/intents/mispayments`, {
          headers: headersFor('buyer'),
        })
      ).status,
    ).toBe(403)
    expect(
      (
        await fetch(`${base}/intents/${intentId}/reprocess`, {
          method: 'POST',
          headers: headersFor('buyer'),
        })
      ).status,
    ).toBe(403)

    // Admin reconciliation routes succeed even with buyCredits off
    jest.spyOn(IntentsUseCases, 'getOverCapIntents').mockResolvedValue(ok([]))
    jest.spyOn(IntentsUseCases, 'getMispayments').mockResolvedValue(ok([]))
    jest
      .spyOn(IntentsUseCases, 'reprocessOverCapIntent')
      .mockResolvedValue(ok(undefined))

    expect(
      (
        await fetch(`${base}/intents/over-cap`, {
          headers: headersFor('admin'),
        })
      ).status,
    ).toBe(200)
    expect(
      (
        await fetch(`${base}/intents/mispayments`, {
          headers: headersFor('admin'),
        })
      ).status,
    ).toBe(200)
    expect(
      (
        await fetch(`${base}/intents/${intentId}/reprocess`, {
          method: 'POST',
          headers: headersFor('admin'),
        })
      ).status,
    ).toBe(204)
  })

  it('allows non-Google admins on reconciliation routes when buyCredits is active', async () => {
    buyCredits.active = true
    const intentId = `0x${'b'.repeat(64)}`

    jest.spyOn(IntentsUseCases, 'getOverCapIntents').mockResolvedValue(ok([]))
    jest.spyOn(IntentsUseCases, 'getMispayments').mockResolvedValue(ok([]))
    jest
      .spyOn(IntentsUseCases, 'reprocessOverCapIntent')
      .mockResolvedValue(ok(undefined))

    expect(
      (
        await fetch(`${base}/intents/over-cap`, {
          headers: headersFor('gh-admin', 'github'),
        })
      ).status,
    ).toBe(200)
    expect(
      (
        await fetch(`${base}/intents/mispayments`, {
          headers: headersFor('gh-admin', 'github'),
        })
      ).status,
    ).toBe(200)
    expect(
      (
        await fetch(`${base}/intents/${intentId}/reprocess`, {
          method: 'POST',
          headers: headersFor('gh-admin', 'github'),
        })
      ).status,
    ).toBe(204)
  })
})
