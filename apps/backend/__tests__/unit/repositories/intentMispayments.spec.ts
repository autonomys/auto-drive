import { describe, it, expect, beforeAll, afterAll } from '@jest/globals'
import { intentMispaymentsRepository } from '../../../src/infrastructure/repositories/users/intentMispayments.js'
import { IntentMispaymentReason, PaymentMethod } from '@auto-drive/models'
import { dbMigration } from '../../utils/dbMigrate.js'

// Exercises the table added by 20260812000000-intent-mispayments against the
// migrated TestContainers Postgres (requires Docker), like the other repository
// specs.
describe('Intent Mispayments Repository', () => {
  beforeAll(async () => {
    await dbMigration.up()
  })

  afterAll(async () => {
    await dbMigration.down()
  })

  it('round-trips an asset mismatch, keeping amounts as bigints', async () => {
    const recorded = await intentMispaymentsRepository.record({
      intentId: '0xusdc-intent',
      reason: IntentMispaymentReason.ASSET_MISMATCH,
      expectedPaymentMethod: PaymentMethod.USDC_ETH,
      // An AI3 amount against a USDC intent — wide enough to prove
      // numeric(78,0) carries it without going through a float.
      paymentAmount: 5_000_000_000_000_000_000n,
      fromAddress: '0xpayer',
      txHash: '0xdeadbeef',
    })

    expect(recorded).not.toBeNull()
    expect(recorded!.reason).toBe(IntentMispaymentReason.ASSET_MISMATCH)
    expect(recorded!.expectedPaymentMethod).toBe(PaymentMethod.USDC_ETH)
    expect(recorded!.paymentAmount).toBe(5_000_000_000_000_000_000n)
    expect(typeof recorded!.paymentAmount).toBe('bigint')
    // Exactly one amount is set, and which one is the evidence of what happened.
    expect(recorded!.tokenAmount).toBeUndefined()
    expect(recorded!.createdAt).toBeInstanceOf(Date)
  })

  it('records an unknown intent id, which has no expected asset', async () => {
    const recorded = await intentMispaymentsRepository.record({
      intentId: '0xnosuchintent',
      reason: IntentMispaymentReason.UNKNOWN_INTENT,
      tokenAmount: 3_045_000n,
      txHash: '0xfeedface',
    })

    expect(recorded!.reason).toBe(IntentMispaymentReason.UNKNOWN_INTENT)
    // No intent row exists, so there is no asset it was supposed to be.
    expect(recorded!.expectedPaymentMethod).toBeUndefined()
    expect(recorded!.tokenAmount).toBe(3_045_000n)
  })

  it('does not duplicate a mispayment the watcher re-delivers', async () => {
    // Reorgs re-emit events and the startup sweep replays every PENDING intent
    // with a tx_hash. A second sighting of one transfer must not become a second
    // row — an admin queue that grows on every restart is one nobody reads.
    const first = await intentMispaymentsRepository.record({
      intentId: '0xreplayed',
      reason: IntentMispaymentReason.ASSET_MISMATCH,
      expectedPaymentMethod: PaymentMethod.USDC_ETH,
      paymentAmount: 1n,
      txHash: '0xsamehash',
      logIndex: 3,
    })
    const second = await intentMispaymentsRepository.record({
      intentId: '0xreplayed',
      reason: IntentMispaymentReason.ASSET_MISMATCH,
      expectedPaymentMethod: PaymentMethod.USDC_ETH,
      paymentAmount: 1n,
      txHash: '0xsamehash',
      logIndex: 3,
    })

    expect(first).not.toBeNull()
    // Null is the ON CONFLICT path: already on file.
    expect(second).toBeNull()

    const listed = await intentMispaymentsRepository.list()
    expect(listed.filter((m) => m.intentId === '0xreplayed')).toHaveLength(1)
  })

  it('keeps one transaction paying two different intents apart', async () => {
    // The constraint is per payment event, not per transaction: one tx can carry
    // payments for more than one intent id.
    await intentMispaymentsRepository.record({
      intentId: '0xintent-a',
      reason: IntentMispaymentReason.UNKNOWN_INTENT,
      paymentAmount: 1n,
      txHash: '0xmultipay',
      logIndex: 0,
    })
    await intentMispaymentsRepository.record({
      intentId: '0xintent-b',
      reason: IntentMispaymentReason.UNKNOWN_INTENT,
      paymentAmount: 2n,
      txHash: '0xmultipay',
      logIndex: 1,
    })

    const listed = await intentMispaymentsRepository.list()
    expect(listed.filter((m) => m.txHash === '0xmultipay')).toHaveLength(2)
  })

  it('keeps one transaction paying the SAME intent twice apart', async () => {
    // The case an (tx_hash, intent_id) key silently lost. Both receivers are
    // callable from a contract, so one transaction can emit the payment event
    // twice for a single intent id with different values, and watchTransaction
    // records every log it parses. Filing only the first understates the refund
    // owed — in the one table whose purpose is that an irreversible transfer is
    // never left with nothing but a log line pointing at it.
    const first = await intentMispaymentsRepository.record({
      intentId: '0xdouble-paid',
      reason: IntentMispaymentReason.ASSET_MISMATCH,
      expectedPaymentMethod: PaymentMethod.USDC_ETH,
      paymentAmount: 4_000_000_000_000_000_000n,
      txHash: '0xonetx',
      logIndex: 0,
    })
    const second = await intentMispaymentsRepository.record({
      intentId: '0xdouble-paid',
      reason: IntentMispaymentReason.ASSET_MISMATCH,
      expectedPaymentMethod: PaymentMethod.USDC_ETH,
      paymentAmount: 7_000_000_000_000_000_000n,
      txHash: '0xonetx',
      logIndex: 1,
    })

    expect(first).not.toBeNull()
    expect(second).not.toBeNull()
    expect(first!.logIndex).toBe(0)
    expect(second!.logIndex).toBe(1)

    const listed = await intentMispaymentsRepository.list()
    const both = listed.filter((m) => m.intentId === '0xdouble-paid')
    expect(both).toHaveLength(2)
    // Both amounts are on file, not whichever one won the race.
    expect(both.map((m) => m.paymentAmount).sort()).toEqual(
      [4_000_000_000_000_000_000n, 7_000_000_000_000_000_000n].sort(),
    )
  })

  it('lists newest first', async () => {
    const listed = await intentMispaymentsRepository.list()
    expect(listed.length).toBeGreaterThan(1)
    for (let i = 1; i < listed.length; i++) {
      expect(listed[i - 1].createdAt.getTime()).toBeGreaterThanOrEqual(
        listed[i].createdAt.getTime(),
      )
    }
  })

  it('lists only the reason asked for', async () => {
    await intentMispaymentsRepository.record({
      intentId: '0xlapsed',
      reason: IntentMispaymentReason.INTENT_EXPIRED,
      tokenAmount: 1n,
      txHash: '0xlapsedtx',
      logIndex: 0,
    })

    const listed = await intentMispaymentsRepository.list({
      reason: IntentMispaymentReason.INTENT_EXPIRED,
    })

    expect(listed.map((m) => m.intentId)).toEqual(['0xlapsed'])
  })

  it('pages through the list in the same order', async () => {
    const all = await intentMispaymentsRepository.list()
    expect(all.length).toBeGreaterThan(3)

    const first = await intentMispaymentsRepository.list({ limit: 2 })
    const second = await intentMispaymentsRepository.list({
      limit: 2,
      offset: 2,
    })

    expect([...first, ...second].map((m) => m.id)).toEqual(
      all.slice(0, 4).map((m) => m.id),
    )
  })
})
