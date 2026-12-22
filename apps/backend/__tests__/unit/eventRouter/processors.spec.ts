import {
  jest,
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
} from '@jest/globals'
import { PaymentMethod } from '@auto-drive/models'
import { processFrontendTask } from '../../../src/infrastructure/eventRouter/processors/frontend.js'
import { processDownloadTask } from '../../../src/infrastructure/eventRouter/processors/download.js'
import { processPaymentTask } from '../../../src/infrastructure/eventRouter/processors/payment.js'
import { processPublishTask } from '../../../src/infrastructure/eventRouter/processors/publish.js'
import { Rabbit } from '../../../src/infrastructure/drivers/rabbit.js'
import { UploadsUseCases } from '../../../src/core/uploads/uploads.js'
import { NodesUseCases } from '../../../src/core/objects/nodes.js'
import { OnchainPublisher } from '../../../src/infrastructure/services/upload/onchainPublisher/index.js'
import { AsyncDownloadsUseCases } from '../../../src/core/downloads/index.js'
import { ObjectUseCases } from '../../../src/core/objects/object.js'
import { paymentManager } from '../../../src/infrastructure/services/paymentManager/index.js'
import { Task } from '../../../src/infrastructure/eventRouter/tasks.js'
import { ok } from 'neverthrow'

