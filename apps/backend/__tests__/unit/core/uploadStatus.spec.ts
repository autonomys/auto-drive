import { describe, it, expect, beforeAll, afterAll } from '@jest/globals'
import { UploadStatusUseCases } from '../../../src/core/objects/uploadStatus.js'
import {
  nodesRepository,
  Node,
} from '../../../src/infrastructure/repositories/objects/nodes.js'
import { dbMigration } from '../../utils/dbMigrate.js'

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
})
