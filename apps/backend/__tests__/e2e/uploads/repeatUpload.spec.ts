import { jest } from '@jest/globals'
import { randomBytes } from 'crypto'
import { Readable } from 'stream'
import { UploadStatus, UserWithOrganization } from '@auto-drive/models'
import { dbMigration } from '../../utils/dbMigrate.js'
import {
  createMockUser,
  mockRabbitPublish,
  unmockMethods,
} from '../../utils/mocks.js'
import { UploadsUseCases } from '../../../src/core/uploads/uploads.js'
import { NodesUseCases } from '../../../src/core/objects/nodes.js'
import { ObjectUseCases } from '../../../src/core/objects/object.js'
import { FilesUseCases } from '../../../src/core/objects/files/index.js'
import { AccountsUseCases } from '../../../src/core/index.js'
import { nodesRepository } from '../../../src/infrastructure/repositories/index.js'
import { uploadsRepository } from '../../../src/infrastructure/repositories/uploads/uploads.js'
import { getDatabase } from '../../../src/infrastructure/drivers/pg.js'
import { FileGateway } from '../../../src/infrastructure/services/dsn/fileGateway/index.js'

/* eslint-disable @typescript-eslint/no-explicit-any */

jest.setTimeout(600_000)

const MiB = 1024 * 1024

const sql = async <T>(text: string, values: unknown[]) =>
  (await (await getDatabase()).query(text, values)).rows as T[]

const nodeState = async (rootCid: string) =>
  (
    await sql<{
      rows: number
      published: number
      archived: number
      with_data: number
      duplicated: number
    }>(
      `SELECT count(*)::int AS rows,
              count(block_published_on)::int AS published,
              count(piece_index)::int AS archived,
              count(encoded_node)::int AS with_data,
              (SELECT count(*)::int FROM (
                 SELECT 1 FROM nodes WHERE root_cid = $1
                 GROUP BY head_cid, cid HAVING count(*) > 1
               ) d) AS duplicated
         FROM nodes WHERE root_cid = $1`,
      [rootCid],
    )
  )[0]

const markPublishedAndArchived = (rootCid: string) =>
  sql(
    `UPDATE nodes SET block_published_on = 123, tx_published_on = '0xabc',
            piece_index = 7, piece_offset = 9
      WHERE root_cid = $1`,
    [rootCid],
  )

const keptPublishState = async (rootCid: string) =>
  (
    await sql<{ kept: number }>(
      `SELECT count(*)::int AS kept FROM nodes
        WHERE root_cid = $1 AND block_published_on = 123
          AND tx_published_on = '0xabc' AND piece_index = 7 AND piece_offset = 9`,
      [rootCid],
    )
  )[0].kept

