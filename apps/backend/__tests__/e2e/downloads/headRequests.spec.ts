import { jest } from '@jest/globals'
import { randomBytes } from 'crypto'
import type { AddressInfo } from 'net'
import type { Server } from 'http'
import { Express } from 'express'
import { dbMigration } from '../../utils/dbMigrate.js'
import {
  createMockUser,
  mockRabbitPublish,
  unmockMethods,
} from '../../utils/mocks.js'
import { uploadFile } from '../../utils/uploads.js'
import { AccountsUseCases, ObjectUseCases } from '../../../src/core/index.js'
import { createDownloadApp } from '../../../src/app/apis/downloadApp.js'
import { createFrontendApp } from '../../../src/app/apis/frontendApp.js'
import { AuthManager } from '../../../src/infrastructure/services/auth/index.js'
import { downloadService } from '../../../src/infrastructure/services/download/index.js'
import { getDatabase } from '../../../src/infrastructure/drivers/pg.js'

jest.setTimeout(120_000)

describe('HEAD requests on downloads', () => {
  const user = createMockUser()
  const data = randomBytes(64 * 1024)
  const servers: Server[] = []
  let accountId: string
  let cid: string
  let downloads: string
  let objects: string

  const listen = (app: Express) =>
    new Promise<string>((resolve) => {
      const server = app.listen(0, '127.0.0.1', () =>
        resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`),
      )
      servers.push(server)
    })

  const charged = async () => {
    const db = await getDatabase()
    const { rows } = await db.query<{ size: string }>(
      `SELECT size::text FROM interactions
       WHERE account_id = $1 AND type = 'download' ORDER BY created_at`,
      [accountId],
    )
    return rows.map((row) => Number(row.size))
  }

  // Everything but the framing, which differs between a body and none.
  const headersOf = (response: Response) =>
    Object.fromEntries(
      [...response.headers].filter(
        ([name]) =>
          !['date', 'connection', 'keep-alive', 'transfer-encoding'].includes(
            name,
          ),
      ),
    )

  const asUser = { authorization: 'Bearer test', 'x-auth-provider': 'google' }

  beforeAll(async () => {
    await dbMigration.up()
    mockRabbitPublish()
    accountId = (await AccountsUseCases.getOrCreateAccount(user)).id
    cid = await uploadFile(user, 'data.bin', data, 'application/octet-stream')
    downloads = await listen(createDownloadApp())
    objects = await listen(createFrontendApp())
  })

  beforeEach(() => {
    jest.spyOn(AuthManager, 'getUserFromAccessToken').mockResolvedValue(user)
    jest.spyOn(AuthManager, 'getUserFromPublicId').mockResolvedValue(user)
  })

  afterEach(async () => {
    jest.restoreAllMocks()
    mockRabbitPublish()
    const db = await getDatabase()
    await db.query('DELETE FROM interactions WHERE account_id = $1', [
      accountId,
    ])
  })

  afterAll(async () => {
    await Promise.all(
      servers.map((server) => new Promise((resolve) => server.close(resolve))),
    )
    unmockMethods()
    await dbMigration.down()
  })

  it.each([
    ['the whole file', {}, 200, data.length],
    ['a range', { range: 'bytes=100-199' }, 206, 100],
  ])(
    'answers HEAD on /downloads/:cid for %s with the headers of GET alone',
    async (_, range, status, size) => {
      const fetched = jest.spyOn(downloadService, 'download')
      const url = `${downloads}/downloads/${cid}`
      const headers = { ...asUser, ...range }

      const head = await fetch(url, { method: 'HEAD', headers })
      expect(head.status).toBe(status)
      expect(await head.text()).toBe('')
      expect(fetched).not.toHaveBeenCalled()
      expect(await charged()).toEqual([])

      const get = await fetch(url, { headers })
      expect(get.status).toBe(status)
      expect((await get.arrayBuffer()).byteLength).toBe(size)
      expect(fetched).toHaveBeenCalledTimes(1)
      expect(await charged()).toEqual([size])

      expect(headersOf(head)).toEqual(headersOf(get))
      expect(head.headers.get('content-length')).toBe(String(size))
    },
  )

  it('answers HEAD on a public link without charging its publisher', async () => {
    const fetched = jest.spyOn(downloadService, 'download')
    const { id } = await ObjectUseCases.publishObject(user, cid)
    const url = `${objects}/objects/${id}/public`

    const head = await fetch(url, { method: 'HEAD' })
    expect(head.status).toBe(200)
    expect(fetched).not.toHaveBeenCalled()
    expect(await charged()).toEqual([])

    const get = await fetch(url)
    expect(get.status).toBe(200)
    expect((await get.arrayBuffer()).byteLength).toBe(data.length)
    expect(await charged()).toEqual([data.length])

    expect(headersOf(head)).toEqual(headersOf(get))
  })
})
