import { Router } from 'express'
import { asyncSafeHandler } from '../../shared/utils/express.js'
import { handleAuth } from '../../infrastructure/services/auth/express.js'
import { CreditsUseCases } from '../../core/users/credits.js'
import {
  handleInternalError,
  handleInternalErrorResult,
} from '../../shared/utils/neverthrow.js'
import { handleError } from '../../errors/index.js'
import { PurchasedCredit, UserWithOrganization } from '@auto-drive/models'
import type { AdminUserCreditBatchRow } from '../../infrastructure/repositories/users/purchasedCredits.js'
import { featureFlagMiddleware } from '../../core/featureFlags/express.js'
import { AccountsUseCases } from '../../core/users/accounts.js'

export const creditsController = Router()

// Every route needs the buyCredits flag, except that members of a partner
// account read their own credits without it: a partner's free credits are
// batches too, and its members may sign in with any provider.
const buyCredits = featureFlagMiddleware('buyCredits')
const ownCredits = featureFlagMiddleware(
  'buyCredits',
  async (user: UserWithOrganization) =>
    !!user.organizationId &&
    (await AccountsUseCases.getOrCreateAccount(user)).isPartner,
)

// ---------------------------------------------------------------------------
// Serialisation helpers
// ---------------------------------------------------------------------------

// PurchasedCredit rows contain bigint fields that cannot be JSON-serialised
// directly.  We convert each bigint to a string so the wire format is stable
// and the frontend can parse them with BigInt() or a numeric library.
const serializeBatchWithIntent = (batch: AdminUserCreditBatchRow) => ({
  ...serializeCredit(batch),
  userPublicId: batch.userPublicId,
  paymentAmount: batch.paymentAmount?.toString() ?? null,
  shannonsPerByte: batch.shannonsPerByte.toString(),
  txHash: batch.txHash ?? null,
  fromAddress: batch.fromAddress ?? null,
  paymentMethod: batch.paymentMethod,
  tokenAmount: batch.tokenAmount?.toString() ?? null,
  quotedTokenAmount: batch.quotedTokenAmount?.toString() ?? null,
  quotedAi3Shannons: batch.quotedAi3Shannons?.toString() ?? null,
})

export const serializeCredit = <T extends PurchasedCredit>(credit: T) => ({
  ...credit,
  uploadBytesOriginal: credit.uploadBytesOriginal.toString(),
  uploadBytesRemaining: credit.uploadBytesRemaining.toString(),
  downloadBytesOriginal: credit.downloadBytesOriginal.toString(),
  downloadBytesRemaining: credit.downloadBytesRemaining.toString(),
  refundedUploadBytes: credit.refundedUploadBytes?.toString() ?? null,
})

// ---------------------------------------------------------------------------
// GET /credits/summary
// Returns the authenticated user's credit totals, next expiry, and whether
// they can still make a purchase without hitting the per-account cap.
// ---------------------------------------------------------------------------

creditsController.get(
  '/summary',
  ownCredits,
  asyncSafeHandler(async (req, res) => {
    const user = await handleAuth(req, res)
    if (!user) {
      return
    }

    const result = await handleInternalError(
      CreditsUseCases.getSummary(user),
      'Failed to get credit summary',
    )
    if (result.isErr()) {
      handleError(result.error, res)
      return
    }

    const summary = result.value
    res.status(200).json({
      uploadBytesRemaining: summary.uploadBytesRemaining.toString(),
      freeUploadBytesRemaining: summary.freeUploadBytesRemaining.toString(),
      totalPurchasedBytesOriginal:
        summary.totalPurchasedBytesOriginal.toString(),
      downloadBytesRemaining: summary.downloadBytesRemaining.toString(),
      nextExpiryDate: summary.nextExpiryDate ?? null,
      batchCount: summary.batchCount,
      canPurchase: summary.canPurchase,
      maxPurchasableBytes: summary.maxPurchasableBytes.toString(),
      googleVerified: summary.googleVerified,
      expiryDays: summary.expiryDays,
    })
  }),
)

