import {
  jest,
  describe,
  it,
  expect,
  beforeAll,
  beforeEach,
  afterAll,
} from '@jest/globals'
import { createServer } from 'http'
import { AddressInfo } from 'net'
import { Channel, ChannelModel, connect } from 'amqplib'
import { ok } from 'neverthrow'
import { PaymentMethod } from '@auto-drive/models'

jest.setTimeout(60_000)

const PREFETCH = 3

const tick = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const waitFor = async (
  predicate: () => boolean | Promise<boolean>,
  timeout = 20_000,
) => {
  for (let waited = 0; waited < timeout; waited += 50) {
    if (await predicate()) return true
    await tick(50)
  }
  return predicate()
}

const txHash = (n: number) => `0x${n.toString(16).padStart(64, '0')}`

/**
 * Stands in for the Auto EVM node. Until `mined` is set, no transaction has a
 * receipt, so every watch task keeps waiting.
 */
const node = {
  mined: false,
  block: 1,
  watched: new Set<string>(),
  confirmed: new Set<string>(),
}

const answer = ({ method, params }: { method: string; params: string[] }) => {
  if (method === 'eth_blockNumber') return `0x${(node.block++).toString(16)}`
  const [hash] = params
  if (method === 'eth_getTransactionReceipt') {
    node.watched.add(hash)
    if (node.mined) node.confirmed.add(hash)
  }
  return node.mined
    ? { hash, transactionHash: hash, blockNumber: '0x1', logs: [] }
    : null
}

const nodeServer = createServer(async (req, res) => {
  let body = ''
  for await (const chunk of req) body += chunk
  const request = JSON.parse(body)
  res.setHeader('content-type', 'application/json')
  res.end(
    JSON.stringify({ jsonrpc: '2.0', id: request.id, result: answer(request) }),
  )
})
await new Promise<void>((resolve) => nodeServer.listen(0, '127.0.0.1', resolve))

process.env.EVM_CHAIN_ENDPOINT = `http://127.0.0.1:${(nodeServer.address() as AddressInfo).port}`
process.env.EVM_CHAIN_CONFIRMATIONS = '1'
process.env.RABBITMQ_PREFETCH = String(PREFETCH)

const { EventRouter } = await import(
  '../../src/infrastructure/eventRouter/index.js'
)
const { createTask } = await import(
  '../../src/infrastructure/eventRouter/tasks.js'
)
const { Rabbit } = await import('../../src/infrastructure/drivers/rabbit.js')
const { UploadsUseCases } = await import('../../src/core/uploads/uploads.js')

const watchTask = (n: number) =>
  createTask({
    id: 'watch-intent-tx',
    params: { txHash: txHash(n), paymentMethod: PaymentMethod.AI3_NATIVE },
  })

describe('Payment queue', () => {
  let inspector: ChannelModel
  let inspectorChannel: Channel

  const ready = async (queue: string) =>
    (await inspectorChannel.checkQueue(queue)).messageCount

  beforeAll(async () => {
    inspector = await connect(process.env.RABBITMQ_URL!)
    inspectorChannel = await inspector.createChannel()
  })

  beforeEach(async () => {
    for (const queue of ['task-manager', 'payment-manager']) {
      await inspectorChannel.assertQueue(queue)
      await inspectorChannel.purgeQueue(queue)
    }
    node.mined = false
    node.watched.clear()
    node.confirmed.clear()
  })

  afterAll(async () => {
    await Rabbit.close().catch(() => undefined)
    await inspector.close()
    nodeServer.close()
  })

  it('passes on a payment wait that is still on task-manager', async () => {
    EventRouter.listenFrontendEvents()

    await Rabbit.publish('task-manager', watchTask(1))

    expect(
      await waitFor(async () => (await ready('payment-manager')) === 1),
    ).toBe(true)
    expect(await ready('task-manager')).toBe(0)
    expect(node.watched.size).toBe(0)
  })

  it('handles other tasks while every payment slot is waiting', async () => {
    const tagUpload = jest
      .spyOn(UploadsUseCases, 'tagUpload')
      .mockResolvedValue(ok(undefined))

    EventRouter.listenFrontendEvents()
    EventRouter.listenPaymentEvents()
    // One more than can be handled at a time.
    EventRouter.publish(
      Array.from({ length: PREFETCH + 1 }, (_, i) => watchTask(i + 2)),
    )
    expect(
      await waitFor(
        async () =>
          node.watched.size === PREFETCH &&
          (await ready('payment-manager')) === 1,
      ),
    ).toBe(true)

    EventRouter.publish(createTask({ id: 'tag-upload', params: { cid: 'a' } }))

    expect(await waitFor(() => tagUpload.mock.calls.length === 1)).toBe(true)
    // The payment waits were still running at that point.
    expect(node.watched.size).toBe(PREFETCH)

    node.mined = true
    expect(await waitFor(() => node.confirmed.size === PREFETCH + 1)).toBe(true)
  })
})
