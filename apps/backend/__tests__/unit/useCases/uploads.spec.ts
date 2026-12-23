import {
  jest,
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
} from '@jest/globals'
import { UploadsUseCases } from '../../../src/core/uploads/uploads.js'
import { NodesUseCases } from '../../../src/core/objects/nodes.js'
import { ObjectUseCases } from '../../../src/core/objects/object.js'
import { EventRouter } from '../../../src/infrastructure/eventRouter/index.js'
import {
  uploadsRepository,
  type UploadEntry,
} from '../../../src/infrastructure/repositories/uploads/uploads.js'
import { BlockstoreUseCases } from '../../../src/core/uploads/blockstore.js'
import { config } from '../../../src/config.js'
import { ok } from 'neverthrow'
import { stringToCid } from '@autonomys/auto-dag-data'

describe('UploadsUseCases.scheduleNodesPublish', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  it('publishes a single message when nodes < BATCH_SIZE', async () => {
    const cids = Array.from({ length: 10 }, (_, i) => `cid-${i}`)
    jest
      .spyOn(NodesUseCases, 'getUnpublishedCidsByRootCid')
      .mockResolvedValue(cids)
    const publishSpy = jest.spyOn(EventRouter, 'publish').mockReturnValue()

    await UploadsUseCases.scheduleNodesPublish('root-cid')

    expect(publishSpy).toHaveBeenCalledTimes(1)
    const task = publishSpy.mock.calls[0][0] as {
      id: string
      params: { nodes: string[] }
    }
    expect(task.id).toBe('publish-nodes')
    expect(task.params.nodes).toEqual(cids)
  })

  it('publishes a single message when nodes == BATCH_SIZE (50)', async () => {
    const cids = Array.from({ length: 50 }, (_, i) => `cid-${i}`)
    jest
      .spyOn(NodesUseCases, 'getUnpublishedCidsByRootCid')
      .mockResolvedValue(cids)
    const publishSpy = jest.spyOn(EventRouter, 'publish').mockReturnValue()

    await UploadsUseCases.scheduleNodesPublish('root-cid')

    expect(publishSpy).toHaveBeenCalledTimes(1)
    const task = publishSpy.mock.calls[0][0] as { params: { nodes: string[] } }
    expect(task.params.nodes).toHaveLength(50)
  })

  it('splits into ceil(N/50) messages when nodes > BATCH_SIZE', async () => {
    const cids = Array.from({ length: 120 }, (_, i) => `cid-${i}`)
    jest
      .spyOn(NodesUseCases, 'getUnpublishedCidsByRootCid')
      .mockResolvedValue(cids)
    const publishSpy = jest.spyOn(EventRouter, 'publish').mockReturnValue()

    await UploadsUseCases.scheduleNodesPublish('root-cid')

    // 120 nodes → 3 messages: [0..49], [50..99], [100..119]
    expect(publishSpy).toHaveBeenCalledTimes(3)
    const calls = publishSpy.mock.calls as { params: { nodes: string[] } }[][]
    expect(calls[0][0].params.nodes).toHaveLength(50)
    expect(calls[1][0].params.nodes).toHaveLength(50)
    expect(calls[2][0].params.nodes).toHaveLength(20)
  })

  it('publishes no messages when there are no nodes', async () => {
    jest
      .spyOn(NodesUseCases, 'getUnpublishedCidsByRootCid')
      .mockResolvedValue([])
    const publishSpy = jest.spyOn(EventRouter, 'publish').mockReturnValue()

    await UploadsUseCases.scheduleNodesPublish('root-cid')

    expect(publishSpy).not.toHaveBeenCalled()
  })

  it('preserves CID ordering across batches', async () => {
    const cids = Array.from({ length: 75 }, (_, i) => `cid-${i}`)
    jest
      .spyOn(NodesUseCases, 'getUnpublishedCidsByRootCid')
      .mockResolvedValue(cids)
    const publishSpy = jest.spyOn(EventRouter, 'publish').mockReturnValue()

    await UploadsUseCases.scheduleNodesPublish('root-cid')

    expect(publishSpy).toHaveBeenCalledTimes(2)
    const calls = publishSpy.mock.calls as { params: { nodes: string[] } }[][]
    const allPublished = [
      ...calls[0][0].params.nodes,
      ...calls[1][0].params.nodes,
    ]
    expect(allPublished).toEqual(cids)
  })

  it('uses root cid to look up nodes', async () => {
    const getCidsSpy = jest
      .spyOn(NodesUseCases, 'getUnpublishedCidsByRootCid')
      .mockResolvedValue(['cid-0'])
    jest.spyOn(EventRouter, 'publish').mockReturnValue()

    await UploadsUseCases.scheduleNodesPublish('my-root-cid')

    expect(getCidsSpy).toHaveBeenCalledWith('my-root-cid')
  })
})

