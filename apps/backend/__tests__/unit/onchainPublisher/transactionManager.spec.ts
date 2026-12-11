import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from '@jest/globals'
import type { ApiPromise } from '@polkadot/api'
import type { SubmittableExtrinsic } from '@polkadot/api/types'
import type { KeyringPair } from '@polkadot/keyring/types'
import { cryptoWaitReady } from '../../../src/shared/utils/polkadot.js'
import {
  submitTransaction,
  createTransactionManager,
} from '../../../src/infrastructure/services/upload/onchainPublisher/transactionManager.js'
import {
  createAccountManager,
  NoFundedSignerError,
} from '../../../src/infrastructure/services/upload/onchainPublisher/accounts.js'
import { config } from '../../../src/config.js'
import { slackNotifier } from '../../../src/infrastructure/services/slack/index.js'

/**
 * Unit tests for the confirmation watch in `submitTransaction`, focused on the
 * poll fallback that cures the "stuck in publishing" incident: confirmation
 * must still complete when the new-heads subscription goes silent (e.g. after a
 * WebSocket reconnect), and a subscription that fails to open must no longer
 * fail the transaction. The polkadot `api` and the extrinsic are mocked; fake
 * timers drive the poll interval deterministically.
 */

const TX_HASH = '0xtx'
const INCLUSION_HASH = '0xincl'
const INCLUSION_NUMBER = 100
const REORG_HASH = '0xreorg'
const KEYPAIR = {} as unknown as KeyringPair

// A head high enough that the confirmation depth is reached in a single check.
const HEAD_AT_DEPTH = INCLUSION_NUMBER + config.chain.confirmationDepth

type HeadHandler = (header: { number: { toNumber: () => number } }) => unknown
type SubscribeImpl = (cb: HeadHandler) => Promise<() => void>

const makeApi = (opts: {
  subscribe: SubscribeImpl
  headNumber: number
  canonicalHash?: string
}) => {
  const { subscribe, headNumber, canonicalHash = INCLUSION_HASH } = opts
  return {
    once: jest.fn(),
    off: jest.fn(),
    registry: {
      findMetaError: () => ({ section: 'x', name: 'y', docs: ['z'] }),
    },
    rpc: {
      chain: {
        // Resolves the inclusion block number for the hash reported by isInBlock.
        getBlock: jest.fn(async () => ({
          block: { header: { number: { toNumber: () => INCLUSION_NUMBER } } },
        })),
        subscribeNewHeads: jest.fn(subscribe),
        // The poll fallback's head source — a fresh request each tick.
        getHeader: jest.fn(async () => ({
          number: { toNumber: () => headNumber },
        })),
        // Canonical block hash at the inclusion height (== inclusion hash unless
        // a reorg is being simulated).
        getBlockHash: jest.fn(async () => ({ toString: () => canonicalHash })),
      },
    },
  }
}

const makeTransaction = () => {
  let statusCb: ((result: unknown) => unknown) | undefined
  const signAndSend = jest.fn(
    (_keyPair: unknown, _opts: unknown, cb: (result: unknown) => unknown) => {
      statusCb = cb
      return Promise.resolve(() => {})
    },
  )
  const tx = { hash: { toString: () => TX_HASH }, signAndSend }
  // Simulate the extrinsic reaching a block (inclusion).
  const triggerInBlock = () => {
    if (!statusCb) throw new Error('signAndSend was not called')
    return statusCb({
      status: {
        isInBlock: true,
        isInvalid: false,
        isUsurped: false,
        type: 'InBlock',
        asInBlock: { toString: () => INCLUSION_HASH },
      },
    })
  }
  return { tx, triggerInBlock }
}

const run = (
  api: ReturnType<typeof makeApi>,
  tx: ReturnType<typeof makeTransaction>['tx'],
) =>
  submitTransaction(
    api as unknown as ApiPromise,
    KEYPAIR,
    tx as unknown as SubmittableExtrinsic<'promise'>,
    0,
  )

describe('submitTransaction — confirmation watch', () => {
  afterEach(() => {
    jest.useRealTimers()
    jest.restoreAllMocks()
  })

  it('confirms via the poll fallback when the subscription never delivers a head', async () => {
    jest.useFakeTimers()
    // Silent subscription: returns an unsub but never invokes the callback,
    // simulating a WS subscription that went dead after a reconnect.
    const api = makeApi({
      subscribe: async () => () => {},
      headNumber: HEAD_AT_DEPTH,
    })
    const { tx, triggerInBlock } = makeTransaction()

    const result = run(api, tx)
    await triggerInBlock()

    // No head is ever pushed; only the poll can move this forward.
    await jest.advanceTimersByTimeAsync(
      config.chain.confirmationPollIntervalMs * 2,
    )

    await expect(result).resolves.toMatchObject({
      success: true,
      status: 'InBlock',
      blockNumber: INCLUSION_NUMBER,
      blockHash: INCLUSION_HASH,
    })
    expect(api.rpc.chain.getHeader).toHaveBeenCalled()

    // The poll interval is torn down on resolution: further time does not poll.
    const polls = api.rpc.chain.getHeader.mock.calls.length
    await jest.advanceTimersByTimeAsync(
      config.chain.confirmationPollIntervalMs * 3,
    )
    expect(api.rpc.chain.getHeader.mock.calls.length).toBe(polls)
  })

  it('does not fail the tx when the subscription cannot be opened — the poll still confirms', async () => {
    jest.useFakeTimers()
    // subscribeNewHeads rejects. Before the fix this resolved ConfirmationError
    // immediately (→ nonce resync → same-nonce retry, a step in the incident
    // loop); now the poll fallback carries the tx to confirmation.
    const api = makeApi({
      subscribe: async () => {
        throw new Error('subscription failed to open')
      },
      headNumber: HEAD_AT_DEPTH,
    })
    const { tx, triggerInBlock } = makeTransaction()

    const result = run(api, tx)
    await triggerInBlock()
    await jest.advanceTimersByTimeAsync(
      config.chain.confirmationPollIntervalMs * 2,
    )

    await expect(result).resolves.toMatchObject({
      success: true,
      status: 'InBlock',
    })
  })

  it('still confirms via the new-heads subscription (primary path unchanged)', async () => {
    jest.useFakeTimers()
    let headCb: HeadHandler | undefined
    const api = makeApi({
      subscribe: async (cb) => {
        headCb = cb
        return () => {}
      },
      headNumber: 0, // getHeader is unused on the subscription path
    })
    const { tx, triggerInBlock } = makeTransaction()

    const result = run(api, tx)
    await triggerInBlock()

    // Push a head at confirmation depth through the subscription — no poll tick.
    await headCb!({ number: { toNumber: () => HEAD_AT_DEPTH } })

    await expect(result).resolves.toMatchObject({
      success: true,
      status: 'InBlock',
      blockNumber: INCLUSION_NUMBER,
    })
    expect(api.rpc.chain.getHeader).not.toHaveBeenCalled()
  })

  it('resolves Reorged when the inclusion block is no longer canonical at depth', async () => {
    jest.useFakeTimers()
    const api = makeApi({
      subscribe: async () => () => {},
      headNumber: HEAD_AT_DEPTH,
      canonicalHash: REORG_HASH, // chain reports a different block at the height
    })
    const { tx, triggerInBlock } = makeTransaction()

    const result = run(api, tx)
    await triggerInBlock()
    await jest.advanceTimersByTimeAsync(
      config.chain.confirmationPollIntervalMs * 2,
    )

    await expect(result).resolves.toMatchObject({
      success: false,
      status: 'Reorged',
    })
  })
})

