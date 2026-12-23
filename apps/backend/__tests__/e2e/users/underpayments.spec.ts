import {
  Intent,
  IntentMispaymentReason,
  IntentStatus,
  PaymentMethod,
  UserRole,
  UserWithOrganization,
  intentPaymentReceivedAbi,
  intentTokenPaymentReceivedAbi,
} from '@auto-drive/models'
import { jest } from '@jest/globals'
import { ok } from 'neverthrow'
import { v4 as uuidv4 } from 'uuid'
import {
  encodeAbiParameters,
  encodeEventTopics,
  getAddress,
  TransactionReceipt,
} from 'viem'
import type { Request, Response } from 'express'
import { intentsController } from '../../../src/app/controllers/intents.js'
import { config } from '../../../src/config.js'
import { AccountsUseCases } from '../../../src/core/users/accounts.js'
import { CreditsUseCases } from '../../../src/core/users/credits.js'
import { IntentsUseCases } from '../../../src/core/users/intents.js'
import { UsdcPaymentsUseCases } from '../../../src/core/payments/usdc.js'
import { getDatabase } from '../../../src/infrastructure/drivers/pg.js'
import { intentsRepository } from '../../../src/infrastructure/repositories/users/intents.js'
import {
  ai3Chain,
  confirmedIntentsPoller,
  createPaymentWatcher,
  createUsdcChain,
} from '../../../src/infrastructure/services/paymentManager/index.js'
import { priceOracle } from '../../../src/infrastructure/services/priceOracle/index.js'
import { AuthManager } from '../../../src/infrastructure/services/auth/index.js'
import { dbMigration } from '../../utils/dbMigrate.js'
import { createMockUser, unmockMethods } from '../../utils/mocks.js'

const GIB = 1024n ** 3n
const SHANNONS_PER_BYTE = 1000n
const { AI3_NATIVE, USDC_ETH } = PaymentMethod

const RECEIVER = getAddress('0x1111111111111111111111111111111111111111')
const USDC = getAddress('0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48')
const BUYER_WALLET = getAddress('0x2222222222222222222222222222222222222222')
const OTHER_WALLET = getAddress('0x3333333333333333333333333333333333333333')

const admin = {
  role: UserRole.Admin,
  publicId: 'admin-pub',
} as UserWithOrganization

type Payment = {
  intentId: string
  method: PaymentMethod
  amount: bigint
  from: `0x${string}`
}

const newTxHash = () =>
  `0x${uuidv4().replace(/-/g, '')}${uuidv4().replace(/-/g, '')}` as const

const toLog = (
  { intentId, method, amount, from }: Payment,
  logIndex: number,
) => ({
  address: RECEIVER,
  logIndex,
  ...(method === USDC_ETH
    ? {
        topics: encodeEventTopics({
          abi: intentTokenPaymentReceivedAbi,
          args: { intentId: intentId as `0x${string}`, payer: from },
        }),
        data: encodeAbiParameters(
          [{ type: 'address' }, { type: 'uint256' }],
          [USDC, amount],
        ),
      }
    : {
        topics: encodeEventTopics({
          abi: intentPaymentReceivedAbi,
          args: { intentId: intentId as `0x${string}` },
        }),
        data: encodeAbiParameters([{ type: 'uint256' }], [amount]),
      }),
})

// Reports a mined transaction as one process would: a new watcher each time,
// so two deliveries never join each other.
const deliver = async (
  txHash: string,
  payments: Payment[],
  firstLogIndex = 0,
) => {
  const watcher =
    payments[0].method === USDC_ETH
      ? createPaymentWatcher(
          createUsdcChain('http://example.org', RECEIVER, USDC),
        )
      : createPaymentWatcher({ ...ai3Chain, contractAddress: RECEIVER })
  jest
    .spyOn(watcher._viemClient, 'waitForTransactionReceipt')
    .mockResolvedValue({
      from: payments[0].from,
      logs: payments.map((p, i) => toLog(p, firstLogIndex + i)),
    } as unknown as TransactionReceipt)
  await watcher.watchTransaction(txHash)
}

const grantCredits = () => confirmedIntentsPoller._checkConfirmedIntents()

