/**
 * Pure utility functions for credit cap, expiry and payment presentation.
 * Extracted so they can be unit-tested without a React environment.
 */

import {
  AccountInfo,
  PaymentMethod,
  PurchasedCreditKind,
  USD_RATE_SCALE,
  UsageFreeCreditChange,
  USDC_DECIMALS,
} from '@auto-drive/models';
import { shannonsToAi3 } from '@autonomys/auto-utils';
import { formatUsdcAmount, formatUsdPerAi3 } from './usdc';
import type { CreditSummaryResponse } from '../services/api';

/**
 * Whole MiB to bytes.  The single conversion used both to decide locally
 * whether a purchase fits under the cap and to tell the backend what size to
 * check — the client's own verdict and the number the server re-checks must
 * come from the same arithmetic, or a purchase can pass here and be rejected
 * there.
 */
export const mibToBytes = (mib: number): bigint =>
  BigInt(mib) * BigInt(1024 * 1024);

/**
 * Coerce an untrusted size into the whole MiB the rest of this module requires,
 * or null when it is not a size at all.
 *
 * `sizeMB` normally comes from `inputToMib`, which already rounds. But it is
 * also re-hydrated from the query string by PurchaseCredits/index.tsx, whose
 * numeric coercion accepts anything matching `^-?\d+(\.\d+)?$` — so
 * `?step=3&sizeMB=0.5` puts a fraction into the same variable, and a
 * non-numeric `?sizeMB=abc` puts a string there. `BigInt()` throws a RangeError
 * on both, which reaches the user as `The number 0.5 cannot be converted to a
 * BigInt`.
 *
 * Deliberately NOT folded into `mibToBytes` as a rounding guard. Callers pass
 * the same size to `mibToBytes` and to the AI3 pricing helper, and only the
 * former would round — pricing the payment at 0.5 MiB while cap-checking 1 MiB,
 * which is the exact divergence `mibToBytes` exists to prevent. Normalising
 * once, before either is called, keeps them derived from one number.
 *
 * `Number.isSafeInteger` rather than `Number.isFinite`, because finite is not
 * enough: `?sizeMB=1e308` and a 308-digit `?sizeMB=999…9` both survive rounding
 * as finite doubles, and the pricing helper then evaluates `mib * 1048576` to
 * `Infinity` before its own `BigInt()` — the same RangeError this exists to
 * remove, one conversion earlier. Anything a purchase could legitimately be is
 * many orders of magnitude below 2^53 (the per-account cap is ~102,400 MiB), so
 * nothing real is excluded.
 */
export const normaliseMib = (value: unknown): number | null => {
  const mib = Math.round(Number(value));
  if (!Number.isSafeInteger(mib) || mib <= 0) return null;
  return mib;
};

/**
 * Returns true when `mib` whole MiB would exceed `maxPurchasableBytes`.
 * Always returns false when the cap is null (not yet loaded) or the value
 * is non-positive.  Shared by both the preset-package and custom-amount
 * flows so the null-guard and bytes-conversion logic lives in one place.
 */
export const isMibOverCap = (
  mib: number,
  maxPurchasableBytes: bigint | null,
): boolean => {
  if (maxPurchasableBytes === null || mib <= 0) return false;
  return mibToBytes(mib) > maxPurchasableBytes;
};

/**
 * Returns true when a named package (given as MB) would exceed the user's
 * remaining purchase cap.  Thin wrapper around {@link isMibOverCap} that
 * also handles the `undefined` case for optional package sizes.
 */
export const isPackageOverCap = (
  creditsInMB: number | undefined,
  maxPurchasableBytes: bigint | null,
): boolean => {
  if (creditsInMB === undefined) return false;
  return isMibOverCap(creditsInMB, maxPurchasableBytes);
};

/**
 * Computes the number of whole days remaining until `expiresAt`, rounding
 * down so that credits expiring today (< 1 day remaining) return 0.
 * Returns null when `expiresAt` is not provided.
 */
export const daysUntilExpiry = (expiresAt: Date | null): number | null => {
  if (!expiresAt) return null;
  return Math.max(
    0,
    Math.floor((expiresAt.getTime() - Date.now()) / (1000 * 60 * 60 * 24)),
  );
};