describe('UploadsUseCases.tagUpload', () => {
  const cid = 'file-cid'
  let addTagSpy: jest.SpiedFunction<typeof ObjectUseCases.addTag>
  let publishSpy: jest.SpiedFunction<typeof EventRouter.publish>

  beforeEach(() => {
    jest.replaceProperty(config.params, 'forbiddenExtensions', ['exe', 'bin'])
    addTagSpy = jest.spyOn(ObjectUseCases, 'addTag').mockResolvedValue()
    jest
      .spyOn(NodesUseCases, 'getUnpublishedCidsByRootCid')
      .mockResolvedValue([cid])
    publishSpy = jest.spyOn(EventRouter, 'publish').mockReturnValue()
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  const tagFile = (name: string) => {
    jest.spyOn(ObjectUseCases, 'getMetadata').mockResolvedValue(
      ok({
        type: 'file',
        dataCid: cid,
        name,
        totalSize: BigInt(1),
        totalChunks: 1,
        chunks: [],
      }),
    )
    return UploadsUseCases.tagUpload(cid)
  }

  it.each(['setup.exe', 'SETUP.EXE', 'firmware.Bin', 'archive.tar.exe'])(
    'tags %s as insecure',
    async (name) => {
      await tagFile(name)
      expect(addTagSpy).toHaveBeenCalledWith(cid, 'insecure')
    },
  )

  it.each([
    'photo.x',
    'notes.e',
    'setup.exe.txt',
    'exe',
    'README',
    'trailing.',
  ])('does not tag %s', async (name) => {
    await tagFile(name)
    expect(addTagSpy).not.toHaveBeenCalled()
  })

  it.each(['notes.[v2', 'scan.(1', 'x.*'])(
    'schedules publishing for %s',
    async (name) => {
      const result = await tagFile(name)
      expect(result.isOk()).toBe(true)
      expect(addTagSpy).not.toHaveBeenCalled()
      expect(publishSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'publish-nodes',
          params: { nodes: [cid] },
        }),
      )
    },
  )
})

describe('UploadsUseCases.processMigration', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  it('migrates uploads of the same root one at a time', async () => {
    jest
      .spyOn(uploadsRepository, 'getUploadEntryById')
      .mockImplementation(
        async (id) => ({ id, root_upload_id: id }) as UploadEntry,
      )
    // Both uploads hold the same content, so they share a root.
    jest
      .spyOn(BlockstoreUseCases, 'getUploadCID')
      .mockResolvedValue(
        stringToCid(
          'bafkr6icio4rqi75syx2xkxwmnnnwx3gzmnbjmtnqoydtfcxrjuqvvxxs4u',
        ),
      )
    jest
      .spyOn(uploadsRepository, 'deleteEntriesByRootUploadId')
      .mockResolvedValue([])
    jest.spyOn(EventRouter, 'publish').mockReturnValue()

    // Hold the first run inside its migration, so the root stays busy.
    let started: () => void = () => {}
    const firstStarted = new Promise<void>((resolve) => (started = resolve))
    let release: () => void = () => {}
    const released = new Promise<void>((resolve) => (release = resolve))
    const migrate = jest
      .spyOn(NodesUseCases, 'migrateFromBlockstoreToNodesTable')
      .mockImplementationOnce(async () => {
        started()
        await released
      })
      .mockResolvedValue()

    const first = UploadsUseCases.processMigration('upload-1')
    await firstStarted
    // Another upload of the same content waits for the first to finish.
    let secondDone = false
    const second = UploadsUseCases.processMigration('upload-2').then(() => {
      secondDone = true
    })
    // A redelivery of the running upload and of the waiting one are skipped.
    await UploadsUseCases.processMigration('upload-1')
    await UploadsUseCases.processMigration('upload-2')
    expect(migrate).toHaveBeenCalledTimes(1)
    expect(secondDone).toBe(false)

    release()
    await expect(first).resolves.toBeUndefined()
    await second
    expect(migrate).toHaveBeenCalledTimes(2)
    expect(migrate).toHaveBeenLastCalledWith('upload-2')

    // With both done, a later run for the same root proceeds at once.
    await expect(
      UploadsUseCases.processMigration('upload-2'),
    ).resolves.toBeUndefined()
    expect(migrate).toHaveBeenCalledTimes(3)
    expect(migrate).toHaveBeenLastCalledWith('upload-2')
  })
})