describe('EventRouter Processors', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  describe('processFrontendTask', () => {
    it('should handle migrate-upload-nodes task', async () => {
      const processMigrationSpy = jest
        .spyOn(UploadsUseCases, 'processMigration')
        .mockResolvedValue(undefined)

      const task = {
        id: 'migrate-upload-nodes',
        params: { uploadId: 'upload123' },
        retriesLeft: 3,
      }

      await processFrontendTask(task)

      expect(processMigrationSpy).toHaveBeenCalledWith('upload123')
    })

    it('should handle archive-objects task', async () => {
      const processNodeArchivedSpy = jest
        .spyOn(NodesUseCases, 'processNodeArchived')
        .mockResolvedValue(undefined)

      const task: Task = {
        id: 'archive-objects',
        params: {
          objects: [
            ['obj1', 1, 1],
            ['obj2', 1, 1],
          ],
        },
        retriesLeft: 3,
      }

      await processFrontendTask(task)

      expect(processNodeArchivedSpy).toHaveBeenCalledWith([
        ['obj1', 1, 1],
        ['obj2', 1, 1],
      ])
    })

    it('should forward publish-nodes to the dedicated publish queue instead of running it', async () => {
      const publishNodesSpy = jest
        .spyOn(OnchainPublisher, 'publishNodes')
        .mockResolvedValue(undefined)
      const rabbitPublishSpy = jest
        .spyOn(Rabbit, 'publish')
        .mockResolvedValue(undefined)

      const task = {
        id: 'publish-nodes',
        params: { nodes: ['node1'] },
        retriesLeft: 3,
      }

      await processFrontendTask(task)

      // The frontend worker must never sign transactions for publish-nodes; it
      // forwards them to the publish-manager queue so a single process (the
      // publish worker) owns publishing.
      expect(publishNodesSpy).not.toHaveBeenCalled()
      expect(rabbitPublishSpy).toHaveBeenCalledWith(
        'publish-manager',
        expect.objectContaining({
          id: 'publish-nodes',
          params: { nodes: ['node1'] },
        }),
      )
    })

    it('should handle tag-upload task', async () => {
      const tagUploadSpy = jest
        .spyOn(UploadsUseCases, 'tagUpload')
        .mockResolvedValue(ok(undefined))

      const task = {
        id: 'tag-upload',
        params: { cid: 'cid123' },
        retriesLeft: 3,
      }

      await processFrontendTask(task)

      expect(tagUploadSpy).toHaveBeenCalledWith('cid123')
    })

    it('should forward ensure-object-published to the dedicated publish queue instead of running it', async () => {
      const ensureObjectPublishedSpy = jest
        .spyOn(NodesUseCases, 'ensureObjectPublished')
        .mockResolvedValue(undefined)
      const rabbitPublishSpy = jest
        .spyOn(Rabbit, 'publish')
        .mockResolvedValue(undefined)

      const task = {
        id: 'ensure-object-published',
        params: { cid: 'cid456' },
        retriesLeft: 3,
      }

      await processFrontendTask(task)

      // ensure-object-published signs on-chain (via publishNodes); the frontend
      // worker must forward it, never run it, to keep publishing single-process.
      expect(ensureObjectPublishedSpy).not.toHaveBeenCalled()
      expect(rabbitPublishSpy).toHaveBeenCalledWith(
        'publish-manager',
        expect.objectContaining({
          id: 'ensure-object-published',
          params: { cid: 'cid456' },
        }),
      )
    })

    it('should forward watch-intent-tx to the payment queue instead of waiting for it', async () => {
      const watchTransactionSpy = jest
        .spyOn(paymentManager, 'watchTransaction')
        .mockResolvedValue(undefined)
      const rabbitPublishSpy = jest
        .spyOn(Rabbit, 'publish')
        .mockResolvedValue(undefined)

      const task = {
        id: 'watch-intent-tx',
        params: {
          txHash: '0xethtxhash',
          paymentMethod: PaymentMethod.USDC_ETH,
        },
        retriesLeft: 2,
      }

      await processFrontendTask(task)

      expect(watchTransactionSpy).not.toHaveBeenCalled()
      expect(rabbitPublishSpy.mock.calls).toEqual([['payment-manager', task]])
    })

    it('should handle reclaim-archived-data task', async () => {
      const reclaimSpy = jest
        .spyOn(ObjectUseCases, 'reclaimArchivedNodeData')
        .mockResolvedValue(undefined)

      const task = {
        id: 'reclaim-archived-data',
        params: {},
        retriesLeft: 3,
      }

      await processFrontendTask(task)

      expect(reclaimSpy).toHaveBeenCalledWith(expect.any(AbortSignal))
    })

    it('should throw error for unknown task', async () => {
      const task = {
        id: 'unknown-task',
        params: {},
        retriesLeft: 3,
      }

      await expect(processFrontendTask(task)).resolves.toBeUndefined()
    })
  })

  describe('processDownloadTask', () => {
    it('should handle async-download-created task', async () => {
      const asyncDownloadSpy = jest
        .spyOn(AsyncDownloadsUseCases, 'asyncDownload')
        .mockResolvedValue(ok(undefined))

      const task = {
        id: 'async-download-created',
        params: { downloadId: 'download123' },
        retriesLeft: 3,
      }

      await processDownloadTask(task)

      expect(asyncDownloadSpy).toHaveBeenCalledWith('download123', expect.any(AbortSignal))
    })

    it('should handle object-archived task', async () => {
      const onObjectArchivedSpy = jest
        .spyOn(ObjectUseCases, 'onObjectArchived')
        .mockResolvedValue(undefined)

      const task = {
        id: 'object-archived',
        params: { cid: 'cid123' },
        retriesLeft: 3,
      }

      await processDownloadTask(task)

      expect(onObjectArchivedSpy).toHaveBeenCalledWith('cid123', expect.any(AbortSignal))
    })

    it('should handle populate-cache task', async () => {
      const populateCachesSpy = jest
        .spyOn(ObjectUseCases, 'populateCaches')
        .mockResolvedValue(undefined)

      const task = {
        id: 'populate-cache',
        params: { cid: 'cid456' },
        retriesLeft: 3,
      }

      await processDownloadTask(task)

      expect(populateCachesSpy).toHaveBeenCalledWith('cid456', expect.any(AbortSignal))
    })

    it('should throw error for unknown download task', async () => {
      const MAX_RETRIES = 3
      const task = {
        id: 'unknown-download',
        params: {},
        retriesLeft: MAX_RETRIES,
      }

      await expect(processDownloadTask(task)).resolves.toBeUndefined()
    })
  })

  describe('processPublishTask', () => {
    it('should handle publish-nodes task', async () => {
      const publishNodesSpy = jest
        .spyOn(OnchainPublisher, 'publishNodes')
        .mockResolvedValue(undefined)

      const task = {
        id: 'publish-nodes',
        params: { nodes: ['node1', 'node2'] },
        retriesLeft: 3,
      }

      await processPublishTask(task)

      expect(publishNodesSpy).toHaveBeenCalledWith(
        ['node1', 'node2'],
        expect.any(AbortSignal),
      )
    })

    it('should handle ensure-object-published task', async () => {
      const ensureObjectPublishedSpy = jest
        .spyOn(NodesUseCases, 'ensureObjectPublished')
        .mockResolvedValue(undefined)

      const task = {
        id: 'ensure-object-published',
        params: { cid: 'cid789' },
        retriesLeft: 3,
      }

      await processPublishTask(task)

      expect(ensureObjectPublishedSpy).toHaveBeenCalledWith(
        'cid789',
        expect.any(AbortSignal),
      )
    })

    it('should resolve without publishing for an unknown task', async () => {
      const publishNodesSpy = jest
        .spyOn(OnchainPublisher, 'publishNodes')
        .mockResolvedValue(undefined)

      const task = {
        id: 'unknown-task',
        params: {},
        retriesLeft: 3,
      }

      await expect(processPublishTask(task)).resolves.toBeUndefined()
      expect(publishNodesSpy).not.toHaveBeenCalled()
    })

    it('retries a failed publish task back onto publish-manager, never the fast lane', async () => {
      jest
        .spyOn(OnchainPublisher, 'publishNodes')
        .mockRejectedValue(new Error('publish boom'))
      const rabbitPublishSpy = jest
        .spyOn(Rabbit, 'publish')
        .mockResolvedValue(undefined)

      const task = {
        id: 'publish-nodes',
        params: { nodes: ['node1'] },
        retriesLeft: 2,
      }

      await processPublishTask(task)

      // The retry must stay on the isolated publish lane, decremented, and must
      // never leak back to task-manager — keeping publishing failures out of the
      // fast frontend lane is the whole point of the dedicated queue.
      expect(rabbitPublishSpy).toHaveBeenCalledWith(
        'publish-manager',
        expect.objectContaining({ id: 'publish-nodes', retriesLeft: 1 }),
      )
      expect(rabbitPublishSpy).not.toHaveBeenCalledWith(
        'task-manager',
        expect.anything(),
      )
    })

    it('routes an exhausted publish task to publish-errors, not the fast lane', async () => {
      jest
        .spyOn(OnchainPublisher, 'publishNodes')
        .mockRejectedValue(new Error('publish boom'))
      const rabbitPublishSpy = jest
        .spyOn(Rabbit, 'publish')
        .mockResolvedValue(undefined)

      const task = {
        id: 'publish-nodes',
        params: { nodes: ['node1'] },
        retriesLeft: 0,
      }

      await processPublishTask(task)

      expect(rabbitPublishSpy).toHaveBeenCalledWith(
        'publish-errors',
        expect.objectContaining({ id: 'publish-nodes' }),
      )
      expect(rabbitPublishSpy).not.toHaveBeenCalledWith(
        'task-manager',
        expect.anything(),
      )
    })
  })

  describe('processPaymentTask', () => {
    it('should handle watch-intent-tx task', async () => {
      const watchTransactionSpy = jest
        .spyOn(paymentManager, 'watchTransaction')
        .mockResolvedValue(undefined)

      const task = {
        id: 'watch-intent-tx',
        params: { txHash: '0xtxhash' },
        retriesLeft: 3,
      }

      await processPaymentTask(task)

      // No payment method on the task, as every task queued before the second
      // chain existed. The schema defaults it to AI3, which is what all of them
      // are — rejecting them would drop watch requests for payments already on
      // chain.
      expect(watchTransactionSpy).toHaveBeenCalledWith(
        '0xtxhash',
        PaymentMethod.AI3_NATIVE,
      )
    })

    it('routes a watch-intent-tx task for a USDC intent to Ethereum', async () => {
      const watchTransactionSpy = jest
        .spyOn(paymentManager, 'watchTransaction')
        .mockResolvedValue(undefined)

      const task = {
        id: 'watch-intent-tx',
        params: {
          txHash: '0xethtxhash',
          paymentMethod: PaymentMethod.USDC_ETH,
        },
        retriesLeft: 3,
      }

      await processPaymentTask(task)

      // A hash is the same 32 bytes on either chain, so the chain has to travel
      // with the task: looked up on Auto EVM, an Ethereum hash does not error,
      // it just never resolves.
      expect(watchTransactionSpy).toHaveBeenCalledWith(
        '0xethtxhash',
        PaymentMethod.USDC_ETH,
      )
    })

    it.each([
      { retriesLeft: 2, queue: 'payment-manager', next: 1 },
      { retriesLeft: 0, queue: 'payment-errors', next: 3 },
    ])(
      'sends a failed task with $retriesLeft retries left to $queue only',
      async ({ retriesLeft, queue, next }) => {
        jest
          .spyOn(paymentManager, 'watchTransaction')
          .mockRejectedValue(new Error('timed out'))
        const rabbitPublishSpy = jest
          .spyOn(Rabbit, 'publish')
          .mockResolvedValue(undefined)

        await processPaymentTask({
          id: 'watch-intent-tx',
          params: { txHash: '0xtxhash' },
          retriesLeft,
        })

        expect(rabbitPublishSpy.mock.calls).toEqual([
          [
            queue,
            expect.objectContaining({
              id: 'watch-intent-tx',
              retriesLeft: next,
            }),
          ],
        ])
      },
    )
  })
})
