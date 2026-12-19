import {
  DeletionRequest,
  DeletionRequestStatus,
  IntentStatus,
  OrganizationRole,
  UserWithOrganization,
} from '@auto-drive/models'
import { jest } from '@jest/globals'
import { ok } from 'neverthrow'
import { v4 as uuidv4 } from 'uuid'
import { getDatabase } from '../../../src/infrastructure/drivers/pg.js'
import {
  createMockUser,
  mockRabbitPublish,
  unmockMethods,
} from '../../utils/mocks.js'
import { dbMigration } from '../../utils/dbMigrate.js'
import { AccountsUseCases } from '../../../src/core/users/accounts.js'
import { DeletionUseCases } from '../../../src/core/users/deletion.js'
import { UploadsUseCases } from '../../../src/core/uploads/uploads.js'
import { AuthManager } from '../../../src/infrastructure/services/auth/index.js'
import { purchasedCreditsRepository } from '../../../src/infrastructure/repositories/users/purchasedCredits.js'
import { deletionAuditRepository } from '../../../src/infrastructure/repositories/deletionAudit.js'
import { s3ObjectMappingsRepository } from '../../../src/infrastructure/repositories/s3/objectMappings.js'

const insertIntent = async (
  userPublicId: string,
  status: IntentStatus,
  accountId: string | null = null,
): Promise<string> => {
  const db = await getDatabase()
  const id = `test-intent-${uuidv4()}`
  await db.query(
    `INSERT INTO intents
       (id, user_public_id, status, shannons_per_byte, expires_at, account_id)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [id, userPublicId, status, '1', new Date(Date.now() + 60_000), accountId],
  )
  return id
}

const getIntentStatus = async (id: string): Promise<string> => {
  const db = await getDatabase()
  const result = await db.query<{ status: string }>(
    'SELECT status FROM intents WHERE id = $1',
    [id],
  )
  return result.rows[0].status
}

const deletionRequestFor = (user: UserWithOrganization): DeletionRequest => ({
  id: uuidv4(),
  userPublicId: user.publicId,
  oauthProvider: user.oauthProvider,
  oauthUserId: user.oauthUserId,
  status: DeletionRequestStatus.Processing,
  requestedAt: new Date(),
  scheduledAnonymisationAt: new Date(),
  completedAt: null,
  cancelledAt: null,
  reason: null,
  adminNotes: null,
  createdAt: new Date(),
  updatedAt: new Date(),
})

describe('Deletion in personal and partner organizations', () => {
  let user: UserWithOrganization
  let accountId: string
  let pendingIntentId: string
  let confirmedIntentId: string

  beforeEach(async () => {
    mockRabbitPublish()
    await getDatabase()
    await dbMigration.up()

    user = createMockUser()
    accountId = (await AccountsUseCases.getOrCreateAccount(user)).id
    const purchaseIntentId = await insertIntent(
      user.publicId,
      IntentStatus.CONFIRMED,
    )
    await AccountsUseCases.addCreditsToAccount(
      { id: purchaseIntentId, userPublicId: user.publicId, accountId },
      BigInt(1000),
    )
    pendingIntentId = await insertIntent(user.publicId, IntentStatus.PENDING)
    confirmedIntentId = await insertIntent(
      user.publicId,
      IntentStatus.CONFIRMED,
      accountId,
    )

    jest.spyOn(AuthManager, 'getUserFromPublicId').mockResolvedValue(user)
    jest
      .spyOn(AuthManager, 'markDeletionAsProcessing')
      .mockImplementation(async (id) => ({
        ...deletionRequestFor(user),
        id,
      }))
    jest
      .spyOn(AuthManager, 'executeAuthAnonymisation')
      .mockResolvedValue(undefined)
    jest
      .spyOn(AuthManager, 'markDeletionAsCompleted')
      .mockResolvedValue(deletionRequestFor(user))
    jest
      .spyOn(AuthManager, 'getOrganizationMembershipChanges')
      .mockResolvedValue(ok([]))
  })

  afterEach(async () => {
    unmockMethods()
    jest.restoreAllMocks()
    await dbMigration.down()
  })

  const lastCompletion = async () => {
    const entries = await deletionAuditRepository.getByUser(user.publicId)
    return entries.find((e) => e.action === 'anonymisation_completed')
  }

  it('expires the credits of a personal account', async () => {
    await DeletionUseCases.processAnonymisation(deletionRequestFor(user))

    const { uploadBytesRemaining } =
      await purchasedCreditsRepository.getRemainingCredits(accountId)
    expect(uploadBytesRemaining).toBe(0n)
    expect(await getIntentStatus(pendingIntentId)).toBe(IntentStatus.EXPIRED)
    // Not yet credited, so it would otherwise reach the account afterwards.
    expect(await getIntentStatus(confirmedIntentId)).toBe(IntentStatus.EXPIRED)
    expect((await lastCompletion())?.details).toMatchObject({
      organizationCase: 'personal_organization',
      creditsExpired: 1,
    })
  })

  it('removes the completion records of the user and of no one else', async () => {
    const db = await getDatabase()
    const other = createMockUser()
    for (const owner of [user, other]) {
      await db.query(
        `INSERT INTO uploads.completed_uploads
           (upload_id, type, name, oauth_provider, oauth_user_id, cid, created_at)
         VALUES ($1, 'file', 'a.txt', $2, $3, 'cid', now())`,
        [uuidv4(), owner.oauthProvider, owner.oauthUserId],
      )
    }

    await DeletionUseCases.processAnonymisation(deletionRequestFor(user))

    const { rows } = await db.query(
      'SELECT oauth_user_id FROM uploads.completed_uploads',
    )
    expect(rows).toEqual([{ oauth_user_id: other.oauthUserId }])
  })

  it('removes the S3 records of the user and of no one else', async () => {
    const other = createMockUser()
    for (const owner of [user, other]) {
      await s3ObjectMappingsRepository.createMapping(
        owner.oauthProvider,
        owner.oauthUserId,
        'photos',
        'holiday.jpg',
        'cid',
        null,
        null,
        { userMetadata: { album: 'summer' } },
      )
      const upload = await UploadsUseCases.createFileUpload(
        owner,
        'draft.jpg',
        null,
        null,
      )
      await s3ObjectMappingsRepository.setMultipartMeta(upload.id, null, {
        userMetadata: { album: 'winter' },
      })
    }

    await DeletionUseCases.processAnonymisation(deletionRequestFor(user))

    const db = await getDatabase()
    for (const table of ['object_mappings', 'object_versions']) {
      const { rows } = await db.query(
        `SELECT owner_oauth_user_id FROM "S3".${table}`,
      )
      expect(rows).toEqual([{ owner_oauth_user_id: other.oauthUserId }])
    }
    const { rows } = await db.query(
      `SELECT u.oauth_user_id FROM "S3".multipart_upload_meta m
       JOIN uploads.uploads u ON u.id = m.upload_id`,
    )
    expect(rows).toEqual([{ oauth_user_id: other.oauthUserId }])
  })

  it('does not bring back the record of an upload that migrates after the deletion', async () => {
    const upload = await UploadsUseCases.createFileUpload(
      user,
      'a.txt',
      null,
      null,
    )
    await UploadsUseCases.uploadChunk(user, upload.id, 0, Buffer.from('hi'))
    await UploadsUseCases.completeUpload(user, upload.id)

    await DeletionUseCases.processAnonymisation(deletionRequestFor(user))
    await UploadsUseCases.processMigration(upload.id)

    const db = await getDatabase()
    const { rows } = await db.query('SELECT 1 FROM uploads.completed_uploads')
    expect(rows).toEqual([])
  })

  it('leaves purchases the user made for other accounts alone', async () => {
    const otherAccountId = (
      await AccountsUseCases.getOrCreateAccount(createMockUser())
    ).id
    const otherAccountIntentId = await insertIntent(
      user.publicId,
      IntentStatus.CONFIRMED,
      otherAccountId,
    )
    // From before intents recorded an account: credited to the buyer's
    // current account, which is the forfeited one.
    const legacyIntentId = await insertIntent(
      user.publicId,
      IntentStatus.CONFIRMED,
    )
    await DeletionUseCases.processAnonymisation(deletionRequestFor(user))

    expect(await getIntentStatus(otherAccountIntentId)).toBe(
      IntentStatus.CONFIRMED,
    )
    expect(await getIntentStatus(legacyIntentId)).toBe(IntentStatus.EXPIRED)
  })

  it('credits nothing when the confirmation lands after the deletion', async () => {
    await DeletionUseCases.processAnonymisation(deletionRequestFor(user))
    // The poller read the intent while it was still confirmed.
    const credited = await AccountsUseCases.addCreditsToAccount(
      { id: confirmedIntentId, userPublicId: user.publicId, accountId },
      BigInt(500),
    )

    expect(credited.isErr()).toBe(true)
    const { uploadBytesRemaining } =
      await purchasedCreditsRepository.getRemainingCredits(accountId)
    expect(uploadBytesRemaining).toBe(0n)
    expect(await getIntentStatus(confirmedIntentId)).toBe(IntentStatus.EXPIRED)
  })

  // Auth marks a failed request Failed and never picks it up again, so this
  // is the run after someone reset it to pending by hand. The mocked
  // markDeletionAsProcessing stands in for that reset.
  it('keeps the membership when the cleanup fails, so a request reset by hand still forfeits', async () => {
    let member = true
    jest
      .spyOn(AuthManager, 'getUserFromPublicId')
      .mockImplementation(async () => ({
        ...user,
        organizationId: member ? user.organizationId : null,
      }))
    jest
      .spyOn(AuthManager, 'markDeletionAsFailed')
      .mockResolvedValue(deletionRequestFor(user))
    jest
      .spyOn(AuthManager, 'executeAuthAnonymisation')
      .mockRejectedValueOnce(new Error('auth unavailable'))
      .mockImplementation(async () => {
        member = false
      })

    await DeletionUseCases.processAnonymisation(deletionRequestFor(user))
    expect(member).toBe(true)

    await DeletionUseCases.processAnonymisation(deletionRequestFor(user))

    // The rerun still finds the account and forfeits it again.
    const entries = await deletionAuditRepository.getByUser(user.publicId)
    expect(entries.filter((e) => e.action === 'credits_expired')).toHaveLength(
      2,
    )
    expect(await getIntentStatus(confirmedIntentId)).toBe(IntentStatus.EXPIRED)
  })

  // A member added or removed during the deletion doesn't change this.
  it('keeps the credits of a partner account, even when the user is its last member', async () => {
    const db = await getDatabase()
    await db.query('UPDATE accounts SET is_partner = TRUE WHERE id = $1', [
      accountId,
    ])
    const otherPendingIntentId = await insertIntent(
      createMockUser().publicId,
      IntentStatus.PENDING,
    )

    await DeletionUseCases.processAnonymisation(deletionRequestFor(user))

    const { uploadBytesRemaining } =
      await purchasedCreditsRepository.getRemainingCredits(accountId)
    expect(uploadBytesRemaining).toBe(1000n)
    // Only the deleted user's own pending intents are expired. Confirmed ones
    // are still credited to the partner account.
    expect(await getIntentStatus(pendingIntentId)).toBe(IntentStatus.EXPIRED)
    expect(await getIntentStatus(confirmedIntentId)).toBe(
      IntentStatus.CONFIRMED,
    )
    expect(await getIntentStatus(otherPendingIntentId)).toBe(
      IntentStatus.PENDING,
    )
    expect((await lastCompletion())?.details).toMatchObject({
      organizationCase: 'partner_organization',
      creditsExpired: 0,
    })
  })

  it('keeps the credits of a partner account when one of its end users closes their account', async () => {
    const db = await getDatabase()
    await db.query('UPDATE accounts SET is_partner = TRUE WHERE id = $1', [
      accountId,
    ])
    const endUser = {
      ...user,
      oauthProvider: 'web3-wallet',
      organizationRole: OrganizationRole.PartnerEndUser,
      customerReference: 'person-1',
    }
    jest.spyOn(AuthManager, 'getUserFromPublicId').mockResolvedValue(endUser)
    // Enrolled, not moved in from an organization of their own.
    jest
      .spyOn(AuthManager, 'getOrganizationMembershipChanges')
      .mockResolvedValue(
        ok([
          {
            id: uuidv4(),
            publicId: user.publicId,
            fromOrganizationId: null,
            toOrganizationId: user.organizationId,
            role: OrganizationRole.PartnerEndUser,
            actor: uuidv4(),
            actorApiKeyId: 'key',
            endUserChange: null,
            uploadQuotaBytes: null,
            createdAt: new Date().toISOString(),
          },
        ]),
      )

    await DeletionUseCases.processAnonymisation(deletionRequestFor(endUser))

    const { uploadBytesRemaining } =
      await purchasedCreditsRepository.getRemainingCredits(accountId)
    expect(uploadBytesRemaining).toBe(1000n)
    expect((await lastCompletion())?.details).toMatchObject({
      organizationCase: 'partner_organization',
      creditsExpired: 0,
    })
  })

  it('expires the credits a partner member left on their personal account', async () => {
    const partnerMember = createMockUser()
    const partnerAccountId = (
      await AccountsUseCases.getOrCreateAccount(partnerMember)
    ).id
    const db = await getDatabase()
    await db.query('UPDATE accounts SET is_partner = TRUE WHERE id = $1', [
      partnerAccountId,
    ])
    const partnerIntentId = await insertIntent(
      partnerMember.publicId,
      IntentStatus.CONFIRMED,
    )
    await AccountsUseCases.addCreditsToAccount(
      {
        id: partnerIntentId,
        userPublicId: partnerMember.publicId,
        accountId: partnerAccountId,
      },
      BigInt(2000),
    )

    // Moved into the partner organization, leaving the credits behind.
    jest.spyOn(AuthManager, 'getUserFromPublicId').mockResolvedValue({
      ...user,
      organizationId: partnerMember.organizationId,
    })
    jest
      .spyOn(AuthManager, 'getOrganizationMembershipChanges')
      .mockResolvedValue(
        ok([
          {
            id: uuidv4(),
            publicId: user.publicId,
            fromOrganizationId: user.organizationId,
            toOrganizationId: partnerMember.organizationId,
            role: OrganizationRole.Member,
            actor: uuidv4(),
            actorApiKeyId: null,
            endUserChange: null,
            uploadQuotaBytes: null,
            createdAt: new Date().toISOString(),
          },
        ]),
      )

    await DeletionUseCases.processAnonymisation(deletionRequestFor(user))

    expect(
      (await purchasedCreditsRepository.getRemainingCredits(accountId))
        .uploadBytesRemaining,
    ).toBe(0n)
    expect(
      (await purchasedCreditsRepository.getRemainingCredits(partnerAccountId))
        .uploadBytesRemaining,
    ).toBe(2000n)
    expect((await lastCompletion())?.details).toMatchObject({
      organizationCase: 'partner_organization',
      creditsExpired: 1,
    })
  })
})