/**
 * Purchased upload bytes left. Before the credit summary loads, a partner's
 * balance less its free credits is what it bought: a partner has no free
 * storage (its upload limit is 0).
 */
export const purchasedUploadBytesLeft = (
  summary: { uploadBytesRemaining: string } | null,
  account: Pick<
    AccountInfo,
    'isPartner' | 'pendingUploadCredits' | 'freeUploadCredits'
  > | null,
): number => {
  if (summary) return Number(summary.uploadBytesRemaining);
  if (!account?.isPartner) return 0;
  return Math.max(0, account.pendingUploadCredits - account.freeUploadCredits);
};

/**
 * Whether to show the user's credits and credit history. Anyone signed in can
 * read them; they are worth showing to anyone who can buy credits, to a partner
 * (credits are its only storage) and to anyone holding purchased credits, for
 * example bought before buying was switched off.
 */
export const showsCredits = (
  canBuy: boolean,
  account: Pick<AccountInfo, 'isPartner'> | null,
  summary: Pick<CreditSummaryResponse, 'batchCount'> | null,
): boolean => canBuy || !!account?.isPartner || (summary?.batchCount ?? 0) > 0;

/**
 * Sums the `uploadBytesRemaining` across a list of wire-format credit batch
 * objects (where bigint fields are serialised as strings) and returns the
 * total as a BigInt.
 */
export const sumExpiringUploadBytes = (
  batches: { uploadBytesRemaining: string }[],
): bigint =>
  batches.reduce((acc, b) => acc + BigInt(b.uploadBytesRemaining), BigInt(0));

// ---------------------------------------------------------------------------
// Batch status classification — shared by CreditHistory and AdminCredits
// ---------------------------------------------------------------------------

export type BatchStatus =
  | 'active'
  | 'expiring'
  | 'depleted'
  | 'expired'
  | 'replaced';

export interface BatchStatusFields {
  kind: PurchasedCreditKind;
  expired: boolean;
  uploadBytesRemaining: string;
  expiresAt: string;
  /** Monthly free credits ended by a change to the monthly amount. */
  supersededAt?: string | null;
}

export const getBatchStatus = (batch: BatchStatusFields): BatchStatus => {
  // Depleted = 0 upload bytes remaining. Download bytes are deliberately
  // ignored — they are not allocated, consumed or enforced anywhere in the
  // app, so upload is the only balance that matters. Same definition as
  // isBatchRefundable and the backend expiry/refund guards.
  // Depleted wins over expired: a fully used-up batch forfeited nothing, so
  // it must never surface as "Expired" (which implies a refund is owed),
  // even if a stale expired flag is set on the row.
  if (BigInt(batch.uploadBytesRemaining) === BigInt(0)) return 'depleted';
  // Ended early because the monthly free amount changed; a batch for the rest
  // of the month took its place.
  if (batch.supersededAt) return 'replaced';
  if (batch.expired) return 'expired';
  // Monthly free credits always end within the month, so "expiring" would
  // show for their whole life.
  if (batch.kind === 'free_monthly') return 'active';
  const days = daysUntilExpiry(new Date(batch.expiresAt));
  if (days !== null && days <= 30) return 'expiring';
  return 'active';
};

/**
 * What a credit batch is: purchased credits, or free credits an admin granted.
 * Monthly free credits name their UTC month. Every place that shows a batch
 * names it with this, so free and purchased credits are never mistaken for
 * each other.
 */
export const describeBatchKind = (batch: {
  kind: PurchasedCreditKind;
  grantPeriod: string | null;
}): string => {
  if (batch.kind === 'purchase') return 'Purchased credits';
  if (batch.kind === 'free_one_time') return 'One-time free credits';
  if (!batch.grantPeriod) return 'Monthly free credits';
  const month = new Date(batch.grantPeriod).toLocaleDateString('en-US', {
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  });
  return `Monthly free credits, ${month}`;
};

/**
 * What a change to an account's free credits was, in words. Amounts are
 * formatted with `format`.
 */
