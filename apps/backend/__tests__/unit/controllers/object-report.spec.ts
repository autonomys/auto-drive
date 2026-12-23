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
import { objectController } from '../../../src/app/controllers/object.js'
import { ObjectUseCases } from '../../../src/core/index.js'
import { AuthManager } from '../../../src/infrastructure/services/auth/index.js'
import { createMockUser } from '../../utils/mocks.js'

describe('POST /objects/:cid/report', () => {
  const cid = 'bafkreiobject'
  const credentials = {
    authorization: 'Bearer token',
    'x-auth-provider': 'apikey',
  }

  let server: Server
  let baseUrl: string
  let reportObject: jest.SpiedFunction<typeof ObjectUseCases.reportObject>

  beforeAll(async () => {
    const app = express()
    app.use('/objects', objectController)
    server = app.listen(0, '127.0.0.1')
    await new Promise((resolve) => server.once('listening', resolve))
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve))
  })

  beforeEach(() => {
    reportObject = jest
      .spyOn(ObjectUseCases, 'reportObject')
      .mockResolvedValue()
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  const report = (headers: Record<string, string> = {}) =>
    fetch(`${baseUrl}/objects/${cid}/report`, { method: 'POST', headers })

  it('takes a report without credentials as signed out', async () => {
    const response = await report()

    expect(response.status).toBe(204)
    expect(reportObject).toHaveBeenCalledWith(cid, null)
  })

  it('passes the signed-in reporter on', async () => {
    const user = createMockUser()
    jest.spyOn(AuthManager, 'getUserFromAccessToken').mockResolvedValue(user)

    const response = await report(credentials)

    expect(response.status).toBe(204)
    expect(reportObject).toHaveBeenCalledWith(cid, user)
  })

  it('takes a report with a rejected token as signed out', async () => {
    jest
      .spyOn(AuthManager, 'getUserFromAccessToken')
      .mockRejectedValue(new Error('Invalid token'))

    const response = await report(credentials)

    expect(response.status).toBe(204)
    expect(reportObject).toHaveBeenCalledWith(cid, null)
  })
})
