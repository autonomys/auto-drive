import {
  describe,
  it,
  expect,
  jest,
  beforeAll,
  afterAll,
  beforeEach,
  afterEach,
} from '@jest/globals'
import express from 'express'
import { AddressInfo } from 'net'
import { Server } from 'http'
import { ok } from 'neverthrow'
import { IntentMispaymentReason, UserRole } from '@auto-drive/models'
import { intentsController } from '../../../src/app/controllers/intents.js'
import { IntentsUseCases } from '../../../src/core/users/intents.js'
import { AuthManager } from '../../../src/infrastructure/services/auth/index.js'
import { createMockUser } from '../../utils/mocks.js'

describe('GET /intents/mispayments', () => {
  let server: Server
  let baseUrl: string

  beforeAll(async () => {
    const app = express()
    app.use('/intents', intentsController)
    server = app.listen(0, '127.0.0.1')
    await new Promise((resolve) => server.once('listening', resolve))
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve))
  })

  let getMispayments: jest.SpiedFunction<typeof IntentsUseCases.getMispayments>

  beforeEach(() => {
    jest
      .spyOn(AuthManager, 'getUserFromAccessToken')
      .mockResolvedValue({ ...createMockUser(), role: UserRole.Admin })
    getMispayments = jest
      .spyOn(IntentsUseCases, 'getMispayments')
      .mockResolvedValue(ok([]))
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  const list = (query = '') =>
    fetch(`${baseUrl}/intents/mispayments${query}`, {
      headers: { authorization: 'Bearer token', 'x-auth-provider': 'apikey' },
    })

  it('lists the newest 200 of every reason by default', async () => {
    const res = await list()

    expect(res.status).toBe(200)
    expect(getMispayments).toHaveBeenCalledWith(expect.anything(), {
      limit: 200,
      offset: 0,
    })
  })

  it('passes paging and a reason through', async () => {
    const res = await list('?limit=50&offset=100&reason=intent_expired')

    expect(res.status).toBe(200)
    expect(getMispayments).toHaveBeenCalledWith(expect.anything(), {
      limit: 50,
      offset: 100,
      reason: IntentMispaymentReason.INTENT_EXPIRED,
    })
  })

  it.each([
    '?limit=0',
    '?limit=201',
    '?offset=-1',
    '?offset=10000000000000000000',
    '?reason=other',
  ])('refuses %s', async (query) => {
    const res = await list(query)

    expect(res.status).toBe(400)
    expect(getMispayments).not.toHaveBeenCalled()
  })
})