describe('uploading content that already exists', () => {
  const alice = createMockUser()
  const bob = createMockUser()
  let published: ReturnType<typeof mockRabbitPublish>

  beforeAll(async () => {
    published = mockRabbitPublish()
    await dbMigration.up()
    jest
      .spyOn(AccountsUseCases, 'getPendingCreditsByUserAndType')
      .mockResolvedValue(Number.MAX_SAFE_INTEGER)
    jest
      .spyOn(AccountsUseCases, 'registerInteraction')
      .mockResolvedValue(undefined as any)
  })

  afterAll(async () => {
    await dbMigration.down()
    unmockMethods()
  })

  const upload = async (
    user: UserWithOrganization,
    name: string,
    parts: Buffer[],
  ) => {
    const created = await UploadsUseCases.createFileUpload(
      user,
      name,
      'application/octet-stream',
      null,
    )
    for (const [index, part] of parts.entries()) {
      await UploadsUseCases.uploadChunk(user, created.id, index, part)
    }
    const cid = await UploadsUseCases.completeUpload(user, created.id)
    return { uploadId: created.id, cid }
  }

  const enqueued = () => published.mock.calls.flatMap(([, task]) => task as any)

  const nodesQueuedForPublishing = async (cid: string) => {
    published.mockClear()
    expect((await UploadsUseCases.tagUpload(cid)).isOk()).toBe(true)
    return enqueued()
      .filter((task) => task.id === 'publish-nodes')
      .flatMap((task) => task.params.nodes)
  }

  // Three parts: 42 nodes, all unique to this file.
  const newContent = () => [
    randomBytes(MiB),
    randomBytes(MiB),
    randomBytes(MiB / 2),
  ]

  it('keeps the publish state of an object that is already published', async () => {
    const parts = newContent()
    const first = await upload(alice, 'same.bin', parts)
    await UploadsUseCases.processMigration(first.uploadId)
    await markPublishedAndArchived(first.cid)
    const before = await nodeState(first.cid)
    expect(before.rows).toBe(42)
    expect(before.published).toBe(42)

    const second = await upload(bob, 'same.bin', parts)
    expect(second.cid).toBe(first.cid)
    await UploadsUseCases.processMigration(second.uploadId)

    expect(await uploadsRepository.getUploadEntryById(second.uploadId)).toBe(
      null,
    )
    expect(await nodeState(first.cid)).toEqual(before)
    expect(await keptPublishState(first.cid)).toBe(42)
    expect(await nodesQueuedForPublishing(first.cid)).toEqual([])
  })

  it('keeps the publish state of a reclaimed object and restores its data', async () => {
    const parts = newContent()
    const first = await upload(alice, 'reclaimed.bin', parts)
    await UploadsUseCases.processMigration(first.uploadId)
    await markPublishedAndArchived(first.cid)
    await nodesRepository.removeNodeDataByRootCid(first.cid)
    const before = await nodeState(first.cid)
    expect(before.with_data).toBe(0)

    const second = await upload(bob, 'reclaimed.bin', parts)
    expect(second.cid).toBe(first.cid)
    await UploadsUseCases.processMigration(second.uploadId)

    expect(await uploadsRepository.getUploadEntryById(second.uploadId)).toBe(
      null,
    )
    expect(await nodeState(first.cid)).toEqual({ ...before, with_data: 42 })
    expect(await keptPublishState(first.cid)).toBe(42)
    expect(await nodesQueuedForPublishing(first.cid)).toEqual([])
  })

  it('migrates two uploads of the same content one at a time', async () => {
    const parts = newContent()
    const first = await upload(alice, 'concurrent.bin', parts)
    const second = await upload(bob, 'concurrent.bin', parts)
    expect(second.cid).toBe(first.cid)

    // Hold the first migration once it has started, so the second upload's
    // migration arrives while the first is still running.
    const migrate = NodesUseCases.migrateFromBlockstoreToNodesTable
    let release!: () => void
    const released = new Promise<void>((resolve) => (release = resolve))
    let started!: () => void
    const firstStarted = new Promise<void>((resolve) => (started = resolve))
    const order: string[] = []
    const spy = jest
      .spyOn(NodesUseCases, 'migrateFromBlockstoreToNodesTable')
      .mockImplementation(async (uploadId) => {
        order.push(`start ${uploadId}`)
        if (uploadId === first.uploadId) {
          started()
          await released
        }
        await migrate(uploadId)
        order.push(`end ${uploadId}`)
      })

    const firstRun = UploadsUseCases.processMigration(first.uploadId)
    let secondRun: Promise<void> | undefined
    try {
      await firstStarted
      secondRun = UploadsUseCases.processMigration(second.uploadId)
      // Long enough for the second run to reach the root's queue.
      await new Promise((resolve) => setTimeout(resolve, 500))

      expect(order).toEqual([`start ${first.uploadId}`])
      expect(
        (await uploadsRepository.getUploadEntryById(second.uploadId))?.status,
      ).toBe(UploadStatus.MIGRATING)
    } finally {
      release()
      await firstRun
      await secondRun
      spy.mockRestore()
    }

    expect(order).toEqual([
      `start ${first.uploadId}`,
      `end ${first.uploadId}`,
      `start ${second.uploadId}`,
      `end ${second.uploadId}`,
    ])
    for (const { uploadId } of [first, second]) {
      expect(await uploadsRepository.getUploadEntryById(uploadId)).toBe(null)
    }
    const after = await nodeState(first.cid)
    expect(after.rows).toBe(42)
    expect(after.duplicated).toBe(0)
    expect(
      enqueued().filter(
        (task) => task.id === 'tag-upload' && task.params.cid === first.cid,
      ),
    ).toHaveLength(2)
  })

  it('finishes a download started during a repeat upload of a reclaimed file', async () => {
    const content = randomBytes(8 * MiB)
    const first = await upload(alice, 'reread.bin', [content])
    await UploadsUseCases.processMigration(first.uploadId)
    await markPublishedAndArchived(first.cid)
    await ObjectUseCases.onObjectArchived(first.cid)
    await nodesRepository.removeNodeDataByRootCid(first.cid)

    const second = await upload(bob, 'reread.bin', [content])
    expect(second.cid).toBe(first.cid)
    const metadata = (
      await ObjectUseCases.getMetadata(second.cid)
    )._unsafeUnwrap()
    if (metadata.type !== 'file') throw new Error('Expected a file')
    expect(metadata.chunks.length).toBeGreaterThan(100)

    // Either a gateway read or a local read is fine. A local stream fetches
    // its first 100 chunks before returning and the rest as it is consumed.
    const gateway = jest
      .spyOn(FileGateway, 'getFile')
      .mockImplementation(async () => Readable.from([content]))
    try {
      const stream = await FilesUseCases.retrieveFullFile(metadata)
      await UploadsUseCases.processMigration(second.uploadId)
      const chunks: Buffer[] = []
      for await (const chunk of stream) chunks.push(chunk)
      expect(Buffer.concat(chunks).equals(content)).toBe(true)
    } finally {
      gateway.mockRestore()
    }
  })

  it('skips a second delivery that arrives once the upload row is deleted', async () => {
    const { uploadId } = await upload(alice, 'retry.bin', [randomBytes(256)])
    const setStatus = jest.spyOn(
      uploadsRepository,
      'updateUploadStatusByRootUploadId',
    )
    const deleteEntries = uploadsRepository.deleteEntriesByRootUploadId
    const cleanup = jest
      .spyOn(uploadsRepository, 'deleteEntriesByRootUploadId')
      .mockImplementationOnce(async (...args) => {
        const deleted = await deleteEntries(...args)
        await UploadsUseCases.processMigration(uploadId)
        return deleted
      })
    try {
      await UploadsUseCases.processMigration(uploadId)
      expect(cleanup).toHaveBeenCalledTimes(1)
      expect(setStatus).not.toHaveBeenCalledWith(uploadId, UploadStatus.FAILED)
    } finally {
      cleanup.mockRestore()
      setStatus.mockRestore()
    }
  })

  it('restores a stripped unpublished chunk when a repeat upload supplies its bytes', async () => {
    const parts = newContent()
    const first = await upload(alice, 'repair.bin', parts)
    await UploadsUseCases.processMigration(first.uploadId)
    const metadata = (
      await ObjectUseCases.getMetadata(first.cid)
    )._unsafeUnwrap()
    if (metadata.type !== 'file') throw new Error('Expected a file')
    const cid = metadata.chunks[0].cid
    // Reproduce the legacy state reported by getUnrecoverablePublishingRootCids.
    await sql(
      'UPDATE nodes SET encoded_node = NULL WHERE cid = $1 AND block_published_on IS NULL',
      [cid],
    )
    expect(await NodesUseCases.getChunkData(cid)).toBeUndefined()

    const second = await upload(bob, 'repair.bin', parts)
    expect(second.cid).toBe(first.cid)
    expect(await NodesUseCases.getChunkData(cid)).toBeDefined()
    await UploadsUseCases.processMigration(second.uploadId)

    const queued = await nodesQueuedForPublishing(second.cid)
    expect({
      readable: !!(await NodesUseCases.getChunkData(cid)),
      scheduled: queued.includes(cid),
    }).toEqual({ readable: true, scheduled: true })
  })
})
