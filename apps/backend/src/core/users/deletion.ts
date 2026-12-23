import { err, ok, Result } from 'neverthrow'
import {
  Account,
  DeletionAuditEntry,
  DeletionRequest,
  IntentStatus,
  UserRole,
  UserWithOrganization,
} from '@auto-drive/models'
import { deletionAuditRepository } from '../../infrastructure/repositories/deletionAudit.js'
import { accountsRepository } from '../../infrastructure/repositories/users/accounts.js'
import { purchasedCreditsRepository } from '../../infrastructure/repositories/users/purchasedCredits.js'
import { AuthManager } from '../../infrastructure/services/auth/index.js'
import { ForbiddenError, NotFoundError } from '../../errors/index.js'
import { createLogger } from '../../infrastructure/drivers/logger.js'
import { getDatabase } from '../../infrastructure/drivers/pg.js'

const logger = createLogger('core:deletion')

// The personal organization the user was last moved into the partner
// organization from. Users are only moved into a partner organization from a
// personal one.
const getAccountMovedInFrom = async (
  publicId: string,
  partnerOrganizationId: string,
): Promise<Account | null> => {
  const changes = await AuthManager.getOrganizationMembershipChanges(
    partnerOrganizationId,
  )
  if (changes.isErr()) throw changes.error

  // Newest first.
  const moveIn = changes.value.find(
    (c) =>
      c.publicId === publicId &&
      c.toOrganizationId === partnerOrganizationId &&
      c.fromOrganizationId !== null &&
      c.fromOrganizationId !== partnerOrganizationId,
  )
  return moveIn?.fromOrganizationId
    ? accountsRepository.getByOrganizationId(moveIn.fromOrganizationId)
    : null
}

const anonymiseUserData = async (request: DeletionRequest): Promise<void> => {
  const db = await getDatabase()
  const publicId = request.userPublicId

  logger.info('Anonymising backend data for user %s', publicId)

  // Mark all object ownership records as deleted
  const ownershipResult = await db.query<{ count: string }>(
    `WITH updated AS (
      UPDATE object_ownership
      SET marked_as_deleted = CURRENT_TIMESTAMP
      WHERE oauth_provider = $1 AND oauth_user_id = $2
        AND marked_as_deleted IS NULL
      RETURNING 1
    )
    SELECT COUNT(*) AS count FROM updated`,
    [request.oauthProvider, request.oauthUserId],
  )
  const ownershipCount = parseInt(ownershipResult.rows[0].count)

  await deletionAuditRepository.createEntry(
    publicId,
    'object_ownership_anonymised',
    {
      recordsUpdated: ownershipCount,
    },
  )

  // Completion records name the user's files and serve only the user.
  await db.query(
    'DELETE FROM uploads.completed_uploads WHERE oauth_provider = $1 AND oauth_user_id = $2',
    [request.oauthProvider, request.oauthUserId],
  )

  // So do the user's S3 keys, with their metadata and version history.
  await db.query(
    'DELETE FROM "S3".object_versions WHERE owner_oauth_provider = $1 AND owner_oauth_user_id = $2',
    [request.oauthProvider, request.oauthUserId],
  )
  await db.query(
    'DELETE FROM "S3".object_mappings WHERE owner_oauth_provider = $1 AND owner_oauth_user_id = $2',
    [request.oauthProvider, request.oauthUserId],
  )
  await db.query(
    `DELETE FROM "S3".multipart_upload_meta meta
     USING uploads.uploads upload
     WHERE meta.upload_id = upload.id
       AND upload.oauth_provider = $1 AND upload.oauth_user_id = $2`,
    [request.oauthProvider, request.oauthUserId],
  )

  // Look up the user's account via their organization, before auth removes
  // the membership. Auth removes it only at the end, so a failed request still
  // forfeits if it is run again. Auth never retries a failed request: it has
  // to be reset to pending by hand.
  const user = await AuthManager.getUserFromPublicId(publicId)
  const account = user.organizationId
    ? await accountsRepository.getByOrganizationId(user.organizationId)
    : null

  // A personal account's only member is the user, so its credits are
  // forfeited. A partner account's credits belong to the partner, which keeps
  // them for its other and future members. A partner member's own personal
  // account is forfeited instead: an admin may have moved them out of it while
  // it still held credits, and only they could ever use those again. The
  // members aren't counted, so a membership change during the deletion can't
  // make this wrong: nobody is moved into a personal organization, and a user
  // is moved out of theirs only once they have no unresolved payments.
  const organizationCase = account?.isPartner
    ? 'partner_organization'
    : 'personal_organization'
  const personalAccount = account?.isPartner
    ? await getAccountMovedInFrom(publicId, account.organizationId)
    : account
  const forfeitedAccountId =
    personalAccount && !personalAccount.isPartner ? personalAccount.id : null

  // Expire the user's own pending intents, whether or not they have an
  // account. When the account is forfeited, its confirmed intents are expired
  // too, and the user's older ones that have no account and would be
  // credited to it: they would otherwise be credited afterwards. A partner
  // member has none of either, as they were moved with no unresolved payments
  // and newer intents record the buyer's current account. Intents go
  // before credits. A confirmation that completes first has inserted its
  // credits by the time they are expired below; one that comes later finds
  // its intent expired and inserts nothing.
  const intentsResult = await db.query<{ count: string }>(
    `WITH updated AS (
      UPDATE intents
      SET status = 'expired'
      WHERE status = ANY($3::text[])
        AND (account_id = $2
             OR (user_public_id = $1
                 AND (status = 'pending' OR account_id IS NULL)))
      RETURNING 1
    )
    SELECT COUNT(*) AS count FROM updated`,
    [
      publicId,
      forfeitedAccountId,
      forfeitedAccountId
        ? [IntentStatus.PENDING, IntentStatus.CONFIRMED]
        : [IntentStatus.PENDING],
    ],
  )
  const intentsExpired = parseInt(intentsResult.rows[0].count)

  await deletionAuditRepository.createEntry(publicId, 'intents_expired', {
    intentsExpired,
  })

  let creditsExpired = 0
  let uploadBytesForfeited = 0n
  let downloadBytesForfeited = 0n

  if (forfeitedAccountId) {
    const activeCredits =
      await purchasedCreditsRepository.getActiveByAccountId(forfeitedAccountId)

    for (const credit of activeCredits) {
      if (!credit.expired) {
        creditsExpired++
        uploadBytesForfeited += credit.uploadBytesRemaining
        downloadBytesForfeited += credit.downloadBytesRemaining
      }
    }

    // The batches end now, so expires_at is brought forward: usage reports
    // date an expiry by it.
    await db.query(
      `UPDATE purchased_credits
      SET expired = TRUE, expires_at = LEAST(expires_at, NOW()),
          updated_at = NOW()
      WHERE account_id = $1 AND expired = FALSE`,
      [forfeitedAccountId],
    )

    await deletionAuditRepository.createEntry(publicId, 'credits_expired', {
      creditsExpired,
      uploadBytesForfeited: uploadBytesForfeited.toString(),
      downloadBytesForfeited: downloadBytesForfeited.toString(),
    })
  }

  await AuthManager.executeAuthAnonymisation(request.id)

  await deletionAuditRepository.createEntry(
    publicId,
    'anonymisation_completed',
    {
      organizationCase,
      ownershipRecordsUpdated: ownershipCount,
      creditsExpired,
      uploadBytesForfeited: uploadBytesForfeited.toString(),
      downloadBytesForfeited: downloadBytesForfeited.toString(),
    },
  )

  logger.info(
    'Backend anonymisation complete for user %s: %d ownership records, %d credits expired',
    publicId,
    ownershipCount,
    creditsExpired,
  )
}

