import {
  describe,
  it,
  expect,
  jest,
  beforeAll,
  afterAll,
  afterEach,
} from '@jest/globals'
import express from 'express'
import { AddressInfo } from 'net'
import { Server } from 'http'
import { ok } from 'neverthrow'
import { UserRole } from '@auto-drive/models'
import { objectController } from '../../../src/app/controllers/object.js'
import { accountController } from '../../../src/app/controllers/accounts.js'
import { ObjectUseCases } from '../../../src/core/index.js'
import { AccountsUseCases } from '../../../src/core/users/accounts.js'
import { AuthManager } from '../../../src/infrastructure/services/auth/index.js'
import { createMockUser } from '../../utils/mocks.js'

describe('Listing routes and paging values', () => {
  const admin = { ...createMockUser(), role: UserRole.Admin }

  let server: Server
  let baseUrl: string

  beforeAll(async () => {
    const app = express()
    app.use('/objects', objectController)
    app.use('/accounts', accountController)
    server = app.listen(0)
    await new Promise((resolve) => server.once('listening', resolve))
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve))
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  const status = async (path: string) => {
    jest.spyOn(AuthManager, 'getUserFromAccessToken').mockResolvedValue(admin)
    const response = await fetch(`${baseUrl}${path}`, {
      headers: { authorization: 'Bearer token', 'x-auth-provider': 'apikey' },
    })
    return response.status
  }

  const withQuery = (path: string, query: string) =>
    query ? `${path}${path.includes('?') ? '&' : '?'}${query}` : path

  const emptyPage = { rows: [], totalCount: 0 }

  it.each<[string, () => { mock: { calls: unknown[][] } }]>([
    [
      '/objects/roots?scope=global',
      () =>
        jest
          .spyOn(ObjectUseCases, 'getRootObjects')
          .mockResolvedValue(emptyPage),
    ],
    [
      '/objects/roots/shared',
      () =>
        jest
          .spyOn(ObjectUseCases, 'getSharedRoots')
          .mockResolvedValue(emptyPage),
    ],
    [
      '/objects/roots/deleted',
      () =>
        jest
          .spyOn(ObjectUseCases, 'getMarkedAsDeletedRoots')
          .mockResolvedValue(emptyPage),
    ],
    [
      '/objects/to-be-reviewed/list',
      () =>
        jest
          .spyOn(ObjectUseCases, 'getToBeReviewedList')
          .mockResolvedValue(ok([])),
    ],
  ])('pages %s by 1 to 500 rows', async (path, mockList) => {
    const list = mockList()

    for (const query of ['', 'limit=500&offset=1000']) {
      expect([query, await status(withQuery(path, query))]).toEqual([
        query,
        200,
      ])
    }
    expect(list.mock.calls.map((call) => call.slice(-2))).toEqual([
      [100, 0],
      [500, 1000],
    ])

    for (const query of [
      'limit=',
      'limit=0',
      'limit=501',
      'limit=1000000',
      'limit=-1',
      'limit=abc',
      'offset=-1',
      'offset=abc',
      'offset=99999999999999999999',
    ]) {
      expect([query, await status(withQuery(path, query))]).toEqual([
        query,
        400,
      ])
    }
    expect(list.mock.calls).toHaveLength(2)
  })

  it('returns 1 to 100 search results', async () => {
    const search = jest
      .spyOn(ObjectUseCases, 'searchByCIDOrName')
      .mockResolvedValue([])

    for (const query of ['', 'limit=100']) {
      expect(await status(withQuery('/objects/search?cid=x', query))).toBe(200)
    }
    expect(search.mock.calls.map((call) => call[1])).toEqual([5, 100])

    for (const query of ['limit=0', 'limit=101', 'limit=abc']) {
      expect([
        query,
        await status(withQuery('/objects/search?cid=x', query)),
      ]).toEqual([query, 400])
    }
    expect(search).toHaveBeenCalledTimes(2)
  })

  it('ranks 1 to 1000 accounts', async () => {
    const ranking = jest
      .spyOn(AccountsUseCases, 'getTopAccounts')
      .mockResolvedValue(ok([]))

    for (const query of ['', 'limit=1000']) {
      expect(await status(withQuery('/accounts/ranking', query))).toBe(200)
    }
    expect(ranking.mock.calls.map(([, { limit }]) => limit)).toEqual([10, 1000])

    for (const query of ['limit=0', 'limit=1001', 'limit=abc']) {
      expect([
        query,
        await status(withQuery('/accounts/ranking', query)),
      ]).toEqual([query, 400])
    }
    expect(ranking).toHaveBeenCalledTimes(2)
  })
})
