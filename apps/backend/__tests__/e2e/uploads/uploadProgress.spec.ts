import { jest } from '@jest/globals'
import { dbMigration } from '../../utils/dbMigrate.js'
import {
  createMockUser,
  mockRabbitPublish,
  unmockMethods,
} from '../../utils/mocks.js'
import { UploadsUseCases } from '../../../src/core/uploads/uploads.js'
import {
  FolderTreeFolder,
  UploadStatus,
  UploadType,
  UserWithOrganization,
} from '@auto-drive/models'
import { MemoryBlockstore } from 'blockstore-core'
import {
  cidToString,
  CompressionAlgorithm,
  DEFAULT_MAX_CHUNK_SIZE,
  EncryptionAlgorithm,
  processFileToIPLDFormat,
} from '@autonomys/auto-dag-data'
import { ObjectUseCases } from '../../../src/core/objects/object.js'
import { uploadsRepository } from '../../../src/infrastructure/repositories/uploads/uploads.js'
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  ObjectNotFoundError,
} from '../../../src/errors/index.js'
import { v4 } from 'uuid'
import { randomBytes } from 'node:crypto'
import { getDatabase } from '../../../src/infrastructure/drivers/pg.js'
import { completedUploadsPruneJob } from '../../../src/infrastructure/services/completedUploadsPruneJob.js'