const processAnonymisation = async (
  request: DeletionRequest,
): Promise<void> => {
  logger.info(
    'Processing anonymisation for deletion request %s (user %s)',
    request.id,
    request.userPublicId,
  )

  try {
    // Step 1: Mark as processing (race-safe via conditional update)
    const processing = await AuthManager.markDeletionAsProcessing(request.id)
    if (!processing) {
      logger.warn(
        'Deletion request %s is no longer pending, skipping',
        request.id,
      )
      return
    }

    // Step 2: Anonymise backend and auth data
    await anonymiseUserData(request)

    // Step 3: Mark as completed
    await AuthManager.markDeletionAsCompleted(request.id)

    logger.info('Anonymisation completed for deletion request %s', request.id)
  } catch (error) {
    logger.error(
      'Anonymisation failed for deletion request %s: %s',
      request.id,
      error instanceof Error ? error.message : String(error),
    )

    try {
      await AuthManager.markDeletionAsFailed(
        request.id,
        `Anonymisation failed: ${error instanceof Error ? error.message : String(error)}`,
      )
    } catch (failError) {
      logger.error(
        'Failed to mark deletion request %s as failed: %s',
        request.id,
        failError instanceof Error ? failError.message : String(failError),
      )
    }
  }
}

const getAuditLog = async (
  executor: UserWithOrganization,
  userPublicId: string,
): Promise<Result<DeletionAuditEntry[], ForbiddenError | NotFoundError>> => {
  if (executor.role !== UserRole.Admin) {
    logger.warn(
      'Non-admin %s attempted to access deletion audit log',
      executor.publicId,
    )
    return err(new ForbiddenError('Admin access required'))
  }

  const entries = await deletionAuditRepository.getByUser(userPublicId)
  return ok(entries)
}

const getStats = async (
  executor: UserWithOrganization,
): Promise<
  Result<
    { totalAnonymisations: number; recentAnonymisations: number },
    ForbiddenError
  >
> => {
  if (executor.role !== UserRole.Admin) {
    return err(new ForbiddenError('Admin access required'))
  }

  const stats = await deletionAuditRepository.getStats()
  return ok(stats)
}

export const DeletionUseCases = {
  processAnonymisation,
  getAuditLog,
  getStats,
}
