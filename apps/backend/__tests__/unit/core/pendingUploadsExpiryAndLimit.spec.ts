import {
  jest,
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
} from '@jest/globals'
import {
  OrganizationRole,
  UploadStatus,
  UploadType,
  type UserWithOrganization,
} from '@auto-drive/models'
import { ok, err } from 'neverthrow'
import { UploadsUseCases } from '../../../src/core/uploads/uploads.js'
import { AccountsUseCases } from '../../../src/core/users/accounts.js'
import { uploadsRepository } from '../../../src/infrastructure/repositories/uploads/uploads.js'
import { completedUploadsRepository } from '../../../src/infrastructure/repositories/uploads/completedUploads.js'
import { fileProcessingInfoRepository } from '../../../src/infrastructure/repositories/uploads/fileProcessingInfo.js'
import * as pg from '../../../src/infrastructure/drivers/pg.js'
import { pendingUploadsExpiryJob } from '../../../src/infrastructure/services/pendingUploadsExpiryJob.js'
import { config } from '../../../src/config.js'
import {
  BadRequestError,
  ForbiddenError,
  ObjectNotFoundError,
  TooManyRequestsError,
} from '../../../src/errors/index.js'

const regularUser = {
  oauthProvider: 'google',
  oauthUserId: 'user-1',
  oauthUsername: 'user1',
  oauthAvatarUrl: '',
  role: 'User',
  onboarded: true,
  organizationId: 'org-1',
  organizationRole: OrganizationRole.Admin,
  partnerUserId: null,
  uploadQuotaBytes: null,
  removedAt: null,
} as unknown as UserWithOrganization

const endUser = {
  ...regularUser,
  oauthUserId: 'end-user-1',
  organizationRole: OrganizationRole.PartnerEndUser,
  partnerUserId: 'partner-end-1',
} as unknown as UserWithOrganization