// ---------------------------------------------------------------------------
// GET /credits/batches
// Returns the full purchase history for the authenticated user, including
// already-expired rows, ordered newest-first.
// ---------------------------------------------------------------------------

creditsController.get(
  '/batches',
  ownCredits,
  asyncSafeHandler(async (req, res) => {
    const user = await handleAuth(req, res)
    if (!user) {
      return
    }

    const result = await handleInternalError(
      CreditsUseCases.getBatches(user),
      'Failed to get credit batches',
    )
    if (result.isErr()) {
      handleError(result.error, res)
      return
    }

    res.status(200).json(result.value.map(serializeCredit))
  }),
)

// ---------------------------------------------------------------------------
// GET /credits/batches/expiring
// Returns active rows expiring within 30 days for the authenticated user.
// Useful for frontend expiry-warning banners.
// ---------------------------------------------------------------------------

creditsController.get(
  '/batches/expiring',
  ownCredits,
  asyncSafeHandler(async (req, res) => {
    const user = await handleAuth(req, res)
    if (!user) {
      return
    }

    const result = await handleInternalError(
      CreditsUseCases.getExpiringBatches(user),
      'Failed to get expiring credit batches',
    )
    if (result.isErr()) {
      handleError(result.error, res)
      return
    }

    res.status(200).json(result.value.map(serializeCredit))
  }),
)

// ---------------------------------------------------------------------------
// GET /credits/batches/all
// Admin-only: all credit batches across every user, newest-first.
// Each row includes the owner's userPublicId for easy cross-referencing
// with the admin user table.  Returns 403 for non-admin callers.
//
// NOTE: registered BEFORE GET /credits/batches so Express does not attempt
// to match the literal string "all" against the existing /batches route
// (they are separate paths and Express won't confuse them, but ordering
// here keeps the admin routes grouped together).
// ---------------------------------------------------------------------------

creditsController.get(
  '/batches/all',
  buyCredits,
  asyncSafeHandler(async (req, res) => {
    const user = await handleAuth(req, res)
    if (!user) {
      return
    }

    const result = await handleInternalErrorResult(
      CreditsUseCases.getAllBatches(user),
      'Failed to get all credit batches',
    )
    if (result.isErr()) {
      handleError(result.error, res)
      return
    }

    res.status(200).json(
      result.value.map((batch) => ({
        ...serializeCredit(batch),
        userPublicId: batch.userPublicId,
        fromAddress: batch.fromAddress ?? null,
        paymentMethod: batch.paymentMethod,
      })),
    )
  }),
)

// ---------------------------------------------------------------------------
// GET /credits/batches/user/:userPublicId
// Admin-only: all credit batches for a specific user, newest-first.
// Includes the original payment, effective purchase quote, locked byte price,
// purchasing wallet and transaction for payment history and AI3 refunds.
// Returns 403 for non-admin callers.
// ---------------------------------------------------------------------------

creditsController.get(
  '/batches/user/:userPublicId',
  buyCredits,
  asyncSafeHandler(async (req, res) => {
    const user = await handleAuth(req, res)
    if (!user) {
      return
    }

    const { userPublicId } = req.params

    const result = await handleInternalErrorResult(
      CreditsUseCases.getUserBatches(user, userPublicId),
      'Failed to get user credit batches',
    )
    if (result.isErr()) {
      handleError(result.error, res)
      return
    }

    res.status(200).json(result.value.map(serializeBatchWithIntent))
  }),
)

// ---------------------------------------------------------------------------
// GET /credits/batches/account/:accountId
// Admin-only: all credit batches credited to an account, newest-first, with
// the buyer (userPublicId) and payment fields of each batch's intent.
// Returns 403 for non-admin callers.
// ---------------------------------------------------------------------------

