import {
  describe,
  it,
  expect,
  jest,
  beforeAll,
  afterAll,
  afterEach,
} from '@jest/globals'
import { UploadStatusUseCases } from '../../../src/core/objects/uploadStatus.js'
import {
  nodesRepository,
  Node,
} from '../../../src/infrastructure/repositories/objects/nodes.js'
import { dbMigration } from '../../utils/dbMigrate.js'
import { UploadStatus, UploadType } from '@auto-drive/models'
import { MetadataType } from '@autonomys/auto-dag-data'
import { v4 } from 'uuid'
import { uploadsRepository } from '../../../src/infrastructure/repositories/uploads/uploads.js'
import { blockstoreRepository } from '../../../src/infrastructure/repositories/uploads/blockstore.js'
import { UploadsUseCases } from '../../../src/core/uploads/uploads.js'
import { createMockUser, mockRabbitPublish } from '../../utils/mocks.js'

describe('UploadStatusUseCases.getUploadStatus', () => {
  // Each case saves its own root, so any one of them can run on its own.
  const saveRoot = (
    rootCid: string,
    nodes: { block: number | null; archived?: boolean }[],
  ) =>
    nodesRepository.saveNodes(
      nodes.map(
        ({ block, archived }, i): Node => ({
          cid: `${rootCid}-node-${i}`,
          root_cid: rootCid,
          head_cid: rootCid,
          type: 'file',
          encoded_node: `encoded-${rootCid}-${i}`,
          piece_index: archived ? i : null,
          piece_offset: archived ? 0 : null,
          block_published_on: block,
          tx_published_on: block === null ? null : `tx-${rootCid}-${i}`,
        }),
      ),
    )

  beforeAll(async () => {
    await dbMigration.up()
  })

  afterAll(async () => {
    await dbMigration.down()
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  it('reports the first block but no last block while publishing', async () => {
    const rootCid = 'test-root-cid-upload-status-publishing'
    await saveRoot(rootCid, [{ block: 200 }, { block: 100 }, { block: null }])

    await expect(
      UploadStatusUseCases.getUploadStatus(rootCid),
    ).resolves.toEqual({
      uploadedNodes: 2,
      totalNodes: 3,
      archivedNodes: 0,
      minimumBlockDepth: 100,
      maximumBlockDepth: null,
    })
  })

  it('reports the last block once every node is published', async () => {
    const rootCid = 'test-root-cid-upload-status-published'
    await saveRoot(rootCid, [{ block: 200 }, { block: 100 }, { block: 300 }])

    await expect(
      UploadStatusUseCases.getUploadStatus(rootCid),
    ).resolves.toEqual({
      uploadedNodes: 3,
      totalNodes: 3,
      archivedNodes: 0,
      minimumBlockDepth: 100,
      maximumBlockDepth: 300,
    })
  })

  it('reports no last block while an archived node is unpublished', async () => {
    // One node was archived without a recorded publish block. It keeps its
    // data, so publishing recovery can still give it a later block.
    const rootCid = 'test-root-cid-upload-status-archived'
    await saveRoot(rootCid, [
      { block: 200, archived: true },
      { block: 100, archived: true },
      { block: null, archived: true },
    ])

    await expect(
      UploadStatusUseCases.getUploadStatus(rootCid),
    ).resolves.toEqual({
      uploadedNodes: 2,
      totalNodes: 3,
      archivedNodes: 3,
      minimumBlockDepth: 100,
      maximumBlockDepth: null,
    })
  })

  // A completed file inside a folder upload stays MIGRATING, with its root node
  // in the blockstore, until the folder itself completes.
  const leaveUnfinishedFolderUpload = async (fileCid: string) => {
    const user = createMockUser()
    const folderId = v4()
    const fileId = v4()
    await uploadsRepository.createUploadEntry(
      folderId,
      UploadType.FOLDER,
      UploadStatus.PENDING,
      'folder',
      null,
      null,
      folderId,
      null,
      user.oauthProvider,
      user.oauthUserId,
      null,
    )
    await uploadsRepository.createUploadEntry(
      fileId,
      UploadType.FILE,
      UploadStatus.MIGRATING,
      'file.txt',
      null,
      null,
      folderId,
      'file.txt',
      user.oauthProvider,
      user.oauthUserId,
      null,
    )
    await blockstoreRepository.addBlockstoreEntry(
      fileId,
      fileCid,
      MetadataType.File,
      BigInt(2),
      Buffer.from('hi'),
    )
  }

  it('answers from the nodes of an object another upload also holds', async () => {
    const rootCid = 'test-root-cid-upload-status-held-elsewhere'
    await saveRoot(rootCid, [{ block: 200 }, { block: 100 }])
    await leaveUnfinishedFolderUpload(rootCid)

    await expect(
      UploadStatusUseCases.getUploadStatus(rootCid),
    ).resolves.toEqual({
      uploadedNodes: 2,
      totalNodes: 2,
      archivedNodes: 0,
      minimumBlockDepth: 100,
      maximumBlockDepth: 200,
    })
  })

  it('reports no counts while the only upload of an object has no nodes yet', async () => {
    const rootCid = 'test-root-cid-upload-status-no-nodes'
    await leaveUnfinishedFolderUpload(rootCid)

    await expect(
      UploadStatusUseCases.getUploadStatus(rootCid),
    ).resolves.toEqual({
      uploadedNodes: null,
      totalNodes: null,
      archivedNodes: null,
      minimumBlockDepth: null,
      maximumBlockDepth: null,
    })
  })

  it('does not answer 0 of 0 when the migration finishes between its reads', async () => {
    mockRabbitPublish()
    const user = createMockUser()
    const upload = await UploadsUseCases.createFileUpload(
      user,
      'a.txt',
      null,
      null,
    )
    await UploadsUseCases.uploadChunk(user, upload.id, 0, Buffer.from('abc'))
    const cid = await UploadsUseCases.completeUpload(user, upload.id)

    const countNodes = nodesRepository.getNodeCount
    jest
      .spyOn(nodesRepository, 'getNodeCount')
      .mockImplementationOnce(async (...args) => {
        const counts = await countNodes(...args)
        await UploadsUseCases.processMigration(upload.id)
        return counts
      })

    const during = await UploadStatusUseCases.getUploadStatus(cid)
    const after = await UploadStatusUseCases.getUploadStatus(cid)

    expect(during.totalNodes).toBeNull()
    expect(after.totalNodes).toBeGreaterThan(0)
  })
})
