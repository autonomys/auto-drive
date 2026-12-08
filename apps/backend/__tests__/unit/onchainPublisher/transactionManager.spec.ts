import { afterEach, describe, expect, it, jest } from '@jest/globals'
import type { ApiPromise } from '@polkadot/api'
import type { SubmittableExtrinsic } from '@polkadot/api/types'
import type { KeyringPair } from '@polkadot/keyring/types'
import {
  submitTransaction,
  createTransactionManager,
} from '../../../src/infrastructure/services/upload/onchainPublisher/transactionManager.js'
import {
  createAccountManager,
  NoFundedSignerError,
} from '../../../src/infrastructure/services/upload/onchainPublisher/accounts.js'
import { config } from '../../../src/config.js'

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