creditsController.get(
  '/batches/account/:accountId',
  buyCredits,
  asyncSafeHandler(async (req, res) => {
    const user = await handleAuth(req, res)
    if (!user) {
      return
    }

    const result = await handleInternalErrorResult(
      CreditsUseCases.getAccountBatches(user, req.params.accountId),
      'Failed to get account credit batches',
    )
    if (result.isErr()) {
      handleError(result.error, res)
      return
    }

    res.status(200).json(result.value.map(serializeBatchWithIntent))
  }),
)

// ---------------------------------------------------------------------------
// POST /credits/batches/refund
// Admin-only: marks several credit batches as refunded in one atomic
// operation. Body: { batchIds: string[], refundTxHash: string }.
// The refund transaction hash is mandatory — the same hash is recorded on
// every batch (one on-chain AI3 transfer can cover multiple batches of the
// same account paid from the same purchasing wallet; spanning accounts or
// paying wallets is rejected with 400).
// All-or-nothing: if any id is unknown nothing is updated (404).
// Already-refunded batches are skipped (idempotent).
// Returns 403 for non-admin callers, 400 for missing/malformed input.
//
// NOTE: registered BEFORE POST /credits/batches/:id/refund so the literal
// path segment "refund" is not captured as an :id parameter.
// ---------------------------------------------------------------------------

creditsController.post(
  '/batches/refund',
  buyCredits,
  asyncSafeHandler(async (req, res) => {
    const user = await handleAuth(req, res)
    if (!user) {
      return
    }

    const { batchIds, refundTxHash } = req.body ?? {}

    const result = await handleInternalErrorResult(
      CreditsUseCases.refundBatches(user, batchIds, refundTxHash),
      'Failed to refund credit batches',
    )
    if (result.isErr()) {
      handleError(result.error, res)
      return
    }

    res.status(200).json({
      ok: true,
      refundedCount: result.value.refundedCount,
      alreadyRefundedCount: result.value.alreadyRefundedCount,
    })
  }),
)

// ---------------------------------------------------------------------------
// POST /credits/batches/:id/refund
// Admin-only: marks a credit batch as refunded (zeros remaining bytes,
// sets refunded_at, records the mandatory refund transaction hash).
// Body: { refundTxHash: string } — required; requests without a valid
// 0x-prefixed 64-hex-char hash are rejected with 400 and the batch is NOT
// marked as refunded. Idempotent — safe to call multiple times.
// Returns 403 for non-admin callers, 404 if the batch is not found.
// ---------------------------------------------------------------------------

creditsController.post(
  '/batches/:id/refund',
  buyCredits,
  asyncSafeHandler(async (req, res) => {
    const user = await handleAuth(req, res)
    if (!user) {
      return
    }

    const { id } = req.params
    const { refundTxHash } = req.body ?? {}

    const result = await handleInternalErrorResult(
      CreditsUseCases.refundBatch(user, id, refundTxHash),
      'Failed to refund credit batch',
    )
    if (result.isErr()) {
      handleError(result.error, res)
      return
    }

    res.status(200).json({ ok: true })
  }),
)

// ---------------------------------------------------------------------------
// GET /credits/economics
// Admin-only: system-wide credit stats (expiring totals, byte volumes).
// Returns 403 for non-admin users.
// ---------------------------------------------------------------------------

creditsController.get(
  '/economics',
  buyCredits,
  asyncSafeHandler(async (req, res) => {
    const user = await handleAuth(req, res)
    if (!user) {
      return
    }

    const result = await handleInternalErrorResult(
      CreditsUseCases.getEconomics(user),
      'Failed to get credit economics',
    )
    if (result.isErr()) {
      handleError(result.error, res)
      return
    }

    const economics = result.value
    res.status(200).json({
      totalExpiringWithin30Days: economics.totalExpiringWithin30Days,
      totalExpiringUploadBytes: economics.totalExpiringUploadBytes.toString(),
      totalExpiringDownloadBytes:
        economics.totalExpiringDownloadBytes.toString(),
    })
  }),
)
