import { once } from 'events'
import { AddressInfo } from 'net'
import { Server } from 'http'
import { jest } from '@jest/globals'
import { UserWithOrganization } from '@auto-drive/models'
import { createDownloadApp } from '../../../src/app/apis/downloadApp.js'
import { createFrontendApp } from '../../../src/app/apis/frontendApp.js'
import { ObjectUseCases } from '../../../src/core/index.js'
import { DownloadUseCase } from '../../../src/core/downloads/index.js'
import {
  metadataRepository,
  ownershipRepository,
} from '../../../src/infrastructure/repositories/index.js'
import { AuthManager } from '../../../src/infrastructure/services/auth/index.js'
import { config } from '../../../src/config.js'
import { dbMigration } from '../../utils/dbMigrate.js'
import {
  createMockUser,
  mockRabbitPublish,
  unmockMethods,
} from '../../utils/mocks.js'
import { uploadFile, uploadFolder } from '../../utils/uploads.js'

const urlOf = (server: Server) =>
  `http://127.0.0.1:${(server.address() as AddressInfo).port}`

describe('A file uploaded by two users', () => {
  let first: UserWithOrganization
  let second: UserWithOrganization
  let servers: Server[]
  let api: string
  let downloads: string

  const postAs = (user: UserWithOrganization, path: string, body?: unknown) =>
    fetch(`${api}${path}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${user.publicId}`,
        'x-auth-provider': 'google',
        'Content-Type': 'application/json',
      },
      body: body ? JSON.stringify(body) : undefined,
    })

  const ownership = async (cid: string, user: UserWithOrganization) => {
    const rows = await ownershipRepository.getAllOwnerships(cid)
    const row = rows.find((r) => r.oauth_user_id === user.oauthUserId)
    return row && { owner: row.is_admin, inTrash: !!row.marked_as_deleted }
  }

  const ownedRoots = async (user: UserWithOrganization) =>
    (
      await ObjectUseCases.getRootObjects({ scope: 'user', user }, 100, 0)
    ).rows.map((r) => r.headCid)

  const storedTypes = async (cid: string) => {
    const rows = await metadataRepository.getAllMetadata()
    return rows
      .filter((r) => r.head_cid === cid)
      .map((r) => r.metadata.type === 'file' && r.metadata.mimeType)
  }

  beforeAll(async () => {
    jest.replaceProperty(config.params, 'optionalAuth', true)
    mockRabbitPublish()
    jest.spyOn(ObjectUseCases, 'syncingIsObjectBanned').mockResolvedValue(false)
    await dbMigration.up()
    servers = [createFrontendApp(), createDownloadApp()].map((app) =>
      app.listen(0, '127.0.0.1'),
    )
    await Promise.all(servers.map((server) => once(server, 'listening')))
    ;[api, downloads] = servers.map(urlOf)
  })

  afterAll(async () => {
    await Promise.all(
      servers.map((server) => new Promise((resolve) => server.close(resolve))),
    )
    unmockMethods()
    await dbMigration.down()
  })

  beforeEach(() => {
    first = createMockUser()
    second = createMockUser()
    const byPublicId = async (publicId: string) => {
      const user = [first, second].find((u) => u.publicId === publicId)
      if (!user) throw new Error('Failed to fetch user')
      return user
    }
    jest
      .spyOn(AuthManager, 'getUserFromAccessToken')
      .mockImplementation((_provider, token) => byPublicId(token))
    jest
      .spyOn(AuthManager, 'getUserFromPublicId')
      .mockClear()
      .mockImplementation(byPublicId)
  })

  describe('sharing', () => {
    it('leaves an owner it is shared with an owner', async () => {
      const cid = await uploadFile(first, 'report.txt', 'shared', 'text/plain')
      expect(
        await uploadFile(second, 'report.txt', 'shared', 'text/plain'),
      ).toBe(cid)

      const share = await postAs(second, `/objects/${cid}/share`, {
        publicId: first.publicId,
      })

      expect(share.status).toBe(200)
      expect(await ownership(cid, first)).toEqual({
        owner: true,
        inTrash: false,
      })

      expect((await postAs(second, `/objects/${cid}/delete`)).status).toBe(200)

      expect(await ObjectUseCases.isObjectDeleted(cid)).toBe(false)
      expect(await ownedRoots(first)).toEqual([cid])
      const anonymous = await DownloadUseCase.downloadObjectByAnonymous(cid)
      expect(anonymous.isOk()).toBe(true)
      const owner = await DownloadUseCase.downloadObjectByUser(first, cid)
      expect(owner.isOk()).toBe(true)
    })

    it('leaves the file in the Trash of an owner who removed it', async () => {
      const cid = await uploadFile(first, 'old.txt', 'removed', 'text/plain')
      await uploadFile(second, 'old.txt', 'removed', 'text/plain')
      await ObjectUseCases.markAsDeleted(first, cid)

      const share = await postAs(second, `/objects/${cid}/share`, {
        publicId: first.publicId,
      })

      expect(share.status).toBe(200)
      expect(await ownership(cid, first)).toEqual({
        owner: true,
        inTrash: true,
      })
    })

    it('shares again with a viewer who removed it', async () => {
      const cid = await uploadFile(first, 'again.txt', 'again', 'text/plain')
      const share = () =>
        postAs(first, `/objects/${cid}/share`, { publicId: second.publicId })
      await share()
      await ObjectUseCases.markAsDeleted(second, cid)

      expect((await share()).status).toBe(200)

      expect(await ownership(cid, second)).toEqual({
        owner: false,
        inTrash: false,
      })
    })

    it('is refused with yourself', async () => {
      const cid = await uploadFile(first, 'mine.txt', 'mine', 'text/plain')

      const share = await postAs(first, `/objects/${cid}/share`, {
        publicId: first.publicId,
      })

      expect(share.status).toBe(400)
      expect(await ownership(cid, first)).toEqual({
        owner: true,
        inTrash: false,
      })
    })

    it.each([undefined, '', 'someone', 5, ['a'], { id: 'a' }])(
      'is refused with a publicId that is not a UUID: %j',
      async (publicId) => {
        const cid = await uploadFile(first, 'id.txt', 'id', 'text/plain')

        const share = await postAs(first, `/objects/${cid}/share`, { publicId })

        expect(share.status).toBe(400)
        expect(AuthManager.getUserFromPublicId).not.toHaveBeenCalled()
      },
    )
  })

  describe('stored metadata', () => {
    const describeDownload = async (cid: string) => {
      const response = await fetch(`${downloads}/downloads/${cid}`)
      await response.arrayBuffer()
      return {
        status: response.status,
        type: response.headers.get('content-type'),
        disposition: response.headers.get('content-disposition'),
        length: response.headers.get('content-length'),
      }
    }

    it('and download headers stay those of the first upload', async () => {
      const cid = await uploadFile(first, 'data.txt', 'a,b,c', 'text/csv')
      const metadata = await metadataRepository.getMetadata(cid)
      const headers = await describeDownload(cid)
      expect(headers).toMatchObject({
        status: 200,
        type: 'text/csv; charset=utf-8',
      })

      expect(await uploadFile(second, 'data.txt', 'a,b,c', 'image/png')).toBe(
        cid,
      )

      expect(await metadataRepository.getMetadata(cid)).toEqual(metadata)
      expect(await describeDownload(cid)).toEqual(headers)
    })

    it('is kept when every owner had removed the file', async () => {
      const cid = await uploadFile(first, 'gone.txt', 'gone', 'text/csv')
      await ObjectUseCases.markAsDeleted(first, cid)

      await uploadFile(second, 'gone.txt', 'gone', 'image/png')

      expect(await storedTypes(cid)).toEqual(['text/csv'])
      expect(await ObjectUseCases.isObjectDeleted(cid)).toBe(false)
      expect(await ownership(cid, first)).toEqual({
        owner: true,
        inTrash: true,
      })
    })

    it('is the same for a file in a folder and on its own', async () => {
      const { folderCid, childCids } = await uploadFolder(first, 'docs', [
        { name: 'in.txt', content: 'inside', mimeType: 'text/csv' },
      ])
      const cid = childCids['in.txt']

      expect(await uploadFile(second, 'in.txt', 'inside', 'image/png')).toBe(
        cid,
      )
      const other = await uploadFolder(second, 'other docs', [
        { name: 'in.txt', content: 'inside', mimeType: 'image/gif' },
      ])

      expect(other.folderCid).not.toBe(folderCid)
      expect(await storedTypes(cid)).toEqual([
        'text/csv',
        'text/csv',
        'text/csv',
      ])
    })
  })
})
