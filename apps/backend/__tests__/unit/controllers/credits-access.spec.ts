import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from '@jest/globals'
import express from 'express'
import { AddressInfo } from 'net'
import { Server } from 'http'
import { ok } from 'neverthrow'
import {
  OrganizationRole,
  UserRole,
  UserWithOrganization,
} from '@auto-drive/models'
import { creditsController } from '../../../src/app/controllers/credits.js'
import {
  CreditSummary,
  CreditsUseCases,
} from '../../../src/core/users/credits.js'
import { AuthManager } from '../../../src/infrastructure/services/auth/index.js'
import { config } from '../../../src/config.js'
import { createMockUser } from '../../utils/mocks.js'

// The credits routes are not behind the buyCredits flag, which gates buying.
// Anyone signed in reads their own credits, and the admin routes check the
// admin role.
describe('Credits route access', () => {
  let server: Server
  let baseUrl: string
  const flag = config.featureFlags.flags.buyCredits
  const originalFlag = { ...flag }

  beforeAll(async () => {
    const app = express()
    app.use(express.json())
    app.use('/credits', creditsController)
    server = app.listen(0)
    await new Promise((resolve) => server.once('listening', resolve))
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve))
  })

  const summary: CreditSummary = {
    uploadBytesRemaining: 0n,
    freeUploadBytesRemaining: 5n,
    totalPurchasedBytesOriginal: 0n,
    downloadBytesRemaining: 0n,
    nextExpiryDate: null,
    batchCount: 0,
    canPurchase: true,
    maxPurchasableBytes: 10n,
    googleVerified: false,
    expiryDays: 365,
  }

  const signIn = (user: Partial<UserWithOrganization> = {}) =>
    jest
      .spyOn(AuthManager, 'getUserFromAccessToken')
      .mockResolvedValue({ ...createMockUser(), ...user })

  beforeEach(() => {
    // Buying switched off for everyone.
    flag.active = false
    flag.staffOnly = false
    jest.spyOn(CreditsUseCases, 'getSummary').mockResolvedValue(summary)
    jest.spyOn(CreditsUseCases, 'getBatches').mockResolvedValue([])
    jest.spyOn(CreditsUseCases, 'getExpiringBatches').mockResolvedValue([])
  })

  afterEach(() => {
    Object.assign(flag, originalFlag)
    jest.restoreAllMocks()
  })

  const get = (path: string, method = 'GET') =>
    fetch(`${baseUrl}/credits${path}`, {
      method,
      headers: {
        authorization: 'Bearer token',
        'x-auth-provider': 'custom-jwt',
      },
    })

  const ownCredits = ['/summary', '/batches', '/batches/expiring']

  it.each(ownCredits)(
    'lets a user who signed in without Google read %s',
    async (path) => {
      signIn({ oauthProvider: 'github' })

      expect((await get(path)).status).toBe(200)
    },
  )

  it.each(ownCredits)(
    'lets a Google user read %s with buying switched off',
    async (path) => {
      signIn()

      expect((await get(path)).status).toBe(200)
    },
  )

  it('lets an admin who signed in without Google use the admin routes', async () => {
    signIn({ oauthProvider: 'github', role: UserRole.Admin })
    jest.spyOn(CreditsUseCases, 'getEconomics').mockResolvedValue(
      ok({
        totalExpiringWithin30Days: 0,
        totalExpiringUploadBytes: 0n,
        totalExpiringDownloadBytes: 0n,
      }),
    )

    expect((await get('/economics')).status).toBe(200)
  })

  it.each([
    ['GET', '/economics'],
    ['GET', '/batches/all'],
    ['GET', '/batches/user/some-user'],
    ['GET', '/batches/account/some-account'],
    ['POST', '/batches/refund'],
    ['POST', '/batches/some-batch/refund'],
  ])('refuses %s %s to other users', async (method, path) => {
    signIn()

    expect((await get(path, method)).status).toBe(403)
  })

  it.each([
    [
      'partner end users',
      { organizationRole: OrganizationRole.PartnerEndUser },
    ],
    ['keys limited to scopes', { apiKeyScopes: ['files'] }],
  ] as [string, Partial<UserWithOrganization>][])(
    'refuses %s',
    async (_, user) => {
      signIn(user)

      expect((await get('/summary')).status).toBe(403)
    },
  )

  it('refuses a request without credentials', async () => {
    const response = await fetch(`${baseUrl}/credits/summary`)

    expect(response.status).toBe(401)
  })
})