describe('submitTransaction signing options', () => {
  it('signs an immortal transaction with the registered nonce', async () => {
    const api = makeApi({ subscribe: async () => () => {}, headNumber: 0 })
    const { tx } = makeTransaction()
    const controller = new AbortController()

    const result = submitTransaction(
      api as unknown as ApiPromise,
      KEYPAIR,
      tx as unknown as SubmittableExtrinsic<'promise'>,
      7,
      controller.signal,
    )

    expect(tx.signAndSend).toHaveBeenCalledWith(
      KEYPAIR,
      { nonce: 7, era: 0 },
      expect.any(Function),
    )

    controller.abort()
    await expect(result).resolves.toMatchObject({ status: 'Aborted' })
  })
})

describe('createTransactionManager submission pacing', () => {
  const signer = {
    address: '5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY',
  } as KeyringPair
  const originalMaxSubmissionsPerBlock =
    config.publishing.maxSubmissionsPerBlock
  const originalMaxConcurrentUploads = config.params.maxConcurrentUploads
  // Captured before fake timers replace it, to let promise chains settle
  const realSetImmediate = setImmediate
  const settle = async () => {
    for (let i = 0; i < 5; i++) {
      await new Promise((resolve) => realSetImmediate(resolve))
    }
  }

  beforeAll(async () => {
    await cryptoWaitReady()
  })

  beforeEach(() => {
    jest.useFakeTimers()
    config.params.maxConcurrentUploads = 40
  })

  afterEach(() => {
    jest.useRealTimers()
    config.publishing.maxSubmissionsPerBlock = originalMaxSubmissionsPerBlock
    config.params.maxConcurrentUploads = originalMaxConcurrentUploads
  })

  // Submitted transactions never reach a block, so each one holds its slot
  // until its task is aborted
  const createManager = (
    maxSubmissionsPerBlock: number,
    { sendCurrentHeadOnSubscribe = true } = {},
  ) => {
    config.publishing.maxSubmissionsPerBlock = maxSubmissionsPerBlock
    let headNumber = 0
    const header = (number: number) => ({ number: { toNumber: () => number } })
    const headCallbacks: HeadHandler[] = []
    const statusCallbacks: Array<(result: unknown) => unknown> = []
    const signAndSend = jest.fn(
      async (
        _keyPair: unknown,
        _opts: unknown,
        cb: (result: unknown) => unknown,
      ) => {
        statusCallbacks.push(cb)
        return () => {}
      },
    )
    const api = {
      tx: {
        system: {
          remark: jest.fn(() => ({
            hash: { toString: () => TX_HASH },
            signAndSend,
          })),
        },
      },
      rpc: {
        chain: {
          subscribeNewHeads: jest.fn(async (cb: HeadHandler) => {
            headCallbacks.push(cb)
            // A node first sends the head that is already current
            if (sendCurrentHeadOnSubscribe) {
              void Promise.resolve().then(() => cb(header(headNumber)))
            }
            return () => {}
          }),
          getHeader: jest.fn(async () => header(headNumber)),
        },
      },
      once: jest.fn(),
      off: jest.fn(),
    }
    let nextNonce = 0
    const accountManager = {
      registerTransaction: jest.fn(async () => ({
        account: signer,
        nonce: nextNonce++,
      })),
      releaseNonce: jest.fn(async () => {}),
      markUnfunded: jest.fn(async () => {}),
      resyncAccount: jest.fn(async () => {}),
      refreshBalances: jest.fn(async () => {}),
      getAccountStates: jest.fn(() => new Map()),
      stop: jest.fn(),
    }
    const txManager = createTransactionManager(
      api as unknown as ApiPromise,
      accountManager as unknown as Awaited<
        ReturnType<typeof createAccountManager>
      >,
    )

    const submit = (count: number) => {
      const controller = new AbortController()
      const results = txManager.submit(
        Array.from({ length: count }, (_, i) => ({
          module: 'system',
          method: 'remark',
          params: [`tx-${i}`],
        })),
        controller.signal,
      )
      return { controller, results }
    }

    const pushHead = async (number = headNumber + 1) => {
      headNumber = number
      for (const cb of headCallbacks) cb(header(number))
      await settle()
    }

    // A new block the subscription does not report
    const advanceChainSilently = () => {
      headNumber++
    }

    const sentNonces = () =>
      signAndSend.mock.calls.map(([, opts]) => (opts as { nonce: number }).nonce)

    // Settles every submitted transaction at once, freeing their slots together
    const failSubmitted = async () => {
      for (const cb of statusCallbacks.splice(0)) {
        cb({
          status: {
            isInBlock: false,
            isInvalid: true,
            isUsurped: false,
            type: 'Invalid',
          },
        })
      }
      await settle()
    }

    return {
      api,
      accountManager,
      signAndSend,
      submit,
      pushHead,
      advanceChainSilently,
      sentNonces,
      failSubmitted,
    }
  }

  it.each([4, 3])(
    'submits a burst of 40 in ceil(40 / K) rounds of K, one per new head (K=%d)',
    async (perBlock) => {
      const { signAndSend, submit, pushHead } = createManager(perBlock)
      const { controller, results } = submit(40)
      await settle()

      const rounds = [signAndSend.mock.calls.length]
      while (signAndSend.mock.calls.length < 40 && rounds.length < 50) {
        const before = signAndSend.mock.calls.length
        await pushHead()
        rounds.push(signAndSend.mock.calls.length - before)
      }

      const expectedRounds = Math.ceil(40 / perBlock)
      expect(rounds).toHaveLength(expectedRounds)
      expect(rounds.slice(0, -1)).toEqual(
        Array(expectedRounds - 1).fill(perBlock),
      )
      expect(rounds.at(-1)).toBe(40 - perBlock * (expectedRounds - 1))

      controller.abort()
      await results
    },
  )

  it('still submits only K at once when a burst follows an idle spell of several heads', async () => {
    const { signAndSend, submit, pushHead } = createManager(4)
    const first = submit(1)
    await settle()
    for (let i = 0; i < 5; i++) await pushHead()

    const burst = submit(40)
    await settle()
    expect(signAndSend).toHaveBeenCalledTimes(1 + 4)

    first.controller.abort()
    burst.controller.abort()
    await Promise.all([first.results, burst.results])
  })

  it('spreads submissions when all slots free on the same head', async () => {
    config.params.maxConcurrentUploads = 8
    const { signAndSend, submit, pushHead, failSubmitted } = createManager(4)
    const { controller, results } = submit(16)
    await settle()
    await pushHead()
    expect(signAndSend).toHaveBeenCalledTimes(8)

    await failSubmitted()
    await pushHead()
    expect(signAndSend).toHaveBeenCalledTimes(12)
    await pushHead()
    expect(signAndSend).toHaveBeenCalledTimes(16)

    controller.abort()
    await results
  })

  it('releases no round for a head it has already seen, such as the current one sent on subscribing', async () => {
    const { signAndSend, submit, pushHead } = createManager(4, {
      sendCurrentHeadOnSubscribe: false,
    })
    const { controller, results } = submit(12)
    await settle()
    expect(signAndSend).toHaveBeenCalledTimes(4)

    // The current head, arriving after the starting allowance is spent
    await pushHead(0)
    expect(signAndSend).toHaveBeenCalledTimes(4)
    // The same head again, as after resubscribing
    await pushHead(0)
    expect(signAndSend).toHaveBeenCalledTimes(4)

    await pushHead()
    expect(signAndSend).toHaveBeenCalledTimes(8)

    controller.abort()
    await results
  })

  it.each([1, 2, 9])(
    'submits K per head in nonce order, holding no nonce back, when nonce registration is held up across %d head(s)',
    async (heldHeads) => {
      const { accountManager, submit, pushHead, sentNonces } = createManager(4)
      let resume!: () => void
      const held = new Promise<void>((resolve) => (resume = resolve))
      const register =
        accountManager.registerTransaction.getMockImplementation()!
      accountManager.registerTransaction.mockImplementation(async () => {
        await held
        return register()
      })
      const { controller, results } = submit(40)
      await settle()
      for (let i = 0; i < heldHeads; i++) await pushHead()
      // The places of the four still registering are kept for them
      expect(accountManager.registerTransaction).toHaveBeenCalledTimes(4)

      resume()
      await settle()
      expect(sentNonces()).toEqual([0, 1, 2, 3])
      for (let round = 1; round <= heldHeads; round++) {
        await pushHead()
        expect(sentNonces()).toEqual(
          Array.from({ length: 4 * (round + 1) }, (_, nonce) => nonce),
        )
        expect(accountManager.registerTransaction).toHaveBeenCalledTimes(
          sentNonces().length,
        )
      }

      controller.abort()
      await results
    },
  )

  it('counts a submission that finishes registering after a head against the new round', async () => {
    const { accountManager, submit, pushHead, sentNonces } = createManager(1)
    let resume!: () => void
    const held = new Promise<void>((resolve) => (resume = resolve))
    const register = accountManager.registerTransaction.getMockImplementation()!
    accountManager.registerTransaction.mockImplementationOnce(async () => {
      await held
      return register()
    })
    const first = submit(1)
    await settle()
    await pushHead()
    resume()
    await settle()
    expect(sentNonces()).toEqual([0])

    const second = submit(1)
    await settle()
    expect(sentNonces()).toEqual([0])
    await pushHead()
    expect(sentNonces()).toEqual([0, 1])

    first.controller.abort()
    second.controller.abort()
    await Promise.all([first.results, second.results])
  })

  it('gives a kept place back when registration fails after a head', async () => {
    const { accountManager, submit, pushHead, sentNonces } = createManager(1)
    let fail!: (error: Error) => void
    accountManager.registerTransaction.mockImplementationOnce(
      () => new Promise((_, reject) => (fail = reject)) as never,
    )
    const { controller, results } = submit(2)
    await settle()
    await pushHead()
    expect(sentNonces()).toEqual([])

    fail(new Error('Failed to read the on-chain nonce'))
    await settle()
    expect(sentNonces()).toEqual([0])

    controller.abort()
    await results
  })

  it('resends at once on another wallet when the node refuses a submission for fees in the same round', async () => {
    const { accountManager, signAndSend, submit, pushHead, sentNonces } =
      createManager(1)
    signAndSend.mockRejectedValueOnce(
      new Error('1010: Invalid Transaction: Inability to pay some fees'),
    )
    const { controller, results } = submit(2)
    await settle()
    expect(accountManager.markUnfunded).toHaveBeenCalledTimes(1)
    expect(sentNonces()).toEqual([0, 1])

    await pushHead()
    expect(sentNonces()).toEqual([0, 1, 2])

    controller.abort()
    await results
  })

  it('waits for a place before taking a nonce to resend when a head arrives before the node refuses a submission for fees', async () => {
    const { accountManager, signAndSend, submit, pushHead, sentNonces } =
      createManager(1)
    let refuse!: (error: Error) => void
    signAndSend.mockImplementationOnce(
      () => new Promise((_, reject) => (refuse = reject)) as never,
    )
    const { controller, results } = submit(3)
    await settle()
    await pushHead()
    expect(sentNonces()).toEqual([0, 1])

    refuse(new Error('1010: Invalid Transaction: Inability to pay some fees'))
    await settle()
    expect(accountManager.markUnfunded).toHaveBeenCalledTimes(1)
    expect(sentNonces()).toEqual([0, 1])
    expect(accountManager.registerTransaction).toHaveBeenCalledTimes(2)

    await pushHead()
    expect(sentNonces()).toEqual([0, 1, 2])
    await pushHead()
    expect(sentNonces()).toEqual([0, 1, 2, 3])

    controller.abort()
    await results
  })

  it('follows new heads by polling when the subscription stops delivering', async () => {
    const { signAndSend, submit, advanceChainSilently } = createManager(4)
    const { controller, results } = submit(12)
    await settle()
    expect(signAndSend).toHaveBeenCalledTimes(4)

    advanceChainSilently()
    await jest.advanceTimersByTimeAsync(config.chain.confirmationPollIntervalMs)
    await settle()
    expect(signAndSend).toHaveBeenCalledTimes(8)

    controller.abort()
    await results
  })

  it('takes no nonce for transactions of an aborted task still waiting for a slot when K is 0', async () => {
    config.params.maxConcurrentUploads = 2
    const { accountManager, signAndSend, submit } = createManager(0)
    const { controller, results } = submit(5)
    await settle()
    expect(signAndSend).toHaveBeenCalledTimes(2)

    controller.abort()
    await expect(results).resolves.toEqual(
      Array(5).fill(expect.objectContaining({ status: 'Aborted' })),
    )
    expect(accountManager.registerTransaction).toHaveBeenCalledTimes(2)
    expect(accountManager.resyncAccount).toHaveBeenCalledTimes(2)
  })

  it('submits all 40 at once and opens no head subscription when K is 0', async () => {
    const { api, signAndSend, submit } = createManager(0)
    const { controller, results } = submit(40)
    await settle()

    expect(signAndSend).toHaveBeenCalledTimes(40)
    expect(api.rpc.chain.subscribeNewHeads).not.toHaveBeenCalled()

    controller.abort()
    await results
  })

  it('releases the next round on the fallback timer when no head arrives, measured from the last head', async () => {
    const { signAndSend, submit, pushHead } = createManager(4)
    const { controller, results } = submit(16)
    await settle()
    expect(signAndSend).toHaveBeenCalledTimes(4)

    await jest.advanceTimersByTimeAsync(29_999)
    await settle()
    expect(signAndSend).toHaveBeenCalledTimes(4)

    await jest.advanceTimersByTimeAsync(1)
    await settle()
    expect(signAndSend).toHaveBeenCalledTimes(8)

    await jest.advanceTimersByTimeAsync(15_000)
    await pushHead()
    expect(signAndSend).toHaveBeenCalledTimes(12)

    await jest.advanceTimersByTimeAsync(15_000)
    await settle()
    expect(signAndSend).toHaveBeenCalledTimes(12)

    await jest.advanceTimersByTimeAsync(15_000)
    await settle()
    expect(signAndSend).toHaveBeenCalledTimes(16)

    controller.abort()
    await results
  })

  it('lets transactions of an aborted task leave the queue without using up the allowance or a nonce', async () => {
    const { accountManager, signAndSend, submit, pushHead } = createManager(1)
    const aborted = submit(3)
    await settle()
    const waiting = submit(1)
    await settle()
    expect(signAndSend).toHaveBeenCalledTimes(1)

    aborted.controller.abort()
    await expect(aborted.results).resolves.toEqual(
      Array(3).fill(expect.objectContaining({ status: 'Aborted' })),
    )
    expect(signAndSend).toHaveBeenCalledTimes(1)
    expect(accountManager.registerTransaction).toHaveBeenCalledTimes(1)
    expect(accountManager.resyncAccount).toHaveBeenCalledTimes(1)

    await pushHead()
    expect(signAndSend).toHaveBeenCalledTimes(2)

    waiting.controller.abort()
    await waiting.results
  })
})

