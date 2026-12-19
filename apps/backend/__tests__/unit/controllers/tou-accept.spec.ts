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
import { TouAcceptance } from '@auto-drive/models'
import { touController } from '../../../src/app/controllers/tou.js'
import { TouUseCases } from '../../../src/core/tou.js'
import { AuthManager } from '../../../src/infrastructure/services/auth/index.js'
import { createMockUser } from '../../utils/mocks.js'

describe('POST /tou/accept', () => {
  let server: Server
  let baseUrl: string

  beforeAll(async () => {
    const app = express()
    app.use(express.json())
    app.use('/tou', touController)
    server = app.listen(0, '127.0.0.1')
    await new Promise((resolve) => server.once('listening', resolve))
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve))
  })

  let accept: jest.SpiedFunction<typeof TouUseCases.acceptCurrentVersion>

  beforeEach(() => {
    jest
      .spyOn(AuthManager, 'getUserFromAccessToken')
      .mockResolvedValue(createMockUser())
    accept = jest
      .spyOn(TouUseCases, 'acceptCurrentVersion')
      .mockResolvedValue(ok({} as TouAcceptance))
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  const acceptWith = (headers: Record<string, string>) =>
    fetch(`${baseUrl}/tou/accept`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer token',
        'x-auth-provider': 'apikey',
        ...headers,
      },
    })

  it('records the address nginx passes in X-Real-IP', async () => {
    const res = await acceptWith({
      'x-forwarded-for': '198.51.100.1, 203.0.113.7',
      'x-real-ip': '203.0.113.7',
    })

    expect(res.status).toBe(204)
    expect(accept).toHaveBeenCalledWith(expect.anything(), '203.0.113.7')
  })

  it('ignores X-Forwarded-For and falls back to the connection address', async () => {
    const res = await acceptWith({ 'x-forwarded-for': '198.51.100.1' })

    expect(res.status).toBe(204)
    expect(accept).toHaveBeenCalledWith(
      expect.anything(),
      expect.stringMatching(/127\.0\.0\.1$/),
    )
  })
})