// What GET /uploads/:uploadId reads, so an interrupted client can resume
// (#999): the parts the server holds, the files of a folder upload, and the
// CID once the upload completes, also after migration removes its row.
describe('Upload progress', () => {
  const user: UserWithOrganization = createMockUser()
  const someoneElse: UserWithOrganization = createMockUser()

  beforeAll(async () => {
    await dbMigration.up()
  })

  afterAll(async () => {
    await dbMigration.down()
  })

  beforeEach(() => {
    mockRabbitPublish()
  })

  afterEach(() => {
    unmockMethods()
  })

  // Three parts of different sizes, the last one short, so a byte count that
  // misses one shows.
  const PART_SIZE = DEFAULT_MAX_CHUNK_SIZE
  const content = Buffer.from(
    Array.from({ length: PART_SIZE * 2 + 1000 }, (_, i) => (i * 7) % 251),
  )
  const part = (index: number) =>
    content.subarray(index * PART_SIZE, (index + 1) * PART_SIZE)
  const filename = 'resumed.bin'

  describe('a file upload, resumed', () => {
    let uploadId: string
    let cid: string

    it('starts with nothing received', async () => {
      const before = Date.now()
      const upload = await UploadsUseCases.createFileUpload(
        user,
        filename,
        null,
        null,
      )
      uploadId = upload.id

      const progress = await UploadsUseCases.getUploadProgress(user, uploadId)
      expect(progress).toEqual({
        id: uploadId,
        type: UploadType.FILE,
        status: UploadStatus.PENDING,
        name: filename,
        createdAt: expect.any(Date),
        cid: null,
        receivedChunks: [],
        uploadedBytes: 0,
      })
      // created_at is stored without a time zone; it must still read back as
      // the moment the upload was created.
      expect(Math.abs(progress.createdAt.getTime() - before)).toBeLessThan(
        60_000,
      )
    })

    it('lists the parts received, out of order and sent twice', async () => {
      await UploadsUseCases.uploadChunk(user, uploadId, 2, part(2))
      await UploadsUseCases.uploadChunk(user, uploadId, 0, part(0))
      await UploadsUseCases.uploadChunk(user, uploadId, 0, part(0))

      const progress = await UploadsUseCases.getUploadProgress(user, uploadId)
      expect(progress.receivedChunks).toEqual([0, 2])
      expect(progress.uploadedBytes).toBe(part(0).length + part(2).length)
    })

    it('is 404 to anyone but the owner of the upload', async () => {
      await expect(
        UploadsUseCases.getUploadProgress(someoneElse, uploadId),
      ).rejects.toThrow(ObjectNotFoundError)
    })

    it('gives the CID of an uninterrupted upload once the missing part is sent', async () => {
      await UploadsUseCases.uploadChunk(user, uploadId, 1, part(1))
      expect(
        (await UploadsUseCases.getUploadProgress(user, uploadId))
          .receivedChunks,
      ).toEqual([0, 1, 2])

      cid = await UploadsUseCases.completeUpload(user, uploadId)

      const expected = await processFileToIPLDFormat(
        new MemoryBlockstore(),
        [content],
        BigInt(content.length),
        filename,
      )
      expect(cid).toBe(cidToString(expected))
    })

    it('gives the CID while the upload is migrating', async () => {
      const progress = await UploadsUseCases.getUploadProgress(user, uploadId)
      expect(progress.status).toBe(UploadStatus.MIGRATING)
      expect(progress.cid).toBe(cid)
    })

    it('answers completed with the CID once migration removed the upload', async () => {
      await UploadsUseCases.processMigration(uploadId)
      expect(await uploadsRepository.getUploadEntryById(uploadId)).toBeNull()

      const progress = await UploadsUseCases.getUploadProgress(user, uploadId)
      expect(progress).toEqual({
        id: uploadId,
        type: UploadType.FILE,
        status: 'completed',
        name: filename,
        createdAt: expect.any(Date),
        cid,
      })
      await expect(
        UploadsUseCases.getUploadProgress(someoneElse, uploadId),
      ).rejects.toThrow(ObjectNotFoundError)
    })

    it('answers a repeated completion with the CID, over REST only', async () => {
      await expect(
        UploadsUseCases.completeUpload(user, uploadId, {
          answerCompleted: true,
        }),
      ).resolves.toBe(cid)
      await expect(
        UploadsUseCases.completeUpload(user, uploadId),
      ).rejects.toThrow(ObjectNotFoundError)
      await expect(
        UploadsUseCases.completeUpload(someoneElse, uploadId, {
          answerCompleted: true,
        }),
      ).rejects.toThrow(ObjectNotFoundError)
    })

    // S3 specifies NoSuchUpload for a part sent to a completed upload.
    it('refuses a part sent after completion, as completed over REST only', async () => {
      await expect(
        UploadsUseCases.uploadChunk(user, uploadId, 3, part(1), {
          answerCompleted: true,
        }),
      ).rejects.toThrow(BadRequestError)
      await expect(
        UploadsUseCases.uploadChunk(user, uploadId, 3, part(1)),
      ).rejects.toThrow(ObjectNotFoundError)
      await expect(
        UploadsUseCases.uploadChunk(someoneElse, uploadId, 3, part(1), {
          answerCompleted: true,
        }),
      ).rejects.toThrow(ObjectNotFoundError)
    })
  })

  it('answers 404 for an unknown upload on every upload route', async () => {
    const unknown = v4()
    await expect(
      UploadsUseCases.getUploadProgress(user, unknown),
    ).rejects.toThrow(ObjectNotFoundError)
    await expect(
      UploadsUseCases.uploadChunk(user, unknown, 0, part(0)),
    ).rejects.toThrow(ObjectNotFoundError)
    await expect(
      UploadsUseCases.completeUpload(user, unknown, { answerCompleted: true }),
    ).rejects.toThrow(ObjectNotFoundError)
    await expect(
      UploadsUseCases.createFileInFolder(user, unknown, 'a', 'a.txt', null),
    ).rejects.toThrow(ObjectNotFoundError)
  })

  // FAILED is written only when a completed upload can't be migrated.
  it('gives the CID of a failed upload, from its root node when it has no record', async () => {
    const upload = await UploadsUseCases.createFileUpload(
      user,
      'failed.bin',
      null,
      null,
    )
    await UploadsUseCases.uploadChunk(user, upload.id, 0, part(0))
    const cid = await UploadsUseCases.completeUpload(user, upload.id)
    const row = await uploadsRepository.getUploadEntryById(upload.id)
    await uploadsRepository.updateUploadEntry({
      ...row!,
      status: UploadStatus.FAILED,
    })

    const failed = await UploadsUseCases.getUploadProgress(user, upload.id)
    expect(failed).toMatchObject({ status: UploadStatus.FAILED, cid })

    // As for an upload completed before the record was introduced.
    await (
      await getDatabase()
    ).query('DELETE FROM uploads.completed_uploads WHERE upload_id = $1', [
      upload.id,
    ])
    const unrecorded = await UploadsUseCases.getUploadProgress(user, upload.id)
    expect(unrecorded.cid).toBe(cid)
  })

  it('forgets completed uploads after the retention period', async () => {
    const db = await getDatabase()
    const record = async (completedAgoMs: number) => {
      const id = v4()
      await db.query(
        `INSERT INTO uploads.completed_uploads
           (upload_id, type, name, oauth_provider, oauth_user_id, cid,
            created_at, completed_at)
         VALUES ($1, 'file', 'old.bin', $2, $3, 'cid', now(),
                 now() - ($4::bigint * INTERVAL '1 millisecond'))`,
        [id, user.oauthProvider, user.oauthUserId, completedAgoMs],
      )
      return id
    }
    const day = 24 * 60 * 60 * 1000
    const expired = await record(31 * day)
    const kept = await record(29 * day)

    expect(await completedUploadsPruneJob._runPrune()).toBeGreaterThanOrEqual(1)

    await expect(
      UploadsUseCases.getUploadProgress(user, expired),
    ).rejects.toThrow(ObjectNotFoundError)
    await expect(
      UploadsUseCases.completeUpload(user, expired, { answerCompleted: true }),
    ).rejects.toThrow(ObjectNotFoundError)
    expect((await UploadsUseCases.getUploadProgress(user, kept)).status).toBe(
      'completed',
    )
  })

  it('still answers 403 for a part sent to a pending upload owned by another user', async () => {
    const upload = await UploadsUseCases.createFileUpload(
      user,
      'mine.bin',
      null,
      null,
    )
    await expect(
      UploadsUseCases.uploadChunk(someoneElse, upload.id, 0, part(0)),
    ).rejects.toThrow(ForbiddenError)
  })

  describe('a folder upload, resumed', () => {
    const fileTree: FolderTreeFolder = {
      name: 'folder',
      type: 'folder',
      id: 'folder',
      children: [
        { type: 'file', name: 'a.txt', id: 'a' },
        { type: 'file', name: 'b.txt', id: 'b' },
      ],
    }
    let folderId: string
    let fileA: string

    it('gives the same file for a relative ID created twice', async () => {
      folderId = (
        await UploadsUseCases.createFolderUpload(user, 'folder', fileTree, null)
      ).id

      const [first, second] = await Promise.all([
        UploadsUseCases.createFileInFolder(user, folderId, 'a', 'a.txt', null),
        UploadsUseCases.createFileInFolder(user, folderId, 'a', 'a.txt', null),
      ])
      const third = await UploadsUseCases.createFileInFolder(
        user,
        folderId,
        'a',
        'a.txt',
        null,
      )
      expect(second.id).toBe(first.id)
      expect(third.id).toBe(first.id)
      fileA = first.id
    })

    it('refuses the same relative ID with another name, MIME type or options', async () => {
      await expect(
        UploadsUseCases.createFileInFolder(user, folderId, 'a', 'other', null),
      ).rejects.toThrow(BadRequestError)
      await expect(
        UploadsUseCases.createFileInFolder(
          user,
          folderId,
          'a',
          'a.txt',
          'text/plain',
        ),
      ).rejects.toThrow(BadRequestError)
      await expect(
        UploadsUseCases.createFileInFolder(user, folderId, 'a', 'a.txt', null, {
          encryption: { algorithm: EncryptionAlgorithm.AES_256_GCM },
        }),
      ).rejects.toThrow(BadRequestError)
    })

    it('matches options as stored, whatever their field order', async () => {
      const options = {
        compression: { algorithm: CompressionAlgorithm.ZLIB, chunkSize: 1 },
        encryption: undefined,
      }
      const otherFolder = (
        await UploadsUseCases.createFolderUpload(user, 'folder', fileTree, null)
      ).id
      const created = await UploadsUseCases.createFileInFolder(
        user,
        otherFolder,
        'options',
        'options.txt',
        null,
        options,
      )
      const again = await UploadsUseCases.createFileInFolder(
        user,
        otherFolder,
        'options',
        'options.txt',
        null,
        { compression: { chunkSize: 1, algorithm: CompressionAlgorithm.ZLIB } },
      )
      expect(again.id).toBe(created.id)
    })

    it('treats empty options as no options', async () => {
      const otherFolder = (
        await UploadsUseCases.createFolderUpload(user, 'folder', fileTree, null)
      ).id
      const created = await UploadsUseCases.createFileInFolder(
        user,
        otherFolder,
        'empty',
        'empty.txt',
        null,
        {},
      )
      const again = await UploadsUseCases.createFileInFolder(
        user,
        otherFolder,
        'empty',
        'empty.txt',
        null,
      )
      const withUndefined = await UploadsUseCases.createFileInFolder(
        user,
        otherFolder,
        'empty',
        'empty.txt',
        null,
        { compression: undefined },
      )
      expect(again.id).toBe(created.id)
      expect(withUndefined.id).toBe(created.id)
    })

    it('refuses new files while the folder upload is being completed', async () => {
      const folder = await uploadsRepository.getUploadEntryById(folderId)
      await uploadsRepository.updateUploadEntry({
        ...folder!,
        status: UploadStatus.COMPLETING,
      })
      try {
        await expect(
          UploadsUseCases.createFileInFolder(
            user,
            folderId,
            'b',
            'b.txt',
            null,
          ),
        ).rejects.toThrow(ConflictError)
        // A file it already has is still answered.
        const a = await UploadsUseCases.createFileInFolder(
          user,
          folderId,
          'a',
          'a.txt',
          null,
        )
        expect(a.id).toBe(fileA)
      } finally {
        await uploadsRepository.updateUploadEntry({
          ...folder!,
          status: UploadStatus.PENDING,
        })
      }
    })

    it('lists the files of the folder upload', async () => {
      const progress = await UploadsUseCases.getUploadProgress(user, folderId)
      expect(progress).toMatchObject({
        id: folderId,
        type: UploadType.FOLDER,
        status: UploadStatus.PENDING,
        cid: null,
        children: [
          { relativeId: 'a', id: fileA, status: UploadStatus.PENDING },
        ],
      })
      expect(progress.receivedChunks).toBeUndefined()
    })

    it('completes after a file was created twice', async () => {
      await UploadsUseCases.uploadChunk(user, fileA, 0, Buffer.from('a'))
      await UploadsUseCases.completeUpload(user, fileA)
      const fileB = await UploadsUseCases.createFileInFolder(
        user,
        folderId,
        'b',
        'b.txt',
        null,
      )
      await UploadsUseCases.uploadChunk(user, fileB.id, 0, Buffer.from('b'))
      await UploadsUseCases.completeUpload(user, fileB.id)

      const folderCid = await UploadsUseCases.completeUpload(user, folderId)

      const progress = await UploadsUseCases.getUploadProgress(user, folderId)
      expect(progress.status).toBe(UploadStatus.MIGRATING)
      expect(progress.cid).toBe(folderCid)
    })

    it('refuses new files once the folder upload is complete', async () => {
      await expect(
        UploadsUseCases.createFileInFolder(user, folderId, 'c', 'c.txt', null),
      ).rejects.toThrow(BadRequestError)
    })
  })

  // A client could otherwise delete its copy of a file whose nodes are gone.
  it('forgets the completed files of an aborted folder upload', async () => {
    const folderId = (
      await UploadsUseCases.createFolderUpload(
        user,
        'folder',
        {
          name: 'folder',
          type: 'folder',
          id: 'folder',
          children: [
            { type: 'file', name: 'a.txt', id: 'a' },
            { type: 'file', name: 'b.txt', id: 'b' },
          ],
        },
        null,
      )
    ).id
    const file = await UploadsUseCases.createFileInFolder(
      user,
      folderId,
      'a',
      'a.txt',
      null,
    )
    await UploadsUseCases.uploadChunk(user, file.id, 0, Buffer.from('a'))
    await UploadsUseCases.completeUpload(user, file.id)

    expect((await UploadsUseCases.abortUpload(user, folderId)).isOk()).toBe(
      true,
    )

    await expect(
      UploadsUseCases.getUploadProgress(user, file.id),
    ).rejects.toThrow(ObjectNotFoundError)
    await expect(
      UploadsUseCases.completeUpload(user, file.id, { answerCompleted: true }),
    ).rejects.toThrow(ObjectNotFoundError)
    await expect(
      UploadsUseCases.getUploadProgress(user, folderId),
    ).rejects.toThrow(ObjectNotFoundError)
  })

  // An abort can finish between the first read of the folder upload and its row
  // lock.
  it('answers 404 for a file created while its folder upload is aborted', async () => {
    const folder = await UploadsUseCases.createFolderUpload(
      user,
      'folder',
      { name: 'folder', type: 'folder', id: 'folder', children: [] },
      null,
    )
    const pending = await uploadsRepository.getUploadEntryWithoutTree(folder.id)
    expect((await UploadsUseCases.abortUpload(user, folder.id)).isOk()).toBe(
      true,
    )

    jest
      .spyOn(uploadsRepository, 'getUploadEntryWithoutTree')
      .mockResolvedValueOnce(pending)
    await expect(
      UploadsUseCases.createFileInFolder(user, folder.id, 'a', 'a.txt', null),
    ).rejects.toThrow(ObjectNotFoundError)
    expect(await uploadsRepository.getUploadsByRoot(folder.id)).toEqual([])
  })

  it('completes a folder upload with its stored tree unchanged', async () => {
    const tree: FolderTreeFolder = {
      name: 'folder',
      type: 'folder',
      id: 'folder',
      children: [
        { type: 'file', name: 'a.txt', id: 'folder/a.txt' },
        {
          type: 'folder',
          name: 'sub',
          id: 'folder/sub',
          children: [{ type: 'file', name: 'b.txt', id: 'folder/sub/b.txt' }],
        },
      ],
    }
    const folderId = (
      await UploadsUseCases.createFolderUpload(user, 'folder', tree, null)
    ).id
    const storedTree = async () =>
      (await uploadsRepository.getUploadEntryById(folderId))?.file_tree
    const created = await storedTree()

    const files = {
      'folder/a.txt': { name: 'a.txt', data: 'a' },
      'folder/sub/b.txt': { name: 'b.txt', data: 'bb' },
    }
    for (const [relativeId, { name, data }] of Object.entries(files)) {
      const { id } = await UploadsUseCases.createFileInFolder(
        user,
        folderId,
        relativeId,
        name,
        null,
      )
      await UploadsUseCases.uploadChunk(user, id, 0, Buffer.from(data))
      await UploadsUseCases.completeUpload(user, id)
    }
    const { children } = await UploadsUseCases.getUploadProgress(user, folderId)
    expect(children?.map((e) => e.relativeId).sort()).toEqual(
      Object.keys(files),
    )
    expect(await storedTree()).toEqual(created)

    const cid = await UploadsUseCases.completeUpload(user, folderId)

    expect(await storedTree()).toEqual(created)
    const metadata = (await ObjectUseCases.getMetadata(cid))._unsafeUnwrap()
    expect(metadata).toMatchObject({
      type: 'folder',
      name: 'folder',
      totalSize: '3',
      children: [
        { type: 'file', name: 'a.txt', totalSize: '1' },
        { type: 'folder', name: 'sub', totalSize: '2' },
      ],
    })
  })

  // A btree entry holds at most 2,704 bytes, and a path can be longer. Random,
  // so Postgres can't compress it to fit.
  it('takes relative IDs too long for an index entry', async () => {
    const longId = () => randomBytes(3200).toString('hex')
    const fileId = longId()
    const tree: FolderTreeFolder = {
      name: 'folder',
      type: 'folder',
      id: 'folder',
      children: [
        {
          type: 'folder',
          name: 'sub',
          id: longId(),
          children: [{ type: 'file', name: 'deep.txt', id: fileId }],
        },
      ],
    }
    const folderId = (
      await UploadsUseCases.createFolderUpload(user, 'folder', tree, null)
    ).id

    const file = await UploadsUseCases.createFileInFolder(
      user,
      folderId,
      fileId,
      'deep.txt',
      null,
    )
    const again = await UploadsUseCases.createFileInFolder(
      user,
      folderId,
      fileId,
      'deep.txt',
      null,
    )
    expect(again.id).toBe(file.id)

    await UploadsUseCases.uploadChunk(user, file.id, 0, Buffer.from('deep'))
    await UploadsUseCases.completeUpload(user, file.id)
    await expect(
      UploadsUseCases.completeUpload(user, folderId),
    ).resolves.toEqual(expect.any(String))
  })
})