export const describeFreeCreditChange = (
  change: Pick<
    UsageFreeCreditChange,
    'type' | 'period' | 'monthlyBefore' | 'monthlyAfter'
  >,
  format: (bytes: number) => string,
): string => {
  const month = change.period
    ? describeBatchKind({ kind: 'free_monthly', grantPeriod: change.period })
    : 'Monthly free credits';
  switch (change.type) {
    case 'grant':
      return 'One-time free credits granted';
    case 'monthly':
      return month;
    case 'expiry':
      return change.period
        ? `${month}: expired unused`
        : 'One-time free credits: expired unused';
    case 'monthly_change': {
      const before = Number(change.monthlyBefore ?? 0);
      const after = Number(change.monthlyAfter ?? 0);
      if (change.monthlyBefore === null || change.monthlyAfter === null) {
        return 'Monthly amount changed';
      }
      if (before === 0) return `Monthly amount set to ${format(after)}`;
      if (after === 0) {
        return `Monthly free credits stopped (were ${format(before)})`;
      }
      return `Monthly amount ${after > before ? 'raised' : 'lowered'} from ${format(before)} to ${format(after)}`;
    }
  }
};

// ---------------------------------------------------------------------------
// Refundability — shared by AdminCredits and AdminUserCredits so the two
// admin views cannot drift.
// ---------------------------------------------------------------------------

export interface RefundableFields {
  /** ISO timestamp of the refund action, or null if not yet refunded. */
  refundedAt: string | null;
  uploadBytesRemaining: string;
}

/**
 * A batch is refundable when it has not been refunded yet AND still has
 * unused upload bytes. Depleted batches (0 upload bytes remaining)
 * forfeited nothing, so no refund is ever owed on them — they must not be
 * offered for refund even if a stale `expired` flag is set on the row.
 * Download bytes are deliberately ignored — they are not allocated,
 * consumed or enforced anywhere in the app.
 */
export const isBatchRefundable = (batch: RefundableFields): boolean =>
  batch.refundedAt === null && BigInt(batch.uploadBytesRemaining) > BigInt(0);

export const STATUS_CLASSES: Record<BatchStatus, string> = {
  active:
    'bg-green-100 text-green-800 dark:bg-green-900/30 dark:text-green-400',
  expiring:
    'bg-amber-100 text-amber-800 dark:bg-amber-900/30 dark:text-amber-400',
  depleted: 'bg-gray-100 text-gray-600 dark:bg-gray-800 dark:text-gray-400',
  expired: 'bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-400',
  replaced: 'bg-gray-100 text-gray-600 dark:bg-gray-800 dark:text-gray-400',
};

export const STATUS_LABEL: Record<BatchStatus, string> = {
  active: 'Active',
  expiring: 'Expiring soon',
  depleted: 'Depleted',
  expired: 'Expired',
  replaced: 'Replaced',
};

/** Payment amounts and the effective purchase-time USDC/AI3 quote. */
export interface PaymentFields {
  paymentMethod: PaymentMethod;
  paymentAmount: string | null;
  tokenAmount: string | null;
  quotedTokenAmount: string | null;
  quotedAi3Shannons: string | null;
}

/** The asset a purchase was paid in. All refunds are sent in AI3. */
export const PAYMENT_METHOD_ASSET: Record<PaymentMethod, string> = {
  [PaymentMethod.AI3_NATIVE]: 'AI3',
  [PaymentMethod.USDC_ETH]: 'USDC',
};

const SHANNONS_PER_AI3 = BigInt(10) ** BigInt(18);
const USDC_SCALE = BigInt(10) ** BigInt(USDC_DECIMALS);
/** Decimals the USD/AI3 rate is rendered at. */
const RATE_DECIMALS = 6;

const toBigInt = (value: string | null): bigint | null =>
  value === null ? null : BigInt(value);

export const formatAi3 = (shannons: bigint): string =>
  `${shannonsToAi3(shannons, { trimTrailingZeros: true })} AI3`;

