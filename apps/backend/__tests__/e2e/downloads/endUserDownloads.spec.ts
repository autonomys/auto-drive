import {
  InteractionType,
  OrganizationRole,
  SERVICE_USER_PROVIDER,
  User,
  UserRole,
  UserWithOrganization,
} from '@auto-drive/models'
import { jest } from '@jest/globals'
import { randomBytes } from 'crypto'
import { Response } from 'express'
import { ok } from 'neverthrow'
import { Readable } from 'stream'
import { v4 as uuidv4 } from 'uuid'
import { getDatabase } from '../../../src/infrastructure/drivers/pg.js'
import {
  createMockUser,
  mockRabbitPublish,
  unmockMethods,
} from '../../utils/mocks.js'
import { dbMigration } from '../../utils/dbMigrate.js'
import { AccountsUseCases } from '../../../src/core/users/accounts.js'
import { OrganizationsUseCases } from '../../../src/core/users/organizations.js'
import { UploadsUseCases } from '../../../src/core/uploads/uploads.js'
import { DownloadUseCase } from '../../../src/core/downloads/index.js'
import { AuthManager } from '../../../src/infrastructure/services/auth/index.js'
import { downloadService } from '../../../src/infrastructure/services/download/index.js'
import { accountsRepository } from '../../../src/infrastructure/repositories/users/accounts.js'
import { OwnershipUseCases } from '../../../src/core/objects/ownership.js'
import { ObjectUseCases } from '../../../src/core/objects/object.js'
import { registerEndUserDownload } from '../../../src/core/users/endUserQuota.js'
import {
  ObjectNotFoundError,
  PaymentRequiredError,
  TooManyRequestsError,
} from '../../../src/errors/index.js'

const admin = { role: UserRole.Admin, publicId: 'admin-pub' } as User