describe('pending upload limits', () => {
  const fakeClient = {} as never

  beforeEach(() => {
    jest.clearAllMocks()
    jest
      .spyOn(pg, 'withTransaction')
      .mockImplementation(async (fn) => fn(fakeClient))
    jest
      .spyOn(uploadsRepository, 'lockUserPendingUploads')
      .mockResolvedValue(undefined)
    jest.spyOn(AccountsUseCases, 'getOrCreateAccount').mockResolvedValue({
      id: 'acc-1',
      organizationId: 'org-1',
      dailyUploadLimit: null,
      maxEndUserQuotaBytes: BigInt(10_000),
      defaultEndUserQuotaBytes: BigInt(10_000),
    } as never)
    jest
      .spyOn(AccountsUseCases, 'getPendingCreditsByUserAndType')
      .mockResolvedValue(1000)
    jest
      .spyOn(fileProcessingInfoRepository, 'addFileProcessingInfo')
      .mockResolvedValue({} as never)
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  it('refuses creating a standalone file upload past the per-user limit with 429', async () => {
    const lockSpy = jest
      .spyOn(uploadsRepository, 'lockUserPendingUploads')
      .mockResolvedValue(undefined)
    jest
      .spyOn(uploadsRepository, 'countPendingRootUploadsByUser')
      .mockResolvedValue(config.uploads.maxPendingPerUser)
    const createSpy = jest.spyOn(uploadsRepository, 'createUploadEntry')

    await expect(
      UploadsUseCases.createFileUpload(regularUser, 'a.txt', 'text/plain', null),
    ).rejects.toThrow(TooManyRequestsError)
    await expect(
      UploadsUseCases.createFileUpload(regularUser, 'a.txt', 'text/plain', null),
    ).rejects.toThrow('DELETE /uploads/:uploadId')
    expect(lockSpy).toHaveBeenCalledWith(
      regularUser.oauthProvider,
      regularUser.oauthUserId,
      fakeClient,
    )
    expect(createSpy).not.toHaveBeenCalled()
  })

  it('refuses creating a folder upload past the lower partner end-user limit', async () => {
    jest
      .spyOn(uploadsRepository, 'countPendingRootUploadsByUser')
      .mockResolvedValue(config.uploads.maxPendingPerEndUser)
    const createSpy = jest.spyOn(uploadsRepository, 'createUploadEntry')

    await expect(
      UploadsUseCases.createFolderUpload(
        endUser,
        'folder',
        { type: 'folder', name: 'folder', id: 'root', children: [] },
        null,
      ),
    ).rejects.toThrow(TooManyRequestsError)
    expect(createSpy).not.toHaveBeenCalled()
  })

  it('does not count a file inside a folder upload against the per-user root limit', async () => {
    const countSpy = jest.spyOn(
      uploadsRepository,
      'countPendingRootUploadsByUser',
    )
    jest.spyOn(uploadsRepository, 'createUploadEntry').mockResolvedValue({
      id: 'child-1',
      root_upload_id: 'folder-1',
      relative_id: 'rel-1',
      type: UploadType.FILE,
      status: UploadStatus.PENDING,
      name: 'a.txt',
      file_tree: null,
      mime_type: 'text/plain',
      oauth_provider: regularUser.oauthProvider,
      oauth_user_id: regularUser.oauthUserId,
      upload_options: null,
      customer_reference: null,
      charged_at: null,
      updated_at: new Date(),
    })

    const result = await UploadsUseCases.createFileUpload(
      regularUser,
      'a.txt',
      'text/plain',
      null,
      'folder-1',
      'rel-1',
    )

    expect(countSpy).not.toHaveBeenCalled()
    expect(result.rootId).toBe('folder-1')
  })

  it('allows creating a new upload once pending count drops below the limit', async () => {
    jest
      .spyOn(uploadsRepository, 'countPendingRootUploadsByUser')
      .mockResolvedValue(config.uploads.maxPendingPerEndUser - 1)
    jest.spyOn(uploadsRepository, 'createUploadEntry').mockResolvedValue({
      id: 'new-1',
      root_upload_id: 'new-1',
      relative_id: null,
      type: UploadType.FILE,
      status: UploadStatus.PENDING,
      name: 'b.txt',
      file_tree: null,
      mime_type: 'text/plain',
      oauth_provider: endUser.oauthProvider,
      oauth_user_id: endUser.oauthUserId,
      upload_options: null,
      customer_reference: null,
      charged_at: null,
      updated_at: new Date(),
    })

    const created = await UploadsUseCases.createFileUpload(
      endUser,
      'b.txt',
      'text/plain',
      null,
    )
    expect(created.id).toBe('new-1')
  })
})

describe('UploadsUseCases.expirePendingUploads', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  it('deletes expired pending uploads and their completed child records, skipping raced ones', async () => {
    const fakeClient = {} as never
    jest
      .spyOn(uploadsRepository, 'getExpiredPendingRootUploadIds')
      .mockResolvedValue(['root-stale', 'root-raced'])
    jest
      .spyOn(pg, 'withTransaction')
      .mockImplementation(async (fn) => fn(fakeClient))
    const deleteExpiredSpy = jest
      .spyOn(uploadsRepository, 'deleteExpiredPendingRootUpload')
      .mockImplementation(async (id) =>
        id === 'root-stale' ? ['root-stale', 'child-1'] : [],
      )
    const deleteCompletedSpy = jest
      .spyOn(completedUploadsRepository, 'deleteCompletedUploads')
      .mockResolvedValue(undefined)

    const expired = await UploadsUseCases.expirePendingUploads(100)

    expect(expired).toBe(1)
    expect(deleteExpiredSpy).toHaveBeenCalledWith(
      'root-stale',
      config.uploads.pendingExpiryMs,
      fakeClient,
    )
    expect(deleteCompletedSpy).toHaveBeenCalledTimes(1)
    expect(deleteCompletedSpy).toHaveBeenCalledWith(
      ['root-stale', 'child-1'],
      fakeClient,
    )
  })
})

describe('pendingUploadsExpiryJob._runExpiry', () => {
  afterEach(() => {
    jest.restoreAllMocks()
  })

  it('loops across batches until fewer than BATCH_SIZE uploads are expired', async () => {
    const spy = jest
      .spyOn(UploadsUseCases, 'expirePendingUploads')
      .mockResolvedValueOnce(100)
      .mockResolvedValueOnce(12)

    const total = await pendingUploadsExpiryJob._runExpiry()

    expect(total).toBe(112)
    expect(spy).toHaveBeenCalledTimes(2)
  })

  it('swallows and logs errors without throwing', async () => {
    jest
      .spyOn(UploadsUseCases, 'expirePendingUploads')
      .mockRejectedValue(new Error('db unavailable'))

    await expect(pendingUploadsExpiryJob._runExpiry()).resolves.toBe(0)
  })
})

describe('UploadsUseCases.abortUpload error paths', () => {
  afterEach(() => {
    jest.restoreAllMocks()
  })

  it('returns 404 for unknown uploads and 403 for non-owners', async () => {
    jest
      .spyOn(uploadsRepository, 'getUploadEntryById')
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        id: 'u-1',
        root_upload_id: 'u-1',
        relative_id: null,
        type: UploadType.FILE,
        status: UploadStatus.PENDING,
        name: 'a.txt',
        file_tree: null,
        mime_type: null,
        oauth_provider: 'google',
        oauth_user_id: 'someone-else',
        upload_options: null,
        customer_reference: null,
        charged_at: null,
        updated_at: new Date(),
      })

    const missing = await UploadsUseCases.abortUpload(regularUser, 'missing')
    expect(missing).toEqual(err(expect.any(ObjectNotFoundError)))

    const forbidden = await UploadsUseCases.abortUpload(regularUser, 'u-1')
    expect(forbidden).toEqual(err(expect.any(ForbiddenError)))
  })

  it('rejects aborting a child file inside a folder upload with 400', async () => {
    jest.spyOn(uploadsRepository, 'getUploadEntryById').mockResolvedValue({
      id: 'child-1',
      root_upload_id: 'folder-1',
      relative_id: 'rel-1',
      type: UploadType.FILE,
      status: UploadStatus.PENDING,
      name: 'a.txt',
      file_tree: null,
      mime_type: null,
      oauth_provider: regularUser.oauthProvider,
      oauth_user_id: regularUser.oauthUserId,
      upload_options: null,
      customer_reference: null,
      charged_at: null,
      updated_at: new Date(),
    })
    const deleteSpy = jest.spyOn(
      uploadsRepository,
      'deleteEntriesByRootUploadId',
    )

    const result = await UploadsUseCases.abortUpload(regularUser, 'child-1')
    expect(result).toEqual(err(expect.any(BadRequestError)))
    expect(deleteSpy).not.toHaveBeenCalled()
  })

  it('returns 204-ready ok() after removing a pending upload', async () => {
    const fakeClient = {} as never
    jest.spyOn(uploadsRepository, 'getUploadEntryById').mockResolvedValue({
      id: 'u-1',
      root_upload_id: 'u-1',
      relative_id: null,
      type: UploadType.FILE,
      status: UploadStatus.PENDING,
      name: 'a.txt',
      file_tree: null,
      mime_type: null,
      oauth_provider: regularUser.oauthProvider,
      oauth_user_id: regularUser.oauthUserId,
      upload_options: null,
      customer_reference: null,
      charged_at: null,
      updated_at: new Date(),
    })
    jest
      .spyOn(pg, 'withTransaction')
      .mockImplementation(async (fn) => fn(fakeClient))
    jest
      .spyOn(uploadsRepository, 'deleteEntriesByRootUploadId')
      .mockResolvedValue(['u-1'])
    jest
      .spyOn(completedUploadsRepository, 'deleteCompletedUploads')
      .mockResolvedValue(undefined)

    const result = await UploadsUseCases.abortUpload(regularUser, 'u-1')
    expect(result).toEqual(ok(undefined))
  })
})
