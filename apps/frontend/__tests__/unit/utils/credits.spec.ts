import { isMibOverCap, isPackageOverCap, daysUntilExpiry, sumExpiringUploadBytes, getBatchStatus, describeBatchKind, describeFreeCreditChange, isBatchRefundable, mibToBytes, normaliseMib, summarizePurchases, purchasedUploadBytesLeft, showsCredits } from '../../../src/utils/credits'
import { PaymentMethod } from '@auto-drive/models'

// ---------------------------------------------------------------------------
// isMibOverCap (shared helper used by both package and custom-amount flows)
// ---------------------------------------------------------------------------

describe('isMibOverCap', () => {
  it('returns false when maxPurchasableBytes is null', () => {
    expect(isMibOverCap(100, null)).toBe(false)
  })

  it('returns false when mib is 0', () => {
    expect(isMibOverCap(0, BigInt(1024 * 1024))).toBe(false)
  })

  it('returns false when mib is negative', () => {
    expect(isMibOverCap(-5, BigInt(1024 * 1024))).toBe(false)
  })

  it('returns true when maxPurchasableBytes is 0n', () => {
    expect(isMibOverCap(1, 0n)).toBe(true)
  })

  it('returns false when requested bytes fit within the cap', () => {
    const cap = BigInt(10 * 1024 * 1024)
    expect(isMibOverCap(5, cap)).toBe(false)
  })

  it('returns false when requested bytes exactly equal the cap', () => {
    const cap = BigInt(10 * 1024 * 1024)
    expect(isMibOverCap(10, cap)).toBe(false)
  })

  it('returns true when requested bytes exceed the cap by 1 byte', () => {
    const cap = BigInt(10 * 1024 * 1024) - 1n
    expect(isMibOverCap(10, cap)).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// isPackageOverCap
// ---------------------------------------------------------------------------

describe('isPackageOverCap', () => {
  it('returns false when maxPurchasableBytes is null (cap not loaded)', () => {
    expect(isPackageOverCap(100, null)).toBe(false)
  })

  it('returns false when creditsInMB is undefined', () => {
    expect(isPackageOverCap(undefined, 1000n)).toBe(false)
  })

  it('returns false when package fits within the remaining cap', () => {
    // 10 MiB package, 20 MiB remaining cap
    const maxBytes = BigInt(20 * 1024 * 1024)
    expect(isPackageOverCap(10, maxBytes)).toBe(false)
  })

  it('returns false when package exactly equals the remaining cap', () => {
    const maxBytes = BigInt(10 * 1024 * 1024)
    expect(isPackageOverCap(10, maxBytes)).toBe(false)
  })

  it('returns true when package exceeds the remaining cap by 1 byte', () => {
    // cap is 1 byte short of 10 MiB
    const maxBytes = BigInt(10 * 1024 * 1024) - 1n
    expect(isPackageOverCap(10, maxBytes)).toBe(true)
  })

  it('returns true when the remaining cap is zero', () => {
    expect(isPackageOverCap(10, 0n)).toBe(true)
  })

  it('handles large enterprise package (1 GiB)', () => {
    // 500 MiB remaining — 1 GiB package should be over cap
    const maxBytes = BigInt(500 * 1024 * 1024)
    expect(isPackageOverCap(1024, maxBytes)).toBe(true)
  })

  it('handles large enterprise package within generous cap', () => {
    // 2 GiB remaining — 1 GiB package should fit
    const maxBytes = BigInt(2 * 1024 * 1024 * 1024)
    expect(isPackageOverCap(1024, maxBytes)).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// daysUntilExpiry
// ---------------------------------------------------------------------------

describe('daysUntilExpiry', () => {
  beforeEach(() => {
    jest.useFakeTimers()
  })

  afterEach(() => {
    jest.useRealTimers()
  })

  it('returns null when expiresAt is null', () => {
    expect(daysUntilExpiry(null)).toBeNull()
  })

  it('returns 1 for a date that expires in exactly 1 day', () => {
    const now = new Date('2026-01-01T00:00:00Z')
    jest.setSystemTime(now)
    const expiresAt = new Date('2026-01-02T00:00:00Z')
    expect(daysUntilExpiry(expiresAt)).toBe(1)
  })

  it('rounds down partial days so credits expiring today show 0', () => {
    const now = new Date('2026-01-01T00:00:00Z')
    jest.setSystemTime(now)
    // 1.5 days → floor → 1
    const expiresAt = new Date('2026-01-02T12:00:00Z')
    expect(daysUntilExpiry(expiresAt)).toBe(1)
  })

  it('returns 0 when credits expire later today (< 1 whole day remaining)', () => {
    const now = new Date('2026-01-01T00:00:00Z')
    jest.setSystemTime(now)
    // 0.5 days → floor → 0
    const expiresAt = new Date('2026-01-01T12:00:00Z')
    expect(daysUntilExpiry(expiresAt)).toBe(0)
  })

  it('returns 0 for a past expiry date (clamped)', () => {
    const now = new Date('2026-01-05T00:00:00Z')
    jest.setSystemTime(now)
    const expiresAt = new Date('2026-01-01T00:00:00Z')
    expect(daysUntilExpiry(expiresAt)).toBe(0)
  })

  it('returns 30 when expiry is exactly 30 days away', () => {
    const now = new Date('2026-01-01T00:00:00Z')
    jest.setSystemTime(now)
    const expiresAt = new Date('2026-01-31T00:00:00Z')
    expect(daysUntilExpiry(expiresAt)).toBe(30)
  })
})

// ---------------------------------------------------------------------------
// sumExpiringUploadBytes
// ---------------------------------------------------------------------------

describe('sumExpiringUploadBytes', () => {
  it('returns 0n for an empty array', () => {
    expect(sumExpiringUploadBytes([])).toBe(0n)
  })

  it('returns the correct sum for a single batch', () => {
    const batches = [{ uploadBytesRemaining: '1048576' }] // 1 MiB
    expect(sumExpiringUploadBytes(batches)).toBe(1048576n)
  })

  it('sums multiple batches correctly', () => {
    const batches = [
      { uploadBytesRemaining: '1048576' },   // 1 MiB
      { uploadBytesRemaining: '2097152' },   // 2 MiB
      { uploadBytesRemaining: '5242880' },   // 5 MiB
    ]
    expect(sumExpiringUploadBytes(batches)).toBe(8388608n) // 8 MiB total
  })

  it('handles large byte values without overflow', () => {
    // 1 GiB each, 3 batches → 3 GiB total
    const oneGiB = BigInt(1024 * 1024 * 1024)
    const batches = [
      { uploadBytesRemaining: oneGiB.toString() },
      { uploadBytesRemaining: oneGiB.toString() },
      { uploadBytesRemaining: oneGiB.toString() },
    ]
    expect(sumExpiringUploadBytes(batches)).toBe(oneGiB * 3n)
  })
})

// ---------------------------------------------------------------------------
// getBatchStatus
// ---------------------------------------------------------------------------

describe('getBatchStatus', () => {
  beforeEach(() => {
    jest.useFakeTimers()
    jest.setSystemTime(new Date('2026-06-01T00:00:00Z'))
  })

  afterEach(() => {
    jest.useRealTimers()
  })

  const makeBatch = (overrides: Partial<{ kind: 'purchase' | 'free_one_time' | 'free_monthly'; expired: boolean; uploadBytesRemaining: string; expiresAt: string; supersededAt: string | null }> = {}) => ({
    kind: 'purchase' as const,
    expired: false,
    uploadBytesRemaining: '1048576',
    expiresAt: '2026-12-01T00:00:00Z',
    ...overrides,
  })

  it('returns "expired" when batch.expired is true', () => {
    expect(getBatchStatus(makeBatch({ expired: true }))).toBe('expired')
  })

  it('returns "depleted" when uploadBytesRemaining is zero', () => {
    expect(getBatchStatus(makeBatch({ uploadBytesRemaining: '0' }))).toBe('depleted')
  })

  it('returns "expiring" when the batch expires within 30 days', () => {
    // 15 days from "now" (2026-06-01)
    expect(getBatchStatus(makeBatch({ expiresAt: '2026-06-16T00:00:00Z' }))).toBe('expiring')
  })

  it('returns "expiring" when the batch expires in exactly 30 days', () => {
    expect(getBatchStatus(makeBatch({ expiresAt: '2026-07-01T00:00:00Z' }))).toBe('expiring')
  })

  it('never returns "expiring" for monthly free credits', () => {
    expect(getBatchStatus(makeBatch({ kind: 'free_monthly', expiresAt: '2026-06-16T00:00:00Z' }))).toBe('active')
    // One-time free credits still warn.
    expect(getBatchStatus(makeBatch({ kind: 'free_one_time', expiresAt: '2026-06-16T00:00:00Z' }))).toBe('expiring')
  })

  it('returns "active" when the batch expires in more than 30 days', () => {
    expect(getBatchStatus(makeBatch({ expiresAt: '2026-07-02T00:00:00Z' }))).toBe('active')
  })

  it('prioritises "depleted" over "expired" (fully used batches owe no refund)', () => {
    expect(getBatchStatus(makeBatch({ expired: true, uploadBytesRemaining: '0' }))).toBe('depleted')
  })

  it('returns "replaced" for monthly free credits ended by a change to the amount', () => {
    const replaced = { supersededAt: '2026-05-20T00:00:00Z', expiresAt: '2026-05-20T00:00:00Z' }
    expect(getBatchStatus(makeBatch(replaced))).toBe('replaced')
    // Even once the expiry job has flagged its leftover as expired.
    expect(getBatchStatus(makeBatch({ ...replaced, expired: true }))).toBe('replaced')
    // A replaced batch that was used up is still just depleted.
    expect(getBatchStatus(makeBatch({ ...replaced, uploadBytesRemaining: '0' }))).toBe('depleted')
  })

  it('returns "expired" when the batch is expired with bytes remaining', () => {
    expect(getBatchStatus(makeBatch({ expired: true, uploadBytesRemaining: '1048576' }))).toBe('expired')
  })

  it('prioritises "depleted" over "expiring"', () => {
    expect(getBatchStatus(makeBatch({ uploadBytesRemaining: '0', expiresAt: '2026-06-10T00:00:00Z' }))).toBe('depleted')
  })
})

// ---------------------------------------------------------------------------
// describeBatchKind
// ---------------------------------------------------------------------------

describe('describeBatchKind', () => {
  it('labels purchases and one-time free credits', () => {
    expect(describeBatchKind({ kind: 'purchase', grantPeriod: null })).toBe('Purchased credits')
    expect(describeBatchKind({ kind: 'free_one_time', grantPeriod: null })).toBe('One-time free credits')
  })

  it('names the UTC month of monthly free credits', () => {
    expect(
      describeBatchKind({ kind: 'free_monthly', grantPeriod: '2026-11-01T00:00:00.000Z' }),
    ).toBe('Monthly free credits, November 2026')
    // A report gives the month as its first day.
    expect(describeBatchKind({ kind: 'free_monthly', grantPeriod: '2027-01-01' })).toBe(
      'Monthly free credits, January 2027',
    )
  })
})

describe('describeFreeCreditChange', () => {
  const format = (bytes: number) => `${bytes} B`
  const change = (
    overrides: Partial<Parameters<typeof describeFreeCreditChange>[0]>,
  ) =>
    describeFreeCreditChange(
      {
        type: 'monthly_change',
        period: '2026-11-01',
        monthlyBefore: null,
        monthlyAfter: null,
        ...overrides,
      },
      format,
    )

  it('names grants, monthly issues and expiries', () => {
    expect(change({ type: 'grant', period: null })).toBe('One-time free credits granted')
    expect(change({ type: 'monthly' })).toBe('Monthly free credits, November 2026')
    expect(change({ type: 'expiry' })).toBe(
      'Monthly free credits, November 2026: expired unused',
    )
    expect(change({ type: 'expiry', period: null })).toBe(
      'One-time free credits: expired unused',
    )
  })

  it('says how the monthly amount changed', () => {
    expect(change({ monthlyBefore: '10', monthlyAfter: '20' })).toBe(
      'Monthly amount raised from 10 B to 20 B',
    )
    expect(change({ monthlyBefore: '20', monthlyAfter: '5' })).toBe(
      'Monthly amount lowered from 20 B to 5 B',
    )
    expect(change({ monthlyBefore: '0', monthlyAfter: '5' })).toBe(
      'Monthly amount set to 5 B',
    )
    expect(change({ monthlyBefore: '5', monthlyAfter: '0' })).toBe(
      'Monthly free credits stopped (were 5 B)',
    )
    expect(change({})).toBe('Monthly amount changed')
  })
})

// ---------------------------------------------------------------------------
// isBatchRefundable
// ---------------------------------------------------------------------------

describe('isBatchRefundable', () => {
  const makeBatch = (
    overrides: Partial<{
      refundedAt: string | null
      uploadBytesRemaining: string
    }> = {},
  ) => ({
    refundedAt: null,
    uploadBytesRemaining: '1048576',
    ...overrides,
  })

  it('returns true for a non-refunded batch with upload bytes remaining', () => {
    expect(isBatchRefundable(makeBatch())).toBe(true)
  })

  it('returns false when the batch is already refunded', () => {
    expect(isBatchRefundable(makeBatch({ refundedAt: '2026-06-01T00:00:00Z' }))).toBe(false)
  })

  it('returns false for a depleted batch (0 upload bytes) — no refund is owed', () => {
    expect(isBatchRefundable(makeBatch({ uploadBytesRemaining: '0' }))).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// normaliseMib
//
// The size reaching Step 3 is not always the whole MiB inputToMib produces:
// PurchaseCredits/index.tsx re-hydrates it from the query string with a numeric
// coercion that accepts decimals, and leaves anything non-numeric as a string.
// mibToBytes calls BigInt(), which throws a RangeError on both — a raw
// `The number 0.5 cannot be converted to a BigInt` shown to whoever opened the
// link.
// ---------------------------------------------------------------------------

describe('normaliseMib', () => {
  // Characterisation, not a regression guard: this passes with or without
  // normaliseMib. It is here to pin WHY the rounding was not put inside
  // mibToBytes, so a later reader does not "simplify" it back in.
  it('mibToBytes throws on a fraction — the hazard this exists to remove', () => {
    // Witness for the bug: BigInt() rejects a non-integer outright, and the
    // RangeError reached the user as `The number 0.5 cannot be converted to a
    // BigInt`. formatCreditsInMbAsValue does not throw on the same input
    // (0.5 * 1048576 is a whole number), which is why the URL worked before the
    // cap pre-check started passing the size through mibToBytes as well.
    expect(() => mibToBytes(0.5)).toThrow(RangeError)
    expect(() => mibToBytes(NaN)).toThrow(RangeError)
  })

  it('passes a whole MiB through unchanged', () => {
    expect(normaliseMib(100)).toBe(100)
  })

  it('accepts the decimal string the query-param coercion produces', () => {
    // ?step=3&sizeMB=0.5 — the URL that used to reach the wallet and now must
    // not throw on its way there.
    expect(normaliseMib(0.5)).toBe(1)
    expect(normaliseMib('1024')).toBe(1024)
  })

  it('rounds a fraction to a whole MiB', () => {
    expect(normaliseMib(1.4)).toBe(1)
    expect(normaliseMib(1.5)).toBe(2)
  })

  it('rejects a size that is not a number', () => {
    // ?sizeMB=abc reaches the component as the string, not as NaN-coerced input.
    expect(normaliseMib('abc')).toBeNull()
    expect(normaliseMib(undefined)).toBeNull()
    expect(normaliseMib(null)).toBeNull()
    expect(normaliseMib(NaN)).toBeNull()
    expect(normaliseMib(Infinity)).toBeNull()
  })

  it('rejects a non-positive size', () => {
    expect(normaliseMib(0)).toBeNull()
    expect(normaliseMib(-5)).toBeNull()
    // Rounds to 0, which is not a purchase.
    expect(normaliseMib(0.4)).toBeNull()
  })

  it('produces a value mibToBytes can always convert', () => {
    // The whole point: every non-null return must survive BigInt().
    for (const raw of [0.5, 1.4, 2.5, '3', 100, 1.9999]) {
      const mib = normaliseMib(raw)
      expect(mib).not.toBeNull()
      expect(() => mibToBytes(mib as number)).not.toThrow()
    }
  })

  it('survives BOTH conversions Step 3 performs, not just mibToBytes', () => {
    // Step 3 passes the normalised size to the AI3 pricing helper AND to
    // mibToBytes. usePrices' formatCreditsInMbAsValue does
    // `BigInt(creditsInMb * BYTES_PER_MiB) * BigInt(shannonsPerByte)` — its own
    // BigInt(), on its own arithmetic — so a value that is safe for mibToBytes
    // is not automatically safe for it. That is the hole `Number.isFinite`
    // left: 1e308 rounds to itself, then 1e308 * 1048576 is Infinity.
    //
    // Replicated here rather than imported because the real one lives inside a
    // React hook; the arithmetic is what matters and is asserted verbatim.
    const priceArithmetic = (mib: number) => BigInt(mib * (1024 * 1024))

    for (const raw of [0.5, 1.4, '3', 100, 102400, 1.9999]) {
      const mib = normaliseMib(raw)
      expect(mib).not.toBeNull()
      expect(() => priceArithmetic(mib as number)).not.toThrow()
      expect(() => mibToBytes(mib as number)).not.toThrow()
    }
  })

  it('rejects a size that overflows the pricing arithmetic into Infinity', () => {
    // Reachable two ways: a 308-digit ?sizeMB=999…9 matches the query-param
    // regex and arrives as 1e308, and ?sizeMB=1e308 fails the regex but arrives
    // as a string Number() is happy to widen. Both are finite doubles, so a
    // Number.isFinite guard passes them straight into BigInt(Infinity).
    expect(normaliseMib('1e308')).toBeNull()
    expect(normaliseMib('9'.repeat(308))).toBeNull()
    expect(normaliseMib(Number.MAX_SAFE_INTEGER + 2)).toBeNull()
    // The boundary itself is still a number, however absurd a purchase.
    expect(normaliseMib(Number.MAX_SAFE_INTEGER)).toBe(Number.MAX_SAFE_INTEGER)
  })
})

// ---------------------------------------------------------------------------
// summarizePurchases
// ---------------------------------------------------------------------------

describe('summarizePurchases', () => {
  const batch = (overrides: Partial<Parameters<typeof summarizePurchases>[0][number]> = {}) => ({
    paymentMethod: PaymentMethod.AI3_NATIVE,
    paymentAmount: (BigInt(10) ** BigInt(18)).toString(),
    tokenAmount: null,
    quotedTokenAmount: null,
    quotedAi3Shannons: null,
    uploadBytesOriginal: '100',
    uploadBytesRemaining: '40',
    expired: false,
    refundedAt: null,
    ...overrides,
  })

  it('returns zeroes and no amounts for no purchases', () => {
    expect(summarizePurchases([])).toEqual({
      batchCount: 0,
      bytesPurchased: BigInt(0),
      bytesRemaining: BigInt(0),
      paid: [],
      refundedCount: 0,
    })
  })

  it('keeps AI3 and USDC totals separate', () => {
    const summary = summarizePurchases([
      batch(),
      batch(),
      batch({
        paymentMethod: PaymentMethod.USDC_ETH,
        paymentAmount: null,
        tokenAmount: '2500000',
      }),
    ])

    expect(summary.paid).toEqual(['2 AI3', '2.50 USDC'])
    expect(summary.bytesPurchased).toBe(BigInt(300))
  })

  it('excludes expired and refunded batches from the remaining bytes', () => {
    const summary = summarizePurchases([
      batch(),
      batch({ expired: true }),
      batch({ refundedAt: '2026-01-01T00:00:00Z' }),
    ])

    expect(summary.bytesRemaining).toBe(BigInt(40))
    expect(summary.refundedCount).toBe(1)
  })
})

// ---------------------------------------------------------------------------
// purchasedUploadBytesLeft
// ---------------------------------------------------------------------------

describe('purchasedUploadBytesLeft', () => {
  const partner = {
    isPartner: true,
    pendingUploadCredits: 8_000,
    freeUploadCredits: 3_000,
  }

  it('reads the credit summary when there is one', () => {
    expect(
      purchasedUploadBytesLeft({ uploadBytesRemaining: '4000' }, partner),
    ).toBe(4_000)
  })

  // Before the summary loads.
  it('derives a partner\'s purchased bytes from its account without a summary', () => {
    expect(purchasedUploadBytesLeft(null, partner)).toBe(5_000)
  })

  it('counts nothing for other accounts without a summary', () => {
    expect(
      purchasedUploadBytesLeft(null, { ...partner, isPartner: false }),
    ).toBe(0)
    expect(purchasedUploadBytesLeft(null, null)).toBe(0)
  })
})

// ---------------------------------------------------------------------------
// showsCredits
// ---------------------------------------------------------------------------

describe('showsCredits', () => {
  const regular = { isPartner: false }

  it('shows credits to anyone who can buy them', () => {
    expect(showsCredits(true, regular, null)).toBe(true)
  })

  it('shows a partner its credits without buying', () => {
    expect(showsCredits(false, { isPartner: true }, { batchCount: 0 })).toBe(true)
  })

  it('shows purchased credits held while buying is off', () => {
    expect(showsCredits(false, regular, { batchCount: 1 })).toBe(true)
  })

  it('hides credits from anyone else', () => {
    expect(showsCredits(false, regular, { batchCount: 0 })).toBe(false)
    expect(showsCredits(false, null, null)).toBe(false)
  })
})