describe('createTransactionManager — submission reroute and error recovery', () => {
  const alice = {
    address: '5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY',
  } as KeyringPair
  const bob = {
    address: '5FHneW46xGXgs5mUiveU4sbTyGBzmstUspZC92UhjJM694ty',
  } as KeyringPair

  it('reroutes to another wallet within the same submit when encountering 1010 / InsufficientFunds', async () => {
    const mockExtrinsic = {
      hash: { toString: (): string => '0xtx' },
      signAndSend: jest.fn(
        (pair: KeyringPair, _opts: unknown, cb: (res: unknown) => unknown) => {
          if (pair.address === alice.address) {
            // Alice fails with 1010 Inability to pay fees
            return Promise.reject(
              new Error(
                '1010: Invalid Transaction: Inability to pay some fees',
              ),
            )
          }
          // Bob succeeds
          setTimeout(() => {
            cb({
              status: {
                isInBlock: true,
                isInvalid: false,
                isUsurped: false,
                type: 'InBlock',
                asInBlock: { toString: (): string => INCLUSION_HASH },
              },
            })
          }, 10)
          return Promise.resolve(() => {})
        },
      ),
    }

    const mockApi = {
      tx: {
        system: {
          remark: jest.fn(() => mockExtrinsic),
        },
      },
      registry: {
        findMetaError: () => ({ section: 'x', name: 'y', docs: ['z'] }),
      },
      rpc: {
        chain: {
          getBlock: jest.fn(async () => ({
            block: { header: { number: { toNumber: () => INCLUSION_NUMBER } } },
          })),
          subscribeNewHeads: jest.fn(
            async (cb: (header: unknown) => unknown) => {
              setTimeout(() => {
                cb({ number: { toNumber: () => HEAD_AT_DEPTH } })
              }, 20)
              return () => {}
            },
          ),
          getHeader: jest.fn(async () => ({
            number: { toNumber: () => HEAD_AT_DEPTH },
          })),
          getBlockHash: jest.fn(async () => ({
            toString: (): string => INCLUSION_HASH,
          })),
        },
      },
      once: jest.fn(),
      off: jest.fn(),
    } as unknown as ApiPromise

    let currentRegistration = 0
    const registrations = [
      { account: alice, nonce: 1 },
      { account: bob, nonce: 2 },
    ]

    const mockAccountManager = {
      registerTransaction: jest.fn(async () => {
        const reg = registrations[currentRegistration]
        currentRegistration = Math.min(
          currentRegistration + 1,
          registrations.length - 1,
        )
        return reg
      }),
      releaseNonce: jest.fn(),
      markUnfunded: jest.fn(async () => {}),
      resyncAccount: jest.fn(async () => {}),
      refreshBalances: jest.fn(async () => {}),
      getAccountStates: jest.fn(() => new Map()),
      stop: jest.fn(),
    }

    const txManager = createTransactionManager(
      mockApi,
      mockAccountManager as unknown as Awaited<
        ReturnType<typeof createAccountManager>
      >,
    )
    const results = await txManager.submit([
      {
        module: 'system',
        method: 'remark',
        params: ['test'],
      },
    ])

    expect(results).toHaveLength(1)
    expect(results[0].success).toBe(true)
    expect(results[0].status).toBe('InBlock')
    expect(mockAccountManager.markUnfunded).toHaveBeenCalledWith(alice.address)
    expect(mockAccountManager.registerTransaction).toHaveBeenCalledTimes(2)
  })

  it('resyncs nonce and keeps wallet when encountering 1010: Invalid Transaction: Transaction is outdated', async () => {
    const outdatedError = new Error(
      '1010: Invalid Transaction: Transaction is outdated',
    )
    const mockExtrinsic = {
      hash: { toString: (): string => '0xtx' },
      signAndSend: jest.fn(
        (_pair: KeyringPair, _opts: unknown, cb: (res: unknown) => unknown) => {
          setTimeout(() => {
            cb({
              status: {
                isInBlock: false,
                isInvalid: false,
                isUsurped: false,
                type: 'Future',
              },
            })
          }, 10)
          return Promise.reject(outdatedError)
        },
      ),
    }

    const mockApi = {
      tx: {
        system: {
          remark: jest.fn(() => mockExtrinsic),
        },
      },
      registry: {
        findMetaError: () => ({ section: 'x', name: 'y', docs: ['z'] }),
      },
      rpc: {
        chain: {
          getBlock: jest.fn(),
          subscribeNewHeads: jest.fn(),
          getHeader: jest.fn(),
          getBlockHash: jest.fn(),
        },
      },
      once: jest.fn(),
      off: jest.fn(),
    } as unknown as ApiPromise

    const mockAccountManager = {
      registerTransaction: jest.fn(async () => ({ account: alice, nonce: 1 })),
      releaseNonce: jest.fn(),
      markUnfunded: jest.fn(async () => {}),
      resyncAccount: jest.fn(async () => {}),
      refreshBalances: jest.fn(async () => {}),
      getAccountStates: jest.fn(() => new Map()),
      stop: jest.fn(),
    }

    const txManager = createTransactionManager(
      mockApi,
      mockAccountManager as unknown as Awaited<
        ReturnType<typeof createAccountManager>
      >,
    )
    const results = await txManager.submit([
      {
        module: 'system',
        method: 'remark',
        params: ['tx-1'],
      },
    ])

    expect(results).toHaveLength(1)
    expect(results[0].success).toBe(false)
    expect(results[0].status).toBe('Failed')
    // Outdated nonce must not mark wallet unfunded
    expect(mockAccountManager.markUnfunded).not.toHaveBeenCalled()
    // Nonce must be resynced to recover
    expect(mockAccountManager.resyncAccount).toHaveBeenCalledWith(
      alice.address,
      1,
    )
  })

  it('resyncs nonce and keeps wallet when encountering transient network failure (WS error)', async () => {
    const mockExtrinsic = {
      hash: { toString: (): string => '0xtx' },
      signAndSend: jest.fn(() =>
        Promise.reject(new Error('WebSocket is not connected')),
      ),
    }

    const mockApi = {
      tx: {
        system: {
          remark: jest.fn(() => mockExtrinsic),
        },
      },
      registry: {
        findMetaError: () => ({ section: 'x', name: 'y', docs: ['z'] }),
      },
      once: jest.fn(),
      off: jest.fn(),
    } as unknown as ApiPromise

    const mockAccountManager = {
      registerTransaction: jest.fn(async () => ({ account: alice, nonce: 1 })),
      releaseNonce: jest.fn(),
      markUnfunded: jest.fn(async () => {}),
      resyncAccount: jest.fn(async () => {}),
      refreshBalances: jest.fn(async () => {}),
      getAccountStates: jest.fn(() => new Map()),
      stop: jest.fn(),
    }

    const txManager = createTransactionManager(
      mockApi,
      mockAccountManager as unknown as Awaited<
        ReturnType<typeof createAccountManager>
      >,
    )
    const results = await txManager.submit([
      {
        module: 'system',
        method: 'remark',
        params: ['test'],
      },
    ])

    expect(results).toHaveLength(1)
    expect(results[0].success).toBe(false)
    expect(results[0].status).toBe('Failed')
    expect(mockAccountManager.markUnfunded).not.toHaveBeenCalled()
    expect(mockAccountManager.resyncAccount).toHaveBeenCalledWith(
      alice.address,
      1,
    )
  })

  it('keeps a wallet in rotation, with its nonce resynced, when the node reports its transaction Invalid', async () => {
    const mockExtrinsic = {
      hash: { toString: (): string => '0xtx' },
      signAndSend: jest.fn(
        (_pair: KeyringPair, _opts: unknown, cb: (res: unknown) => unknown) => {
          setTimeout(() => {
            cb({
              status: {
                isInBlock: false,
                isInvalid: true,
                isUsurped: false,
                type: 'Invalid',
              },
            })
          }, 0)
          return Promise.resolve(() => {})
        },
      ),
    }

    const onChainNonces: Record<string, number> = {
      [alice.address]: 10,
      [bob.address]: 20,
    }
    const mockApi = {
      tx: {
        system: {
          remark: jest.fn(() => mockExtrinsic),
        },
      },
      rpc: {
        system: {
          accountNextIndex: jest.fn(async (address: string) => ({
            toNumber: () => onChainNonces[address],
          })),
        },
      },
      query: {
        system: {
          account: jest.fn(async () => ({
            data: { free: { toString: () => (10n ** 19n).toString() } },
          })),
        },
      },
      once: jest.fn(),
      off: jest.fn(),
    } as unknown as ApiPromise

    const accountManager = await createAccountManager(mockApi, () => [
      alice,
      bob,
    ])
    const txManager = createTransactionManager(mockApi, accountManager)

    try {
      const results = await txManager.submit([
        {
          module: 'system',
          method: 'remark',
          params: ['tx-1'],
        },
      ])

      expect(results).toHaveLength(1)
      expect(results[0].success).toBe(false)
      expect(results[0].status).toBe('Invalid')

      // Alice signed the invalid transaction, which never consumed nonce 10
      const next = [
        await accountManager.registerTransaction(),
        await accountManager.registerTransaction(),
      ]
      expect(next).toEqual([
        { account: bob, nonce: 20 },
        { account: alice, nonce: 10 },
      ])
    } finally {
      accountManager.stop()
    }
  })

  it('fails a Dropped transaction and resyncs its wallet with the failed nonce', async () => {
    const mockExtrinsic = {
      hash: { toString: (): string => '0xtx' },
      signAndSend: jest.fn(
        (_pair: KeyringPair, _opts: unknown, cb: (res: unknown) => unknown) => {
          setTimeout(() => {
            cb({
              status: {
                isInBlock: false,
                isInvalid: false,
                isUsurped: false,
                isDropped: true,
                type: 'Dropped',
              },
            })
          }, 0)
          return Promise.resolve(() => {})
        },
      ),
    }

    const mockApi = {
      tx: {
        system: {
          remark: jest.fn(() => mockExtrinsic),
        },
      },
      once: jest.fn(),
      off: jest.fn(),
    } as unknown as ApiPromise

    const mockAccountManager = {
      registerTransaction: jest.fn(async () => ({ account: alice, nonce: 5 })),
      releaseNonce: jest.fn(),
      markUnfunded: jest.fn(async () => {}),
      resyncAccount: jest.fn(async () => {}),
      refreshBalances: jest.fn(async () => {}),
      getAccountStates: jest.fn(() => new Map()),
      stop: jest.fn(),
    }

    const txManager = createTransactionManager(
      mockApi,
      mockAccountManager as unknown as Awaited<
        ReturnType<typeof createAccountManager>
      >,
    )
    const results = await txManager.submit([
      {
        module: 'system',
        method: 'remark',
        params: ['tx-1'],
      },
    ])

    expect(results).toEqual([
      {
        success: false,
        txHash: '0xtx',
        status: 'Dropped',
        error: 'Transaction dropped from the pool',
        included: false,
      },
    ])
    expect(mockAccountManager.markUnfunded).not.toHaveBeenCalled()
    expect(mockAccountManager.resyncAccount).toHaveBeenCalledWith(
      alice.address,
      5,
    )
  })

  it('returns InsufficientFunds result instead of rejecting Promise.all when initial registerTransaction throws NoFundedSignerError', async () => {
    const mockExtrinsic = {
      hash: { toString: (): string => '0xtx' },
      signAndSend: jest.fn(
        (_pair: KeyringPair, _opts: unknown, cb: (res: unknown) => unknown) => {
          setTimeout(() => {
            cb({
              status: {
                isInBlock: true,
                isInvalid: false,
                isUsurped: false,
                type: 'InBlock',
                asInBlock: { toString: (): string => INCLUSION_HASH },
              },
            })
          }, 10)
          return Promise.resolve(() => {})
        },
      ),
    }

    const mockApi = {
      tx: {
        system: {
          remark: jest.fn(() => mockExtrinsic),
        },
      },
      registry: {
        findMetaError: () => ({ section: 'x', name: 'y', docs: ['z'] }),
      },
      rpc: {
        chain: {
          getBlock: jest.fn(async () => ({
            block: { header: { number: { toNumber: () => INCLUSION_NUMBER } } },
          })),
          subscribeNewHeads: jest.fn(
            async (cb: (header: unknown) => unknown) => {
              setTimeout(() => {
                cb({ number: { toNumber: () => HEAD_AT_DEPTH } })
              }, 20)
              return () => {}
            },
          ),
          getHeader: jest.fn(async () => ({
            number: { toNumber: () => HEAD_AT_DEPTH },
          })),
          getBlockHash: jest.fn(async () => ({
            toString: (): string => INCLUSION_HASH,
          })),
        },
      },
      once: jest.fn(),
      off: jest.fn(),
    } as unknown as ApiPromise

    let callCount = 0
    const mockAccountManager = {
      registerTransaction: jest.fn(async () => {
        callCount += 1
        if (callCount === 1) {
          return { account: alice, nonce: 1 }
        }
        throw new NoFundedSignerError('No funded signer accounts available')
      }),
      releaseNonce: jest.fn(),
      markUnfunded: jest.fn(async () => {}),
      resyncAccount: jest.fn(async () => {}),
      refreshBalances: jest.fn(async () => {}),
      getAccountStates: jest.fn(() => new Map()),
      stop: jest.fn(),
    }

    const txManager = createTransactionManager(
      mockApi,
      mockAccountManager as unknown as Awaited<
        ReturnType<typeof createAccountManager>
      >,
    )
    const results = await txManager.submit([
      {
        module: 'system',
        method: 'remark',
        params: ['tx-1'],
      },
      {
        module: 'system',
        method: 'remark',
        params: ['tx-2'],
      },
    ])

    expect(results).toHaveLength(2)
    expect(results[0].success).toBe(true)
    expect(results[0].status).toBe('InBlock')
    expect(results[1].success).toBe(false)
    expect(results[1].status).toBe('InsufficientFunds')
  })
})

