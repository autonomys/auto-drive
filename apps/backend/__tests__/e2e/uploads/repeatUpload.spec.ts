import { jest } from '@jest/globals'
import { randomBytes } from 'crypto'
import { UploadStatus, UserWithOrganization } from '@auto-drive/models'
import { dbMigration } from '../../utils/dbMigrate.js'
import {
  createMockUser,
  mockRabbitPublish,
  unmockMethods,
} from '../../utils/mocks.js'
import { UploadsUseCases } from '../../../src/core/uploads/uploads.js'
import { MigrationRecoveryUseCases } from '../../../src/core/uploads/migrationRecovery.js'
import { NodesUseCases } from '../../../src/core/objects/nodes.js'
import { AccountsUseCases } from '../../../src/core/index.js'
import { nodesRepository } from '../../../src/infrastructure/repositories/index.js'
import { blockstoreRepository } from '../../../src/infrastructure/repositories/uploads/index.js'
import { uploadsRepository } from '../../../src/infrastructure/repositories/uploads/uploads.js'
import { getDatabase } from '../../../src/infrastructure/drivers/pg.js'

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

  const enqueued = () =>
    published.mock.calls.flatMap(([, task]) => task as any)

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

  it('keeps a published object whose node data was reclaimed', async () => {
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
    expect(await nodeState(first.cid)).toEqual(before)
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
    const spy = jest
      .spyOn(NodesUseCases, 'migrateFromBlockstoreToNodesTable')
      .mockImplementation(async (uploadId) => {
        if (uploadId === first.uploadId) {
          started()
          await released
        }
        return migrate(uploadId)
      })

    const firstRun = UploadsUseCases.processMigration(first.uploadId)
    try {
      await firstStarted
      await UploadsUseCases.processMigration(second.uploadId)

      expect(spy).toHaveBeenCalledTimes(1)
      expect(
        (await uploadsRepository.getUploadEntryById(second.uploadId))?.status,
      ).toBe(UploadStatus.MIGRATING)
      expect(
        await blockstoreRepository.getDistinctCids(second.uploadId),
      ).toHaveLength(42)
    } finally {
      release()
      await firstRun
      spy.mockRestore()
    }

    expect(await uploadsRepository.getUploadEntryById(first.uploadId)).toBe(
      null,
    )
    const afterFirst = await nodeState(first.cid)
    expect(afterFirst.rows).toBe(42)
    expect(afterFirst.duplicated).toBe(0)

    // The skipped upload is still migrating, so the recovery sweep re-drives
    // it once it is stale, and that run completes it.
    await sql(
      `UPDATE uploads.uploads SET updated_at = NOW() - INTERVAL '1 day'
        WHERE id = $1`,
      [second.uploadId],
    )
    published.mockClear()
    await MigrationRecoveryUseCases.processMigrationRecovery()
    expect(enqueued()).toContainEqual(
      expect.objectContaining({
        id: 'migrate-upload-nodes',
        params: { uploadId: second.uploadId },
      }),
    )

    published.mockClear()
    await UploadsUseCases.processMigration(second.uploadId)

    expect(await uploadsRepository.getUploadEntryById(second.uploadId)).toBe(
      null,
    )
    expect(await nodeState(first.cid)).toEqual(afterFirst)
    expect(enqueued()).toContainEqual(
      expect.objectContaining({ id: 'tag-upload', params: { cid: first.cid } }),
    )
  })
})