export const describePayment = (batch: PaymentFields) => {
  if (batch.paymentMethod !== PaymentMethod.USDC_ETH) {
    const shannons = toBigInt(batch.paymentAmount);
    return {
      amountPaid: shannons === null ? '—' : formatAi3(shannons),
      quotedFor: null,
      offQuoteNote: null,
      rate: null,
    };
  }

  const received = toBigInt(batch.tokenAmount);
  const quoted = toBigInt(batch.quotedTokenAmount);
  const quotedAi3 = toBigInt(batch.quotedAi3Shannons);

  return {
    amountPaid: received === null ? '—' : `${formatUsdcAmount(received)} USDC`,
    quotedFor: quotedAi3 === null ? null : formatAi3(quotedAi3),
    offQuoteNote:
      received !== null && quoted !== null && received !== quoted
        ? `Quoted ${formatUsdcAmount(quoted)} USDC, received ` +
          `${formatUsdcAmount(received)} USDC — credited pro-rata`
        : null,
    // The quote pair includes the margin paid by the buyer.
    rate:
      quoted !== null && quotedAi3 !== null && quotedAi3 !== BigInt(0)
        ? formatUsdPerAi3(
            (quoted * SHANNONS_PER_AI3 * USD_RATE_SCALE) /
              (USDC_SCALE * quotedAi3),
            RATE_DECIMALS,
          )
        : null,
  };
};

export interface RefundSizingFields extends PaymentFields {
  uploadBytesOriginal: string;
  uploadBytesRemaining: string;
  shannonsPerByte: string;
}

/**
 * Informational refund in AI3 for the unused storage in these batches.
 * Convert USDC received using the locked quote's effective rate (including
 * margin), then take the unused share. Keep the arithmetic in integers and
 * round down once, to shannons. Never use today's rate or the raw oracle rate.
 * If any USDC batch lacks conversion data, omit the entire suggestion rather
 * than showing a partial total. Transfers are made and confirmed manually.
 */
export const suggestedRefund = (
  batches: RefundSizingFields[],
): string | null => {
  if (batches.length === 0) return null;

  let shannons = BigInt(0);
  for (const batch of batches) {
    const remaining = BigInt(batch.uploadBytesRemaining);
    if (remaining === BigInt(0)) continue;

    if (batch.paymentMethod === PaymentMethod.USDC_ETH) {
      const paid = toBigInt(batch.tokenAmount);
      const quoted = toBigInt(batch.quotedTokenAmount);
      const quotedAi3 = toBigInt(batch.quotedAi3Shannons);
      const original = BigInt(batch.uploadBytesOriginal);
      if (
        paid === null ||
        paid <= BigInt(0) ||
        quoted === null ||
        quoted <= BigInt(0) ||
        quotedAi3 === null ||
        quotedAi3 <= BigInt(0) ||
        original <= BigInt(0)
      )
        return null;

      shannons += (paid * quotedAi3 * remaining) / (quoted * original);
    } else {
      shannons += remaining * BigInt(batch.shannonsPerByte);
    }
  }
  return shannons === BigInt(0) ? null : formatAi3(shannons);
};

export interface PurchaseSummaryFields extends PaymentFields {
  uploadBytesOriginal: string;
  uploadBytesRemaining: string;
  expired: boolean;
  refundedAt: string | null;
}

/**
 * Totals for an account's purchase history: bytes bought, bytes still usable
 * (not expired, not refunded) and the amount paid in each asset. Amounts are
 * kept per asset because AI3 and USDC purchases cannot be summed.
 */
export const summarizePurchases = (batches: PurchaseSummaryFields[]) => {
  let bytesPurchased = BigInt(0);
  let bytesRemaining = BigInt(0);
  let ai3Paid = BigInt(0);
  let usdcPaid = BigInt(0);
  let refundedCount = 0;

  for (const batch of batches) {
    bytesPurchased += BigInt(batch.uploadBytesOriginal);
    if (batch.refundedAt !== null) refundedCount += 1;
    else if (!batch.expired)
      bytesRemaining += BigInt(batch.uploadBytesRemaining);

    if (batch.paymentMethod === PaymentMethod.USDC_ETH) {
      usdcPaid += toBigInt(batch.tokenAmount) ?? BigInt(0);
    } else {
      ai3Paid += toBigInt(batch.paymentAmount) ?? BigInt(0);
    }
  }

  const paid = [
    ...(ai3Paid > BigInt(0) ? [formatAi3(ai3Paid)] : []),
    ...(usdcPaid > BigInt(0) ? [`${formatUsdcAmount(usdcPaid)} USDC`] : []),
  ];

  return {
    batchCount: batches.length,
    bytesPurchased,
    bytesRemaining,
    paid,
    refundedCount,
  };
};