describe('createTransactionManager - nonces held by unsettled transactions', () => {
  const alice = {
    address: '5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY',
  } as KeyringPair
  const bob = {
    address: '5FHneW46xGXgs5mUiveU4sbTyGBzmstUspZC92UhjJM694ty',
  } as KeyringPair

  type StatusCallback = (result: unknown) => unknown
  type SignAndSend = (
    pair: KeyringPair,
    options: { nonce: number },
    callback: StatusCallback,
  ) => Promise<() => void>

  const report = (type: string) => ({
    status: {
      isInBlock: type === 'InBlock',
      isInvalid: type === 'Invalid',
      isUsurped: type === 'Usurped',
      type,
      asInBlock: { toString: (): string => INCLUSION_HASH },
    },
  })

  const makeChain = (signAndSendImpl: SignAndSend) => {
    const nextIndex: Record<string, number> = {
      [alice.address]: 10,
      [bob.address]: 20,
    }
    const signAndSend = jest.fn(signAndSendImpl)
    const remark = jest.fn(() => ({
      hash: { toString: (): string => TX_HASH },
      signAndSend,
    }))
    const accountNextIndex = jest.fn(async (address: string) => ({
      toNumber: () => nextIndex[address],
    }))
    const getBlock = jest.fn(async () => ({
      block: { header: { number: { toNumber: () => INCLUSION_NUMBER } } },
    }))
    const api = {
      tx: { system: { remark } },
      registry: {
        findMetaError: () => ({ section: 'x', name: 'y', docs: ['z'] }),
      },
      rpc: {
        system: { accountNextIndex },
        chain: {
          getBlock,
          subscribeNewHeads: jest.fn(async (cb: HeadHandler) => {
            setTimeout(() => cb({ number: { toNumber: () => HEAD_AT_DEPTH } }))
            return () => {}
          }),
          getHeader: jest.fn(async () => ({
            number: { toNumber: () => HEAD_AT_DEPTH },
          })),
          getBlockHash: jest.fn(async () => ({
            toString: (): string => INCLUSION_HASH,
          })),
        },
      },
      query: {
        system: {
          account: jest.fn(async () => ({
            data: { free: { toString: (): string => (10n ** 19n).toString() } },
          })),
        },
      },
      once: jest.fn(),
      off: jest.fn(),
    } as unknown as ApiPromise
    return { api, nextIndex, signAndSend, remark, accountNextIndex, getBlock }
  }

  const remarks = (count: number) =>
    Array.from({ length: count }, (_, i) => ({
      module: 'system',
      method: 'remark',
      params: [`tx-${i}`],
    }))

  const settle = async () => {
    for (let i = 0; i < 20; i++) {
      await new Promise((resolve) => setImmediate(resolve))
    }
  }

  it('skips a nonce still on its way to the node when a resync rewinds below it', async () => {
    const chain = makeChain(async () => () => {})
    const accountManager = await createAccountManager(chain.api, () => [alice])
    const txManager = createTransactionManager(chain.api, accountManager)
    const sent = () => chain.signAndSend.mock.calls
    const nonces = () => sent().map(([, { nonce }]) => nonce)
    const invalidate = async (...indices: number[]) => {
      for (const i of indices) await sent()[i][2](report('Invalid'))
      await settle()
    }

    const batches: Promise<unknown>[] = []
    try {
      await txManager.submit([])

      batches.push(txManager.submit(remarks(4)))
      await settle()
      expect(nonces()).toEqual([10, 11, 12, 13])

      // The node keeps 10 and 11 and rejects 12 and 13
      chain.nextIndex[alice.address] = 12
      await invalidate(2, 3)

      // A new transaction takes 12 and has not reached the node yet
      batches.push(txManager.submit(remarks(1)))
      await settle()
      expect(nonces().slice(4)).toEqual([12])

      // The node then rejects 10 and 11 as well
      chain.nextIndex[alice.address] = 10
      await invalidate(0, 1)

      batches.push(txManager.submit(remarks(3)))
      await settle()
      expect(nonces().slice(5)).toEqual([10, 11, 13])
    } finally {
      for (const [, , callback] of sent()) await callback(report('Invalid'))
      await Promise.all(batches)
      accountManager.stop()
    }
  })

  type Landing = (
    callback: StatusCallback,
    chain: ReturnType<typeof makeChain>,
    controller: AbortController,
  ) => unknown

  it.each<[string, string, Landing]>([
    ['confirms', 'InBlock', (callback) => callback(report('InBlock'))],
    [
      'fails in its block',
      'InBlock',
      (callback) =>
        callback({
          ...report('InBlock'),
          dispatchError: {
            isModule: false,
            toString: (): string => 'BadOrigin',
          },
        }),
    ],
    [
      'cannot be looked up in its block',
      'ConfirmationError',
      (callback, chain) => {
        chain.getBlock.mockRejectedValueOnce(new Error('RPC unavailable'))
        return callback(report('InBlock'))
      },
    ],
    [
      'is aborted while waiting for confirmations',
      'Aborted',
      (callback, _chain, controller) => {
        const reported = callback(report('InBlock'))
        controller.abort()
        return reported
      },
    ],
  ])(
    'moves past the nonce of a held transaction that %s after a resync rewound below it',
    async (_label, status, land) => {
      const chain = makeChain(async () => () => {})
      chain.signAndSend
        .mockImplementationOnce(async () => () => {})
        .mockImplementationOnce(() =>
          Promise.reject(new Error('1014: Priority is too low')),
        )
      const accountManager = await createAccountManager(chain.api, () => [
        alice,
      ])
      const txManager = createTransactionManager(chain.api, accountManager)
      const controller = new AbortController()
      const sent = () => chain.signAndSend.mock.calls

      // The resync after 11 is refused asks the node before 10 reaches it
      let answer!: () => void
      const answered = new Promise<void>((resolve) => {
        answer = resolve
      })
      chain.accountNextIndex.mockImplementationOnce(async () => {
        await answered
        return { toNumber: () => 10 }
      })

      const batches: Promise<unknown>[] = []
      try {
        await txManager.submit([])
        const first = txManager.submit(remarks(2), controller.signal)
        batches.push(first)
        await settle()

        // 10 lands and settles, and another transaction registers, while
        // that resync is still waiting
        chain.nextIndex[alice.address] = 11
        await land(sent()[0][2], chain, controller)
        await new Promise((resolve) => setTimeout(resolve))
        await settle()
        batches.push(txManager.submit(remarks(1)))
        await settle()
        answer()

        expect((await first).map((result) => result.status)).toEqual([
          status,
          'Failed',
        ])
        await settle()
        expect(sent()[2][1].nonce).toBe(11)
      } finally {
        for (const [, , callback] of sent()) await callback(report('Invalid'))
        await Promise.all(batches)
        accountManager.stop()
      }
    },
  )

  it('does not rewind below a confirmed nonce when the node a resync asks is behind', async () => {
    const chain = makeChain(async () => () => {})
    chain.signAndSend
      .mockImplementationOnce(async (_pair, _options, callback) => {
        setTimeout(() => callback(report('InBlock')))
        return () => {}
      })
      .mockImplementationOnce(() =>
        Promise.reject(new Error('WebSocket is not connected')),
      )
    const accountManager = await createAccountManager(chain.api, () => [alice])
    const txManager = createTransactionManager(chain.api, accountManager)
    const sent = () => chain.signAndSend.mock.calls

    const batches: Promise<unknown>[] = []
    try {
      // The node keeps answering 10, as one that has not caught up with the
      // block 10 confirmed in
      expect((await txManager.submit(remarks(1)))[0].status).toBe('InBlock')
      expect((await txManager.submit(remarks(1)))[0].status).toBe('Failed')

      batches.push(txManager.submit(remarks(1)))
      await settle()
      expect(sent()[2][1].nonce).toBe(11)
    } finally {
      for (const [, , callback] of sent()) await callback(report('Invalid'))
      await Promise.all(batches)
      accountManager.stop()
    }
  })

  const heldNonces = (
    accountManager: Awaited<ReturnType<typeof createAccountManager>>,
  ) =>
    [...accountManager.getAccountStates().values()].flatMap((state) => [
      ...state.inFlightNonces,
    ])

  const reportLater =
    (type: string): SignAndSend =>
    async (_pair, _options, callback) => {
      setTimeout(() => callback(report(type)))
      return () => {}
    }

  const cannotPay = () =>
    Promise.reject(
      new Error('1010: Invalid Transaction: Inability to pay some fees'),
    )

  afterEach(() => {
    jest.restoreAllMocks()
  })

  it.each<[string, SignAndSend, string, number]>([
    ['confirmed', reportLater('InBlock'), 'InBlock', 1],
    ['reported Invalid', reportLater('Invalid'), 'Invalid', 1],
    ['reported Usurped', reportLater('Usurped'), 'Usurped', 1],
    [
      'refused at submission',
      () => Promise.reject(new Error('WebSocket is not connected')),
      'Failed',
      1,
    ],
    [
      'rerouted after InsufficientFunds',
      (pair, options, callback) =>
        pair.address === alice.address
          ? cannotPay()
          : reportLater('InBlock')(pair, options, callback),
      'InBlock',
      2,
    ],
    ['with no funded wallet left', cannotPay, 'InsufficientFunds', 2],
  ])(
    'releases every nonce of a transaction %s',
    async (_path, signAndSend, status, sends) => {
      jest.spyOn(slackNotifier, 'send').mockResolvedValue(true)
      const chain = makeChain(signAndSend)
      const accountManager = await createAccountManager(chain.api, () => [
        alice,
        bob,
      ])

      try {
        const [result] = await createTransactionManager(
          chain.api,
          accountManager,
        ).submit(remarks(1))

        expect(result.status).toBe(status)
        expect(chain.signAndSend).toHaveBeenCalledTimes(sends)
        expect(heldNonces(accountManager)).toEqual([])
      } finally {
        accountManager.stop()
      }
    },
  )

  it('releases the nonce of a transaction aborted by the task timeout', async () => {
    const chain = makeChain(async () => () => {})
    const accountManager = await createAccountManager(chain.api, () => [alice])
    const txManager = createTransactionManager(chain.api, accountManager)
    const controller = new AbortController()

    try {
      await txManager.submit([])
      const batch = txManager.submit(remarks(1), controller.signal)
      await settle()
      expect(heldNonces(accountManager)).toEqual([10])

      controller.abort()

      expect((await batch)[0].status).toBe('Aborted')
      expect(heldNonces(accountManager)).toEqual([])
    } finally {
      accountManager.stop()
    }
  })

  it('releases the nonce of a transaction whose extrinsic cannot be built', async () => {
    const chain = makeChain(reportLater('InBlock'))
    chain.remark.mockImplementationOnce(() => {
      throw new Error('Unable to encode the call')
    })
    const accountManager = await createAccountManager(chain.api, () => [alice])

    try {
      const [result] = await createTransactionManager(
        chain.api,
        accountManager,
      ).submit(remarks(1))

      expect(result.status).toBe('Failed')
      expect(heldNonces(accountManager)).toEqual([])
    } finally {
      accountManager.stop()
    }
  })
})
