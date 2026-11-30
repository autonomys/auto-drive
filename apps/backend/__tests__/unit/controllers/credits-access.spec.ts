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
import { Account, UserRole } from '@auto-drive/models'
import { creditsController } from '../../../src/app/controllers/credits.js'
import { AccountsUseCases } from '../../../src/core/users/accounts.js'
import {
  CreditSummary,
  CreditsUseCases,
} from '../../../src/core/users/credits.js'
import { AuthManager } from '../../../src/infrastructure/services/auth/index.js'
import { config } from '../../../src/config.js'
import { createMockUser } from '../../utils/mocks.js'

// Who may reach the credits routes. Buying needs Google sign-in, but a
// partner's members read their account's credits whatever they signed in with.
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

  // Signs in a member who used GitHub, of a partner account or not.
  const signIn = (isPartner: boolean, role = UserRole.User) => {
    jest
      .spyOn(AuthManager, 'getUserFromAccessToken')
      .mockResolvedValue({ ...createMockUser(), oauthProvider: 'github', role })
    jest
      .spyOn(AccountsUseCases, 'getOrCreateAccount')
      .mockResolvedValue({ id: 'acc', isPartner } as Account)
  }

  beforeEach(() => {
    // Live for everyone who signed in with Google.
    flag.active = true
    flag.staffOnly = false
    jest.spyOn(CreditsUseCases, 'getSummary').mockResolvedValue(summary)
    jest.spyOn(CreditsUseCases, 'getBatches').mockResolvedValue([])
    jest.spyOn(CreditsUseCases, 'getExpiringBatches').mockResolvedValue([])
    jest.spyOn(CreditsUseCases, 'getEconomics').mockResolvedValue(
      {} as Awaited<ReturnType<typeof CreditsUseCases.getEconomics>>,
    )
  })

  afterEach(() => {
    Object.assign(flag, originalFlag)
    jest.restoreAllMocks()
  })

  const get = (path: string) =>
    fetch(`${baseUrl}/credits${path}`, {
      headers: {
        authorization: 'Bearer token',
        'x-auth-provider': 'custom-jwt',
      },
    })

  const ownCredits = ['/summary', '/batches', '/batches/expiring']

  it.each(ownCredits)(
    'lets a partner member who signed in without Google read %s',
    async (path) => {
      signIn(true)

      const response = await get(path)

      expect(response.status).toBe(200)
    },
  )

  it.each(ownCredits)(
    'lets a partner member read %s with buying switched off',
    async (path) => {
      flag.active = false
      signIn(true)

      expect((await get(path)).status).toBe(200)
    },
  )

  it.each(ownCredits)(
    'hides %s from other members who signed in without Google',
    async (path) => {
      signIn(false)

      expect((await get(path)).status).toBe(404)
    },
  )

  it('lets a Google user read their credits as before', async () => {
    jest
      .spyOn(AuthManager, 'getUserFromAccessToken')
      .mockResolvedValue(createMockUser())

    expect((await get('/summary')).status).toBe(200)
  })

  it('still needs the flag for the admin routes', async () => {
    signIn(true, UserRole.Admin)

    expect((await get('/economics')).status).toBe(404)
  })

  it('hides own credits from a request without credentials', async () => {
    const response = await fetch(`${baseUrl}/credits/summary`)

    expect(response.status).toBe(404)
  })
})
