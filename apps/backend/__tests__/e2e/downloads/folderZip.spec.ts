import { jest } from '@jest/globals'
import express from 'express'
import { randomBytes } from 'crypto'
import { once } from 'events'
import type { AddressInfo } from 'net'
import type { Server } from 'http'
import PizZip from 'pizzip'
import { v4 } from 'uuid'
import { DownloadStatus } from '@auto-drive/models'
import { ZipFile } from 'yazl'
import { dbMigration } from '../../utils/dbMigrate.js'
import { createMockUser, mockRabbitPublish } from '../../utils/mocks.js'
import { uploadNestedFolder } from '../../utils/nestedFolder.js'
import { AccountsUseCases, ObjectUseCases } from '../../../src/core/index.js'
import { FilesUseCases } from '../../../src/core/objects/files/index.js'
import { downloadController } from '../../../src/app/controllers/download.js'
import { objectController } from '../../../src/app/controllers/object.js'
import { downloadService } from '../../../src/infrastructure/services/download/index.js'
import { AuthManager } from '../../../src/infrastructure/services/auth/index.js'
import { getDatabase } from '../../../src/infrastructure/drivers/pg.js'
import { config } from '../../../src/config.js'

jest.setTimeout(120_000)

describe('folder downloads', () => {
  const user = createMockUser()
  let server: Server
  let base: string

  beforeAll(async () => {
    await dbMigration.up()
    const app = express()
    app.use('/downloads', downloadController)
    app.use('/objects', objectController)
    server = app.listen(0, '127.0.0.1')
    await once(server, 'listening')
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  beforeEach(() => {
    mockRabbitPublish()
    jest.spyOn(AuthManager, 'getUserFromAccessToken').mockResolvedValue(user)
    jest.spyOn(AuthManager, 'getUserFromPublicId').mockResolvedValue(user)
  })

  afterEach(() => jest.restoreAllMocks())

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve))
    await dbMigration.down()
  })

  // Random content, so that nothing is cached yet.
  const uploadAlbum = async () => {
    const contents = {
      'album/cover.jpg': randomBytes(200_000),
      'album/a/notes.txt': randomBytes(1_000),
      'album/a/b/deep.bin': randomBytes(1_000),
    }
    const cid = await uploadNestedFolder(user, 'album', [
      { name: 'cover.jpg', content: contents['album/cover.jpg'] },
      {
        name: 'a',
        children: [
          { name: 'notes.txt', content: contents['album/a/notes.txt'] },
          {
            name: 'b',
            children: [
              { name: 'deep.bin', content: contents['album/a/b/deep.bin'] },
            ],
          },
        ],
      },
      { name: 'vide', children: [] },
    ])
    return { cid, contents }
  }

  const getChild = async (cid: string, name: string) => {
    const metadata = (await ObjectUseCases.getMetadata(cid))._unsafeUnwrap()
    if (metadata.type !== 'folder') throw new Error('not a folder')
    return metadata.children.find((child) => child.name === name)!.cid
  }

  // Takes the file's data away, and returns a function that puts it back.
  const loseFile = async (cid: string) => {
    const metadata = (await ObjectUseCases.getMetadata(cid))._unsafeUnwrap()
    if (metadata.type !== 'file') throw new Error('not a file')
    const db = await getDatabase()
    const swap = (from: string, to: string) =>
      db.query('UPDATE uploads.blockstore SET cid = $2 WHERE cid = $1', [
        from,
        to,
      ])
    const lost = `lost-${v4()}`
    const chunk = metadata.chunks[0].cid
    expect((await swap(chunk, lost)).rowCount).toBeGreaterThan(0)
    return () => swap(lost, chunk)
  }

  const get = (path: string, init: RequestInit = {}) =>
    fetch(`${base}${path}`, {
      ...init,
      headers: { authorization: 'Bearer test', 'x-auth-provider': 'google' },
    })

  const getPath = async (route: string, cid: string) =>
    route === 'public'
      ? `/objects/${(await ObjectUseCases.publishObject(user, cid)).id}/public`
      : `/downloads/${cid}`

  const expectAlbum = async (
    response: Response,
    contents: Record<string, Buffer>,
  ) => {
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('application/zip')
    expect(response.headers.get('content-disposition')).toBe(
      'attachment; filename="album.zip"; filename*=UTF-8\'\'album.zip',
    )
    expect(response.headers.get('content-length')).toBeNull()
    expect(response.headers.get('content-encoding')).toBeNull()
    const { files } = new PizZip(await response.arrayBuffer())
    expect(Object.keys(files).sort()).toEqual(
      [
        'album/',
        'album/a/',
        'album/a/b/',
        'album/vide/',
        ...Object.keys(contents),
      ].sort(),
    )
    for (const [path, content] of Object.entries(contents)) {
      expect(Buffer.from(files[path].asUint8Array()).equals(content)).toBe(true)
    }
  }

  it.each(['authenticated', 'public'])(
    'serves the zip from the source and then from the cache (%s)',
    async (route) => {
      const { cid, contents } = await uploadAlbum()
      const path = await getPath(route, cid)
      const charge = jest.spyOn(AccountsUseCases, 'registerInteraction')
      const retrieve = jest.spyOn(FilesUseCases, 'retrieveObject')

      await expectAlbum(await get(path), contents)
      const retrievals = retrieve.mock.calls.length
      await expectAlbum(await get(path), contents)

      expect(retrieve).toHaveBeenCalledTimes(retrievals)
      expect(charge).toHaveBeenCalledTimes(2)
    },
  )

  it.each(['authenticated', 'public'])(
    'answers 503 and charges nothing when the first file is missing (%s)',
    async (route) => {
      const { cid } = await uploadAlbum()
      await loseFile(await getChild(cid, 'cover.jpg'))
      const path = await getPath(route, cid)
      const charge = jest.spyOn(AccountsUseCases, 'registerInteraction')

      const response = await get(path)

      expect(response.status).toBe(503)
      expect(response.headers.get('content-disposition')).toBeNull()
      expect(await response.json()).toEqual({
        error: 'The object is temporarily unavailable. Please retry.',
      })
      expect(charge).not.toHaveBeenCalled()
    },
  )

  it('breaks the download when a later file is missing, caches nothing, and works again once it is back', async () => {
    const { cid, contents } = await uploadAlbum()
    const restore = await loseFile(
      await getChild(await getChild(cid, 'a'), 'notes.txt'),
    )

    // The connection breaks before or after the headers reach the client.
    const download = get(`/downloads/${cid}`).then((res) => res.arrayBuffer())

    await expect(download).rejects.toThrow(/terminated|fetch failed/)
    expect(await downloadService.status(cid)).toBe(DownloadStatus.NotCached)

    await restore()
    await expectAlbum(await get(`/downloads/${cid}`), contents)
  })

  it('stops reading the folder when the client leaves', async () => {
    const { cid, contents } = await uploadAlbum()
    const notesCid = await getChild(await getChild(cid, 'a'), 'notes.txt')
    const download = downloadService.download
    let openNotes = () => {}
    const requested: string[] = []
    jest
      .spyOn(downloadService, 'download')
      .mockImplementation(async (cid, options) => {
        requested.push(cid)
        if (cid === notesCid) {
          await new Promise<void>((resolve) => (openNotes = resolve))
        }
        return download(cid, options)
      })
    const disconnected = once(server, 'request').then(([, res]) =>
      once(res, 'close'),
    )
    const client = new AbortController()

    await get(`/downloads/${cid}`, { signal: client.signal })
    while (!requested.includes(notesCid)) {
      await new Promise((resolve) => setImmediate(resolve))
    }
    client.abort()
    await disconnected
    openNotes()
    await new Promise((resolve) => setTimeout(resolve, 100))

    expect(requested).toEqual([
      cid,
      await getChild(cid, 'cover.jpg'),
      notesCid,
    ])
    expect(await downloadService.status(cid)).toBe(DownloadStatus.NotCached)

    // The file that was being opened as the client left is not held up.
    jest.mocked(downloadService.download).mockRestore()
    await expectAlbum(await get(`/downloads/${cid}`), contents)
  })

  describe('filling the cache after an upload', () => {
    it('builds the zip once, whatever the number of sub-folders', async () => {
      const { cid } = await uploadAlbum()
      const end = jest.spyOn(ZipFile.prototype, 'end')

      await ObjectUseCases.populateCaches(cid)

      expect(end).toHaveBeenCalledTimes(1)
      expect(await downloadService.status(cid)).toBe(DownloadStatus.Cached)
    })

    it('caches only the files of a folder above the limit, which still downloads', async () => {
      const { cid, contents } = await uploadAlbum()
      jest.replaceProperty(config.cache, 'maxPrebuiltZipSize', 201_999)
      const end = jest.spyOn(ZipFile.prototype, 'end')

      await ObjectUseCases.populateCaches(cid)

      expect(end).not.toHaveBeenCalled()
      expect(await downloadService.status(cid)).toBe(DownloadStatus.NotCached)
      const subFolder = await getChild(cid, 'a')
      for (const fileCid of [
        await getChild(cid, 'cover.jpg'),
        await getChild(subFolder, 'notes.txt'),
        await getChild(await getChild(subFolder, 'b'), 'deep.bin'),
      ]) {
        expect(await downloadService.status(fileCid)).toBe(
          DownloadStatus.Cached,
        )
      }

      await expectAlbum(await get(`/downloads/${cid}`), contents)
    })
  })
})