describe('Payments below the quote of a purchase', () => {
  const usdcFlag = config.featureFlags.flags.payWithUsdc
  const usdcFlagDefault = usdcFlag.active
  const ethereumDefaults = { ...config.ethereum }

  let user: UserWithOrganization

  beforeEach(async () => {
    await getDatabase()
    await dbMigration.up()
    usdcFlag.active = true
    config.ethereum.rpcUrl = 'http://example.org'
    config.ethereum.usdcReceiverAddress = RECEIVER
    config.ethereum.usdcTokenAddress = USDC
    jest
      .spyOn(IntentsUseCases, 'getPrice')
      .mockResolvedValue({ price: Number(SHANNONS_PER_BYTE), pricePerGB: 1 })
    jest
      .spyOn(UsdcPaymentsUseCases, 'getAvailability')
      .mockResolvedValue({ open: true })
    jest.spyOn(priceOracle, 'getPrice').mockResolvedValue(
      ok({
        // About 1.5 USDC for 1 GiB, so the smallest USDC unit buys some bytes.
        usdPerAi3: 1_400_000n * 10n ** 18n,
        asOf: new Date(),
        newestSwapMs: Date.now(),
        fromCache: false,
        stale: false,
      }),
    )

    user = createMockUser()
    await AccountsUseCases.getOrCreateAccount(user)
  })

  afterEach(async () => {
    usdcFlag.active = usdcFlagDefault
    Object.assign(config.ethereum, ethereumDefaults)
    unmockMethods()
    await dbMigration.down()
  })

  const createPurchase = async (method: PaymentMethod) => {
    const intent = (
      await IntentsUseCases.createIntent(user, {
        requestedBytes: GIB,
        paymentMethod: method,
      })
    )._unsafeUnwrap()
    const pay = (amount: bigint, from: `0x${string}`): Payment => ({
      intentId: intent.id,
      method,
      amount,
      from,
    })
    return {
      intent,
      pay,
      full: pay(
        intent.quotedTokenAmount ?? intent.quotedAi3Shannons ?? 0n,
        BUYER_WALLET,
      ),
    }
  }

  const bytesOf = (intent: Intent, { method, amount }: Payment) =>
    IntentsUseCases.getIntentCredits({
      ...intent,
      ...(method === USDC_ETH
        ? { tokenAmount: amount }
        : { paymentAmount: amount }),
    })

  const credits = async () =>
    (await CreditsUseCases.getUserBatches(admin, user.publicId))
      ._unsafeUnwrap()
      .map(({ uploadBytesOriginal, fromAddress, txHash }) => ({
        bytes: uploadBytesOriginal,
        fromAddress,
        txHash,
      }))

  const filed = async () =>
    (await IntentsUseCases.getMispayments(admin))._unsafeUnwrap()

  const closeWindow = async () => {
    const db = await getDatabase()
    await db.query(
      'UPDATE intents SET expires_at = expires_at - make_interval(hours => 1)',
    )
  }

  const status = async (intent: Intent) =>
    (await intentsRepository.getById(intent.id))?.status

  it('stores the AI3 a sized AI3 purchase is worth', async () => {
    const { intent } = await createPurchase(AI3_NATIVE)

    expect(intent.quotedAi3Shannons).toBe(GIB * SHANNONS_PER_BYTE)
    expect(
      (await intentsRepository.getById(intent.id))?.quotedAi3Shannons,
    ).toBe(GIB * SHANNONS_PER_BYTE)
  })

  describe.each([
    { name: 'AI3, too small for a byte', method: AI3_NATIVE, small: 1n },
    {
      name: 'AI3, worth one byte',
      method: AI3_NATIVE,
      small: SHANNONS_PER_BYTE,
    },
    { name: 'USDC, the smallest unit', method: USDC_ETH, small: 1n },
  ])('small payment first ($name)', ({ method, small }) => {
    it('files the small payment and settles the purchase with the full one', async () => {
      const { intent, pay, full } = await createPurchase(method)
      const smallTx = newTxHash()
      const fullTx = newTxHash()

      await deliver(smallTx, [pay(small, OTHER_WALLET)])
      await grantCredits()
      expect(await status(intent)).toBe(IntentStatus.PENDING)

      await deliver(fullTx, [full])
      await grantCredits()

      expect(await status(intent)).toBe(IntentStatus.COMPLETED)
      expect(await credits()).toEqual([
        { bytes: GIB, fromAddress: BUYER_WALLET, txHash: fullTx },
      ])
      expect(await filed()).toMatchObject([
        {
          intentId: intent.id,
          reason: IntentMispaymentReason.UNDERPAID,
          expectedPaymentMethod: method,
          fromAddress: OTHER_WALLET,
          txHash: smallTx,
        },
      ])
    })
  })

  describe.each([AI3_NATIVE, USDC_ETH])('at the same moment (%s)', (method) => {
    const expectFullCredited = async (intent: Intent) => {
      expect(await status(intent)).toBe(IntentStatus.COMPLETED)
      expect((await credits()).map((c) => [c.bytes, c.fromAddress])).toEqual([
        [GIB, BUYER_WALLET],
      ])
      expect((await filed()).map((m) => m.reason)).toEqual([
        IntentMispaymentReason.UNDERPAID,
      ])
    }

    it('settles with the full payment of two transactions', async () => {
      const { intent, pay, full } = await createPurchase(method)

      await Promise.all([
        deliver(newTxHash(), [pay(1n, OTHER_WALLET)]),
        deliver(newTxHash(), [full]),
      ])
      await grantCredits()

      await expectFullCredited(intent)
    })

    it('settles with the full payment of one transaction', async () => {
      const { intent, pay, full } = await createPurchase(method)
      const txHash = newTxHash()
      const both = [{ ...pay(1n, BUYER_WALLET) }, full]

      await Promise.all([deliver(txHash, both), deliver(txHash, both)])
      await grantCredits()

      await expectFullCredited(intent)
    })
  })

  it('files a small payment once, however often it is delivered', async () => {
    const { intent, pay, full } = await createPurchase(AI3_NATIVE)
    const smallTx = newTxHash()
    const deliverSmall = () => deliver(smallTx, [pay(1n, OTHER_WALLET)])

    await Promise.all([deliverSmall(), deliverSmall(), deliverSmall()])
    await deliver(newTxHash(), [full])
    await grantCredits()
    await deliverSmall()
    await closeWindow()
    await deliverSmall()
    await grantCredits()

    expect(await status(intent)).toBe(IntentStatus.COMPLETED)
    expect(await credits()).toHaveLength(1)
    expect(await filed()).toHaveLength(1)
  })

  describe.each([AI3_NATIVE, USDC_ETH])('near the quote (%s)', (method) => {
    it('settles with a payment up to 1% short, for what it is worth', async () => {
      const { intent, pay, full } = await createPurchase(method)
      const short = pay(full.amount - full.amount / 100n, BUYER_WALLET)

      await deliver(newTxHash(), [short])
      await grantCredits()

      expect(await status(intent)).toBe(IntentStatus.COMPLETED)
      expect((await credits()).map((c) => c.bytes)).toEqual([
        bytesOf(intent, short),
      ])
      expect(bytesOf(intent, short)).toBeLessThan(GIB)
      expect((await filed()).map((m) => m.reason)).toEqual([
        IntentMispaymentReason.AMOUNT_OFF_QUOTE,
      ])
    })

    it('files a payment more than 1% short', async () => {
      const { intent, pay, full } = await createPurchase(method)

      await deliver(newTxHash(), [
        pay(full.amount - full.amount / 100n - 1n, BUYER_WALLET),
      ])
      await grantCredits()

      expect(await status(intent)).toBe(IntentStatus.PENDING)
      expect(await credits()).toEqual([])
      expect((await filed()).map((m) => m.reason)).toEqual([
        IntentMispaymentReason.UNDERPAID,
      ])
    })

    it('settles with a payment over the quote, for what it is worth', async () => {
      const { intent, pay, full } = await createPurchase(method)

      await deliver(newTxHash(), [pay(full.amount * 2n, BUYER_WALLET)])
      await grantCredits()

      expect(await status(intent)).toBe(IntentStatus.COMPLETED)
      expect((await credits()).map((c) => c.bytes)).toEqual([
        bytesOf(intent, pay(full.amount * 2n, BUYER_WALLET)),
      ])
    })
  })

  it('settles a purchase created without a quote with any payment', async () => {
    // Rows from before every purchase carried a size, until they expire.
    const { intent: sized, pay } = await createPurchase(AI3_NATIVE)
    const db = await getDatabase()
    await db.query(
      'UPDATE intents SET quoted_ai3_shannons = NULL WHERE id = $1',
      [sized.id],
    )

    await deliver(newTxHash(), [pay(SHANNONS_PER_BYTE, OTHER_WALLET)])
    await grantCredits()

    expect(await status(sized)).toBe(IntentStatus.COMPLETED)
    expect((await credits()).map((c) => c.bytes)).toEqual([1n])
  })

  describe('refused payments on the purchase', () => {
    const refused = async (intent: Intent) =>
      IntentsUseCases.getRefusedPayments(
        (await intentsRepository.getById(intent.id))!,
      )

    it('lists a short payment in the transaction the buyer registered', async () => {
      const { intent, pay, full } = await createPurchase(AI3_NATIVE)
      const buyerTx = newTxHash()
      await intentsRepository.setTxHashIfPending(intent.id, buyerTx)

      await deliver(buyerTx, [pay(full.amount / 2n, BUYER_WALLET)])

      expect(await refused(intent)).toMatchObject([
        {
          reason: IntentMispaymentReason.UNDERPAID,
          txHash: buyerTx,
          logIndex: 0,
          paymentAmount: full.amount / 2n,
        },
      ])
    })

    it('does not list payments from other transactions', async () => {
      const { intent, pay } = await createPurchase(AI3_NATIVE)
      await intentsRepository.setTxHashIfPending(intent.id, newTxHash())

      await deliver(newTxHash(), [pay(1n, OTHER_WALLET)])

      expect(await refused(intent)).toEqual([])
    })

    it('lists nothing once the purchase is settled', async () => {
      const { intent, pay, full } = await createPurchase(AI3_NATIVE)
      const buyerTx = newTxHash()
      await intentsRepository.setTxHashIfPending(intent.id, buyerTx)

      await deliver(buyerTx, [pay(1n, BUYER_WALLET), full])

      expect(await status(intent)).toBe(IntentStatus.CONFIRMED)
      expect(await refused(intent)).toEqual([])
    })

    it('does not list a payment that settled the purchase off the quote', async () => {
      const { intent, pay, full } = await createPurchase(AI3_NATIVE)
      const buyerTx = newTxHash()
      await intentsRepository.setTxHashIfPending(intent.id, buyerTx)
      // Read while pending, as GET /intents/:id reads it, and settled before
      // the rows are read.
      const pending = (await intentsRepository.getById(intent.id))!

      await deliver(buyerTx, [
        pay(full.amount - full.amount / 200n, BUYER_WALLET),
      ])

      expect(await filed()).toMatchObject([
        { reason: IntentMispaymentReason.AMOUNT_OFF_QUOTE, txHash: buyerTx },
      ])
      expect(await IntentsUseCases.getRefusedPayments(pending)).toEqual([])
    })

    it('does not list a payment for another purchase in the same transaction', async () => {
      const mine = await createPurchase(AI3_NATIVE)
      const other = await createPurchase(AI3_NATIVE)
      const tx = newTxHash()
      await intentsRepository.setTxHashIfPending(mine.intent.id, tx)

      await deliver(tx, [other.pay(1n, OTHER_WALLET)])

      expect(await filed()).toMatchObject([
        { intentId: other.intent.id, txHash: tx },
      ])
      expect(await refused(mine.intent)).toEqual([])
    })

    it('returns them on GET /intents/:id, field by field', async () => {
      const { intent, pay, full } = await createPurchase(AI3_NATIVE)
      const buyerTx = newTxHash()
      await intentsRepository.setTxHashIfPending(intent.id, buyerTx)
      await deliver(buyerTx, [pay(full.amount / 2n, BUYER_WALLET)])

      jest.spyOn(AuthManager, 'getUserFromAccessToken').mockResolvedValue(user)
      const json = jest.fn()
      const res = { status: jest.fn(() => ({ json })) }
      const layer = (
        intentsController as unknown as {
          stack: {
            route?: {
              path: string
              methods: Record<string, boolean>
              stack: { handle: (req: Request, res: Response) => unknown }[]
            }
          }[]
        }
      ).stack.find((l) => l.route?.path === '/:id' && l.route.methods.get)
      await layer!.route!.stack[0].handle(
        {
          params: { id: intent.id },
          headers: {
            authorization: 'Bearer token',
            'x-auth-provider': 'google',
          },
        } as unknown as Request,
        res as unknown as Response,
      )

      expect(res.status).toHaveBeenCalledWith(200)
      expect(json.mock.calls[0][0]).toMatchObject({
        id: intent.id,
        status: IntentStatus.PENDING,
      })
      expect(
        (json.mock.calls[0][0] as { refusedPayments: unknown }).refusedPayments,
      ).toEqual([
        {
          reason: IntentMispaymentReason.UNDERPAID,
          txHash: buyerTx,
          logIndex: 0,
          paymentAmount: (full.amount / 2n).toString(),
          tokenAmount: undefined,
        },
      ])
    })
  })

  it('leaves a purchase with only a small payment to expire', async () => {
    const { intent, pay, full } = await createPurchase(AI3_NATIVE)
    await deliver(newTxHash(), [pay(1n, OTHER_WALLET)])
    await closeWindow()

    await deliver(newTxHash(), [full])
    await grantCredits()

    expect(await credits()).toEqual([])
    expect((await filed()).map((m) => m.reason).sort()).toEqual(
      [
        IntentMispaymentReason.INTENT_EXPIRED,
        IntentMispaymentReason.UNDERPAID,
      ].sort(),
    )
    expect(await status(intent)).toBe(IntentStatus.PENDING)
  })
})