describe('Partner end user downloads', () => {
  beforeEach(async () => {
    mockRabbitPublish()
    await getDatabase()
    await dbMigration.up()
  })

  afterEach(async () => {
    unmockMethods()
    jest.restoreAllMocks()
    await dbMigration.down()
  })

  // A partner organization whose end users can upload, with a download
  // allowance of 100 bytes, and a member.
  const createPartner = async () => {
    const organizationId = uuidv4()
    jest
      .spyOn(AuthManager, 'createOrganization')
      .mockResolvedValue(ok({ id: organizationId, name: 'Partner' }))
    await OrganizationsUseCases.createPartnerOrganization(admin, 'Partner')
    const member = { ...createMockUser(), organizationId }
    const account = await AccountsUseCases.getOrCreateAccount(member)
    expect(
      (
        await AccountsUseCases.grantFreeCredits(admin, account.id, {
          uploadBytes: 1_000_000,
          reason: 'Pilot',
        })
      ).isOk(),
    ).toBe(true)
    await accountsRepository.setMaxEndUserQuota(
      account.id,
      1_000_000,
      'org-admin',
    )
    await accountsRepository.setDailyUploadLimit(
      account.id,
      1_000_000,
      'org-admin',
    )
    await setTerms(account.id, {})
    return { member, account }
  }

  // Sets the download allowance to 100 bytes, and the terms given.
  const setTerms = async (
    accountId: string,
    terms: { endUserDownloadMultiple?: number },
  ) => {
    const account = await accountsRepository.getById(accountId)
    expect(
      (
        await AccountsUseCases.updateAccount(
          admin,
          accountId,
          account!.model,
          0,
          100,
          terms,
        )
      ).isOk(),
    ).toBe(true)
  }

  const endUserOf = (
    member: UserWithOrganization,
    customerReference: string,
    endUserRemovedAt: string | null = null,
  ): UserWithOrganization => ({
    ...createMockUser(),
    oauthProvider: 'web3-wallet',
    organizationId: member.organizationId,
    organizationRole: OrganizationRole.PartnerEndUser,
    customerReference,
    uploadQuotaBytes: null,
    endUserRemovedAt,
  })

  const upload = (user: UserWithOrganization, bytes: number) =>
    AccountsUseCases.registerInteraction(
      user,
      InteractionType.Upload,
      BigInt(bytes),
    )

  // A download of a file the end user uploaded.
  const download = async (user: UserWithOrganization, bytes: number) =>
    registerEndUserDownload(
      user,
      await AccountsUseCases.getOrCreateAccount(user),
      BigInt(bytes),
      'cid-1',
    )

  const charge = (user: UserWithOrganization, bytes: number) =>
    AccountsUseCases.registerInteraction(
      user,
      InteractionType.Download,
      BigInt(bytes),
      'cid-1',
    )

  const uploadFile = async (user: UserWithOrganization, bytes: number) => {
    const created = await UploadsUseCases.createFileUpload(
      user,
      'a.bin',
      'application/octet-stream',
      null,
    )
    await UploadsUseCases.uploadChunk(user, created.id, 0, randomBytes(bytes))
    return UploadsUseCases.completeUpload(user, created.id)
  }

  // Download bytes recorded per customer reference and source.
  const downloaded = async (accountId: string) => {
    const db = await getDatabase()
    const { rows } = await db.query<{ key: string; bytes: string }>(
      `SELECT COALESCE(customer_reference, '-') || '/' || source AS key,
              SUM(size)::text AS bytes
       FROM interactions WHERE account_id = $1 AND type = 'download'
       GROUP BY 1 ORDER BY 1`,
      [accountId],
    )
    return Object.fromEntries(rows.map((r) => [r.key, Number(r.bytes)]))
  }

  it('records end users\' downloads under their reference without charging the allowance', async () => {
    const { member, account } = await createPartner()
    const endUser = endUserOf(member, 'person-1')
    const removed = endUserOf(member, 'person-2', new Date().toISOString())
    await upload(endUser, 1000)
    await upload(removed, 1000)

    // Well past the 100-byte allowance, removed end users included.
    await download(endUser, 500)
    await download(endUser, 500)
    await download(removed, 700)

    expect(await downloaded(account.id)).toEqual({
      'person-1/end_user_free': 1000,
      'person-2/end_user_free': 700,
    })
    expect(
      await AccountsUseCases.getPendingCreditsByUserAndType(
        member,
        InteractionType.Download,
      ),
    ).toBe(100)

    // Members are charged as before.
    await expect(charge(member, 101)).rejects.toThrow(PaymentRequiredError)
    await charge(member, 100)
    expect(await downloaded(account.id)).toEqual({
      '-/free_tier': 100,
      'person-1/end_user_free': 1000,
      'person-2/end_user_free': 700,
    })
  })

  it('refuses with a 429 a download past 3 times their uploads in 24 hours', async () => {
    const { member, account } = await createPartner()
    const endUser = endUserOf(member, 'person-1')
    await upload(endUser, 100)

    await download(endUser, 200)
    await download(endUser, 100)
    const refused = download(endUser, 1)
    await expect(refused).rejects.toThrow(TooManyRequestsError)
    await expect(refused).rejects.toThrow(
      'download ceiling of 300 bytes in 24 hours, 3 times what they have ' +
        'uploaded (300 bytes downloaded)',
    )
    expect(await downloaded(account.id)).toEqual({
      'person-1/end_user_free': 300,
    })

    // The ceiling is each person's own.
    const other = endUserOf(member, 'person-2')
    await upload(other, 100)
    await download(other, 300)

    // Downloads older than 24 hours no longer count.
    const db = await getDatabase()
    await db.query(
      `UPDATE interactions SET created_at = created_at - interval '25 hours'
       WHERE account_id = $1 AND customer_reference = 'person-1'`,
      [account.id],
    )
    await download(endUser, 300)
    await expect(download(endUser, 1)).rejects.toThrow(TooManyRequestsError)
  })

  it('says in Retry-After when a refused download would fit', async () => {
    const { member, account } = await createPartner()
    const endUser = endUserOf(member, 'person-1')
    await upload(endUser, 100)
    await download(endUser, 200)
    await download(endUser, 100)
    const db = await getDatabase()
    await db.query(
      `UPDATE interactions SET created_at = created_at - interval '23 hours'
       WHERE account_id = $1 AND type = 'download' AND size = 200`,
      [account.id],
    )
    const refusal = (bytes: number) =>
      download(endUser, bytes).then(
        () => {
          throw new Error('expected a 429')
        },
        (error: TooManyRequestsError) => error,
      )

    // 200 bytes leave the 24 hours in an hour, which makes room for 1 byte.
    const soon = await refusal(1)
    expect(soon.retryAfterSeconds).toBeGreaterThan(3500)
    expect(soon.retryAfterSeconds).toBeLessThanOrEqual(3600)

    // 250 bytes need the later 100 bytes gone too, in 24 hours.
    const later = await refusal(250)
    expect(later.retryAfterSeconds).toBeGreaterThan(86300)
    expect(later.retryAfterSeconds).toBeLessThanOrEqual(86400)

    // No wait makes room for more than the ceiling.
    expect((await refusal(301)).retryAfterSeconds).toBeUndefined()

    // In the body too, for a browser, which can't read Retry-After.
    const respond = (error: TooManyRequestsError) => {
      const headers: Record<string, string> = {}
      let body: unknown
      const res = {
        setHeader: (name: string, value: string) => (headers[name] = value),
        status: () => res,
        json: (json: unknown) => ((body = json), res),
      }
      error.handleResponse(res as unknown as Response)
      return { headers, body }
    }
    expect(respond(soon)).toEqual({
      headers: { 'Retry-After': String(soon.retryAfterSeconds) },
      body: { error: soon.message, retryAfterSeconds: soon.retryAfterSeconds },
    })
    const never = await refusal(301)
    expect(respond(never)).toEqual({
      headers: {},
      body: { error: never.message },
    })
  })

  it('checks the multiple as it is when the download is recorded', async () => {
    const { member, account } = await createPartner()
    const endUser = endUserOf(member, 'person-1')
    await upload(endUser, 100)
    // Read before the stream is prepared, as downloadObjectByUser does, and
    // changed by an admin meanwhile.
    const before = await AccountsUseCases.getOrCreateAccount(endUser)
    await setTerms(account.id, { endUserDownloadMultiple: 0 })

    await expect(
      registerEndUserDownload(endUser, before, BigInt(1), 'cid-1'),
    ).rejects.toThrow('download ceiling of 0 bytes')
    expect(await downloaded(account.id)).toEqual({})
  })

  it('follows the account\'s multiple, recording each change', async () => {
    const { member, account } = await createPartner()
    const endUser = endUserOf(member, 'person-1')
    await upload(endUser, 100)
    await download(endUser, 300)
    await expect(download(endUser, 1)).rejects.toThrow(TooManyRequestsError)

    await setTerms(account.id, { endUserDownloadMultiple: 5 })
    await download(endUser, 200)
    await expect(download(endUser, 1)).rejects.toThrow(
      'download ceiling of 500 bytes',
    )

    // 0 stops their downloads. An empty file records nothing, as for anyone.
    await setTerms(account.id, { endUserDownloadMultiple: 0 })
    await expect(download(endUser, 1)).rejects.toThrow(
      'download ceiling of 0 bytes',
    )
    await download(endUser, 0)
    expect(await downloaded(account.id)).toEqual({
      'person-1/end_user_free': 500,
    })

    // Terms left out keep the multiple.
    await setTerms(account.id, {})
    expect(
      (await accountsRepository.getById(account.id))!.endUserDownloadMultiple,
    ).toBe(0)
    const changes = await accountsRepository.getTermsChanges(account.id)
    expect(
      changes
        .filter((c) => c.field === 'end_user_download_multiple')
        .map((c) => [c.oldValue, c.newValue]),
    ).toEqual([
      ['5', '0'],
      ['3', '5'],
    ])
  })

  it('lets concurrent downloads through only up to the ceiling', async () => {
    const { member, account } = await createPartner()
    const endUser = endUserOf(member, 'person-1')
    await upload(endUser, 100)

    const results = await Promise.allSettled(
      Array.from({ length: 5 }, () => download(endUser, 100)),
    )

    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(3)
    expect(
      results.every(
        (r) =>
          r.status === 'fulfilled' || r.reason instanceof TooManyRequestsError,
      ),
    ).toBe(true)
    expect(await downloaded(account.id)).toEqual({
      'person-1/end_user_free': 300,
    })
  })

  it('checks the ceiling before building a stream', async () => {
    const { member, account } = await createPartner()
    const endUser = endUserOf(member, 'person-1')
    const cid = await uploadFile(endUser, 64)

    const credits = jest.spyOn(
      AccountsUseCases,
      'getPendingCreditsByUserAndType',
    )
    const stream = Readable.from([])
    const build = jest
      .spyOn(downloadService, 'download')
      .mockResolvedValue(stream)

    const result = await DownloadUseCase.downloadObjectByUser(endUser, cid, {})
    if (result.isErr()) throw new Error('expected metadata to resolve')
    await expect(result.value.startDownload()).resolves.toBe(stream)
    expect(credits).not.toHaveBeenCalled()
    expect(await downloaded(account.id)).toEqual({
      'person-1/end_user_free': 64,
    })

    await setTerms(account.id, { endUserDownloadMultiple: 1 })
    const refused = await DownloadUseCase.downloadObjectByUser(endUser, cid, {})
    if (refused.isErr()) throw new Error('expected metadata to resolve')
    await expect(refused.value.startDownload()).rejects.toThrow(
      TooManyRequestsError,
    )
    expect(build).toHaveBeenCalledTimes(1)
  })

  it('charges files shared with them to the allowance, outside the ceiling', async () => {
    const { member, account } = await createPartner()
    const endUser = endUserOf(member, 'person-1')
    const cid = await uploadFile(member, 64)
    await OwnershipUseCases.setUserAsOwner(endUser, cid)
    jest
      .spyOn(downloadService, 'download')
      .mockImplementation(async () => Readable.from([]))

    // They have uploaded nothing, so their ceiling is 0.
    const result = await DownloadUseCase.downloadObjectByUser(endUser, cid, {})
    if (result.isErr()) throw new Error('expected metadata to resolve')
    await result.value.startDownload()
    expect(await downloaded(account.id)).toEqual({
      'person-1/free_tier': 64,
    })

    // Charged downloads don't use up the ceiling.
    await upload(endUser, 100)
    await download(endUser, 300)

    // Past the allowance, a shared file is refused as for anyone.
    const again = await DownloadUseCase.downloadObjectByUser(endUser, cid, {})
    if (again.isErr()) throw new Error('expected metadata to resolve')
    await expect(again.value.startDownload()).rejects.toThrow(
      PaymentRequiredError,
    )
  })

  const shareWith = (
    sharer: UserWithOrganization,
    cid: string,
    target: UserWithOrganization,
  ) => {
    jest.spyOn(AuthManager, 'getUserFromPublicId').mockResolvedValue(target)
    return ObjectUseCases.shareObject(sharer, cid, target.publicId)
  }

  const isOwnedBy = async (cid: string, user: UserWithOrganization) =>
    (await OwnershipUseCases.getOwners(cid)).some(
      (owner) =>
        owner.oauthProvider === user.oauthProvider &&
        owner.oauthUserId === user.oauthUserId,
    )

  it('lets the partner\'s members and keys share with its end users', async () => {
    const { member, account } = await createPartner()
    const key: UserWithOrganization = {
      ...createMockUser(),
      oauthProvider: SERVICE_USER_PROVIDER,
      oauthUserId: member.organizationId!,
      organizationId: member.organizationId,
      organizationRole: OrganizationRole.Member,
      apiKeyId: uuidv4(),
    }
    const endUser = endUserOf(member, 'person-1')
    const fromMember = await uploadFile(member, 64)
    const fromKey = await uploadFile(key, 32)
    jest
      .spyOn(downloadService, 'download')
      .mockImplementation(async () => Readable.from([]))

    expect((await shareWith(member, fromMember, endUser)).isOk()).toBe(true)
    expect((await shareWith(key, fromKey, endUser)).isOk()).toBe(true)

    // Charged to the allowance, as before.
    for (const cid of [fromMember, fromKey]) {
      const result = await DownloadUseCase.downloadObjectByUser(endUser, cid)
      if (result.isErr()) throw new Error('expected metadata to resolve')
      await result.value.startDownload()
    }
    expect(await downloaded(account.id)).toEqual({
      'person-1/free_tier': 96,
    })
  })

  it('refuses shares with an end user from anyone outside the partner', async () => {
    const { member } = await createPartner()
    const { member: otherPartner } = await createPartner()
    const endUser = endUserOf(member, 'person-1')
    const outsider = createMockUser()
    // End users can't reach the share route, and are refused here too.
    const otherEndUser = endUserOf(member, 'person-2')

    for (const sharer of [outsider, otherPartner, otherEndUser]) {
      const cid = await uploadFile(sharer, 64)
      const result = await shareWith(sharer, cid, endUser)
      expect(result._unsafeUnwrapErr()).toEqual(
        new ObjectNotFoundError('User not found'),
      )
      expect(await isOwnedBy(cid, endUser)).toBe(false)
    }

    // Shares with anyone else work as before.
    for (const sharer of [outsider, otherPartner]) {
      const cid = await uploadFile(sharer, 64)
      const someone = createMockUser()
      expect((await shareWith(sharer, cid, someone)).isOk()).toBe(true)
      expect(await isOwnedBy(cid, someone)).toBe(true)
    }
  })
})
