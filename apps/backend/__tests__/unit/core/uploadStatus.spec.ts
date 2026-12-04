import { describe, it, expect, beforeAll, afterAll } from '@jest/globals'
import { UploadStatusUseCases } from '../../../src/core/objects/uploadStatus.js'
import {
  nodesRepository,
  Node,
} from '../../../src/infrastructure/repositories/objects/nodes.js'
import { dbMigration } from '../../utils/dbMigrate.js'

describe('UploadStatusUseCases.getUploadStatus', () => {
  const rootCid = 'test-root-cid-upload-status'
  const node = (cid: string): Node => ({
    cid,
    root_cid: rootCid,
    head_cid: rootCid,
    type: 'file',
    encoded_node: `encoded-${cid}`,
    piece_index: null,
    piece_offset: null,
    block_published_on: null,
    tx_published_on: null,
  })

  beforeAll(async () => {
    await dbMigration.up()
    await nodesRepository.saveNodes([
      node('test-cid-upload-status-1'),
      node('test-cid-upload-status-2'),
      node('test-cid-upload-status-3'),
    ])
  })

  afterAll(async () => {
    await dbMigration.down()
  })

  it('reports the first block but no last block while publishing', async () => {
    await nodesRepository.updateNodePublishedOn(
      'test-cid-upload-status-1',
      200,
      'tx-1',
    )
    await nodesRepository.updateNodePublishedOn(
      'test-cid-upload-status-2',
      100,
      'tx-2',
    )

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
    await nodesRepository.updateNodePublishedOn(
      'test-cid-upload-status-3',
      300,
      'tx-3',
    )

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
})
