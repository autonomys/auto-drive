import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from '@jest/globals'
import type { ApiPromise } from '@polkadot/api'
import type { KeyringPair } from '@polkadot/keyring/types'
import {
  createAccountManager,
  NoFundedSignerError,
} from '../../../src/infrastructure/services/upload/onchainPublisher/accounts.js'
import { config } from '../../../src/config.js'
import { slackNotifier } from '../../../src/infrastructure/services/slack/index.js'

describe('createAccountManager — wallet health and cooldown', () => {
  const alice = {
    address: '5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY',
  } as KeyringPair
  const bob = {
    address: '5FHneW46xGXgs5mUiveU4sbTyGBzmstUspZC92UhjJM694ty',
  } as KeyringPair
  const charlie = {
    address: '5FLSigC9HGRKVhB9FiEo4Y3koPsNmBmLJbpXg2mp1hXcS59Y',
  } as KeyringPair

  let balances: Record<string, bigint>
  let nonces: Record<string, number>
  let slackSendSpy: jest.SpiedFunction<typeof slackNotifier.send>

  beforeEach(() => {
    balances = {
      [alice.address]: 10n * 10n ** 18n, // 10 AI3 (funded)
      [bob.address]: 5n * 10n ** 18n, // 5 AI3 (funded)
      [charlie.address]: 0n, // 0 AI3 (unfunded)
    }
    nonces = {
      [alice.address]: 10,
      [bob.address]: 20,
      [charlie.address]: 30,
    }
    slackSendSpy = jest.spyOn(slackNotifier, 'send').mockResolvedValue(true)
  })

  afterEach(() => {
    jest.useRealTimers()
    jest.restoreAllMocks()
  })

  const makeMockApi = () => {
    return {
      rpc: {
        system: {
          accountNextIndex: jest.fn(async (addr: string) => ({
            toNumber: () => nonces[addr] ?? 0,
          })),
        },
      },
      query: {
        system: {
          account: jest.fn(async (addr: string) => ({
            data: {
              free: { toString: () => (balances[addr] ?? 0n).toString() },
            },
          })),
          multi: jest.fn(async (addrs: string[]) =>
            addrs.map((addr) => ({
              data: {
                free: { toString: () => (balances[addr] ?? 0n).toString() },
              },
            })),
          ),
        },
      },
    } as unknown as ApiPromise
  }

  it('excludes unfunded wallets on init and round-robins across funded ones only', async () => {
    const api = makeMockApi()
    const manager = await createAccountManager(api, () => [alice, bob, charlie])

    // Charlie has 0 balance (< minSignerBalance of 1 AI3), so Charlie is marked unfunded.
    // Registering should alternate strictly between Alice and Bob.
    const r1 = await manager.registerTransaction()
    expect(r1.account.address).toBe(alice.address)
    expect(r1.nonce).toBe(10)

    const r2 = await manager.registerTransaction()
    expect(r2.account.address).toBe(bob.address)
    expect(r2.nonce).toBe(20)

    const r3 = await manager.registerTransaction()
    expect(r3.account.address).toBe(alice.address)
    expect(r3.nonce).toBe(11)

    manager.stop()
  })

  it('marks an account unfunded upon markUnfunded and resyncs its nonce', async () => {
    const api = makeMockApi()
    const manager = await createAccountManager(api, () => [alice, bob])

    // Initially both are funded.
    const r1 = await manager.registerTransaction()
    expect(r1.account.address).toBe(alice.address)

    // Mark Alice as unfunded (e.g. upon Substrate error 1010)
    await manager.markUnfunded(alice.address)

    // Next registration must skip Alice and return Bob
    const r2 = await manager.registerTransaction()
    expect(r2.account.address).toBe(bob.address)

    // Further registration continues with Bob only
    const r3 = await manager.registerTransaction()
    expect(r3.account.address).toBe(bob.address)

    manager.stop()
  })

  // What the transaction manager does when a transaction fails
  const fail = async (
    manager: Awaited<ReturnType<typeof createAccountManager>>,
    nonce: number,
  ) => {
    await manager.releaseNonce(alice.address, nonce, 'unused')
    return manager.resyncAccount(alice.address, nonce)
  }

  it('does not reissue a nonce still on its way to the node after a resync', async () => {
    const api = makeMockApi()
    const manager = await createAccountManager(api, () => [alice])

    // 10, 11 and 12 are registered and all three fail
    for (let i = 0; i < 3; i++) await manager.registerTransaction()

    await fail(manager, 10)
    // The retry takes 10 and has not reached the node, which still reports 10
    expect((await manager.registerTransaction()).nonce).toBe(10)

    await fail(manager, 11)
    expect((await manager.registerTransaction()).nonce).toBe(11)

    // A chain that has moved further on still wins
    nonces[alice.address] = 20
    await fail(manager, 12)
    expect((await manager.registerTransaction()).nonce).toBe(20)

    manager.stop()
  })

  it('reuses the failed nonces when the nonce lookup fails during a resync', async () => {
    const api = makeMockApi()
    const manager = await createAccountManager(api, () => [alice])

    for (let i = 0; i < 3; i++) await manager.registerTransaction()

    const nextIndex = api.rpc.system.accountNextIndex as unknown as jest.Mock<
      (addr: string) => Promise<unknown>
    >
    nextIndex.mockRejectedValue(new Error('RPC unavailable'))
    for (const failedNonce of [12, 10, 11]) {
      await expect(fail(manager, failedNonce)).rejects.toThrow(
        'RPC unavailable',
      )
    }

    expect((await manager.registerTransaction()).nonce).toBe(10)

    manager.stop()
  })

  it('stays past a confirmed nonce when the nonce lookup fails during a resync', async () => {
    const api = makeMockApi()
    const manager = await createAccountManager(api, () => [alice])

    for (let i = 0; i < 2; i++) await manager.registerTransaction()

    // 11 confirms, so 10 was used even though its own watch then fails
    await manager.releaseNonce(alice.address, 11, 'confirmed')
    const nextIndex = api.rpc.system.accountNextIndex as unknown as jest.Mock<
      (addr: string) => Promise<unknown>
    >
    nextIndex.mockRejectedValue(new Error('RPC unavailable'))
    await expect(fail(manager, 10)).rejects.toThrow('RPC unavailable')

    expect((await manager.registerTransaction()).nonce).toBe(12)

    manager.stop()
  })

  it('rewinds to the next index the node reports when it falls below a nonce no longer held', async () => {
    const api = makeMockApi()
    const manager = await createAccountManager(api, () => [alice])

    for (let i = 0; i < 4; i++) await manager.registerTransaction()

    // 10 times out here while the node still holds all four
    nonces[alice.address] = 14
    await fail(manager, 10)

    // The node then drops all four
    nonces[alice.address] = 10
    for (const nonce of [11, 12, 13]) await fail(manager, nonce)

    expect((await manager.registerTransaction()).nonce).toBe(10)

    manager.stop()
  })

  it('rewinds below a nonce whose transaction reached a block but did not confirm', async () => {
    const api = makeMockApi()
    const manager = await createAccountManager(api, () => [alice])

    for (let i = 0; i < 2; i++) await manager.registerTransaction()

    // 10 is reorged out and dropped, and 11 never reaches the node
    await manager.releaseNonce(alice.address, 10, 'included')
    await manager.resyncAccount(alice.address, 10)
    await fail(manager, 11)

    expect((await manager.registerTransaction()).nonce).toBe(10)

    manager.stop()
  })

  it('moves past a used nonce even when a resync in progress reads an older index', async () => {
    const api = makeMockApi()
    const manager = await createAccountManager(api, () => [alice])

    for (let i = 0; i < 2; i++) await manager.registerTransaction()

    // 11 fails, and its resync asks the node before 10 has reached it
    let answer!: () => void
    const answered = new Promise<void>((resolve) => {
      answer = resolve
    })
    const nextIndex = api.rpc.system.accountNextIndex as unknown as jest.Mock<
      (addr: string) => Promise<unknown>
    >
    nextIndex.mockImplementationOnce(async () => {
      await answered
      return { toNumber: () => 10 }
    })
    await manager.releaseNonce(alice.address, 11, 'unused')
    const resync = manager.resyncAccount(alice.address, 11)

    // 10 is confirmed before that answer arrives
    nonces[alice.address] = 11
    const confirmed = manager.releaseNonce(alice.address, 10, 'confirmed')
    answer()
    await Promise.all([resync, confirmed])

    expect((await manager.registerTransaction()).nonce).toBe(11)

    manager.stop()
  })

  it('stays past a confirmed nonce when resyncing an unfunded wallet', async () => {
    jest.useFakeTimers()
    const api = makeMockApi()
    const manager = await createAccountManager(api, () => [alice])

    for (let i = 0; i < 2; i++) await manager.registerTransaction()

    // 10 confirms, 11 is refused for fees, and the node asked is still at 10
    await manager.releaseNonce(alice.address, 10, 'confirmed')
    await manager.releaseNonce(alice.address, 11, 'unused')
    await manager.markUnfunded(alice.address)
    await jest.advanceTimersByTimeAsync(config.chain.unfundedCooldownMs + 100)

    expect((await manager.registerTransaction()).nonce).toBe(11)

    manager.stop()
  })

  it('re-admits a topped-up wallet after cooldown expires', async () => {
    jest.useFakeTimers()
    const api = makeMockApi()
    const manager = await createAccountManager(api, () => [alice, bob])

    await manager.markUnfunded(alice.address)

    // Fast forward past the cooldown window
    await jest.advanceTimersByTimeAsync(config.chain.unfundedCooldownMs + 100)

    // Alice is topped up
    balances[alice.address] = 20n * 10n ** 18n

    // On registration, cooldown expiry is checked and Alice is re-admitted
    const r1 = await manager.registerTransaction()
    expect(r1.account.address).toBe(alice.address)

    const r2 = await manager.registerTransaction()
    expect(r2.account.address).toBe(bob.address)

    manager.stop()
  })

  it('extends cooldown if wallet is still unfunded when cooldown expires', async () => {
    jest.useFakeTimers()
    const api = makeMockApi()
    const manager = await createAccountManager(api, () => [alice, bob])

    await manager.markUnfunded(alice.address)
    balances[alice.address] = 0n // Still unfunded

    // Advance time past first cooldown
    await jest.advanceTimersByTimeAsync(config.chain.unfundedCooldownMs + 100)

    // Alice is still 0 balance -> Bob selected, Alice cooldown extended
    const r1 = await manager.registerTransaction()
    expect(r1.account.address).toBe(bob.address)

    const states = manager.getAccountStates()
    const aliceState = states.get(alice.address)
    expect(aliceState?.unfundedUntil).toBeGreaterThan(Date.now())

    manager.stop()
  })

  it('shares one in-flight balance refresh across concurrent registrations', async () => {
    jest.useFakeTimers()
    // A cooldown shorter than the balance interval, so only registrations
    // trigger the refresh
    const origCooldown = config.chain.unfundedCooldownMs
    ;(config.chain as Record<string, unknown>).unfundedCooldownMs = 1_000

    try {
      const api = makeMockApi()
      const manager = await createAccountManager(api, () => [alice, bob])

      await manager.markUnfunded(alice.address)
      balances[alice.address] = 0n
      await jest.advanceTimersByTimeAsync(1_100)

      // Hold the balance query open so every registration sees the expired cooldown
      let release!: () => void
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      const accountQuery = api.query.system.account as unknown as jest.Mock<
        (addr: string) => Promise<unknown>
      >
      const queryBalance = accountQuery.getMockImplementation()!
      accountQuery.mockClear()
      accountQuery.mockImplementation(async (addr) => {
        await gate
        return queryBalance(addr)
      })

      const registrations = await Promise.all(
        Array.from({ length: 5 }, () => manager.registerTransaction()),
      )
      expect(registrations.map((r) => r.account.address)).toEqual(
        Array(5).fill(bob.address),
      )

      // An explicit refresh joins the in-flight one too
      const pending = manager.refreshBalances()
      release()
      await pending

      // One refresh queries each wallet once, not once per registration
      expect(accountQuery).toHaveBeenCalledTimes(2)

      manager.stop()
    } finally {
      ;(config.chain as Record<string, unknown>).unfundedCooldownMs =
        origCooldown
    }
  })

  it('throws NoFundedSignerError immediately when all wallets are unfunded and sends Slack alert', async () => {
    const api = makeMockApi()
    balances[alice.address] = 0n
    balances[bob.address] = 0n
    balances[charlie.address] = 0n

    const manager = await createAccountManager(api, () => [alice, bob, charlie])

    await expect(manager.registerTransaction()).rejects.toThrow(
      NoFundedSignerError,
    )
    expect(slackSendSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        title: expect.stringContaining('publishing paused'),
      }),
    )

    manager.stop()
  })

  it('falls back to time-based re-admission when balance checks are disabled', async () => {
    jest.useFakeTimers()
    const origInterval = config.chain.signerBalanceCheckIntervalMs
    ;(config.chain as Record<string, unknown>).signerBalanceCheckIntervalMs = 0

    try {
      const api = makeMockApi()
      const manager = await createAccountManager(api, () => [alice, bob])

      await manager.markUnfunded(alice.address)
      await jest.advanceTimersByTimeAsync(config.chain.unfundedCooldownMs + 100)

      // With balance checks disabled, cooldown expiry re-admits Alice directly
      const r1 = await manager.registerTransaction()
      expect(r1.account.address).toBe(alice.address)

      manager.stop()
    } finally {
      ;(config.chain as Record<string, unknown>).signerBalanceCheckIntervalMs =
        origInterval
    }
  })
})
