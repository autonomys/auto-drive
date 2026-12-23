import { jest, describe, it, expect, afterEach } from '@jest/globals'
import {
  UploadStatus,
  UploadType,
  UserWithOrganization,
} from '@auto-drive/models'
import { UploadsUseCases } from '../../../src/core/uploads/uploads.js'
import { S3UseCases } from '../../../src/core/s3/index.js'
import {
  UploadEntryWithoutTree,
  uploadsRepository,
} from '../../../src/infrastructure/repositories/uploads/uploads.js'
import { completedUploadsRepository } from '../../../src/infrastructure/repositories/uploads/completedUploads.js'
import {
  BadRequestError,
  ObjectNotFoundError,
} from '../../../src/errors/index.js'

const user = {
  oauthProvider: 'google',
  oauthUserId: 'user-1',
  oauthUsername: 'user-1',
  organizationId: 'org-1',
  publicId: 'pub-1',
} as unknown as UserWithOrganization

describe('missing or invalid uploadId error handling (#1014)', () => {
  afterEach(() => {
    jest.restoreAllMocks()
  })

  it('UploadsUseCases throws ObjectNotFoundError when uploadId is missing', async () => {
    jest.spyOn(uploadsRepository, 'getUploadEntryById').mockResolvedValue(null)
    jest
      .spyOn(uploadsRepository, 'getUploadEntryWithoutTree')
      .mockResolvedValue(null)
    // A missing row is also checked against the completed uploads, by
    // createFileInFolder.
    jest
      .spyOn(completedUploadsRepository, 'getCompletedUpload')
      .mockResolvedValue(null)

    await expect(
      UploadsUseCases.uploadChunk(user, 'missing-id', 0, Buffer.from('a')),
    ).rejects.toThrow(ObjectNotFoundError)

    await expect(
      UploadsUseCases.completeUpload(user, 'missing-id'),
    ).rejects.toThrow(ObjectNotFoundError)

    await expect(
      UploadsUseCases.createFileInFolder(
        user,
        'missing-id',
        'rel',
        'file.txt',
        'text/plain',
      ),
    ).rejects.toThrow(ObjectNotFoundError)
  })

  it('UploadsUseCases.createFileInFolder throws BadRequestError for a non-folder upload', async () => {
    jest
      .spyOn(uploadsRepository, 'getUploadEntryWithoutTree')
      .mockResolvedValue({
        id: 'file-upload-1',
        root_upload_id: 'file-upload-1',
        relative_id: null,
        type: UploadType.FILE,
        status: UploadStatus.PENDING,
        name: 'not-a-folder.txt',
        mime_type: 'text/plain',
        oauth_provider: user.oauthProvider,
        oauth_user_id: user.oauthUserId,
        upload_options: null,
        customer_reference: null,
      } as unknown as UploadEntryWithoutTree)

    await expect(
      UploadsUseCases.createFileInFolder(
        user,
        'file-upload-1',
        'rel',
        'child.txt',
        'text/plain',
      ),
    ).rejects.toThrow(BadRequestError)
  })

  it('S3UseCases.uploadPart and completeMultipartUpload return err(ObjectNotFoundError) when uploadId is missing', async () => {
    jest.spyOn(uploadsRepository, 'getUploadEntryById').mockResolvedValue(null)
    // S3 answers a completed upload as not found too, so the completed
    // uploads aren't read.
    const completed = jest.spyOn(
      completedUploadsRepository,
      'getCompletedUpload',
    )

    const partRes = await S3UseCases.uploadPart(user, {
      Bucket: 'bucket',
      Key: 'file.bin',
      UploadId: 'missing-id',
      PartNumber: 1,
      Body: Buffer.from('chunk'),
    })
    expect(partRes.isErr()).toBe(true)
    if (partRes.isErr()) {
      expect(partRes.error).toBeInstanceOf(ObjectNotFoundError)
      expect(partRes.error.message).toBe('Upload missing-id not found')
    }

    const completeRes = await S3UseCases.completeMultipartUpload(user, {
      Bucket: 'bucket',
      Key: 'file.bin',
      UploadId: 'missing-id',
      Parts: [{ ETag: '"d41d8cd98f00b204e9800998ecf8427e"', PartNumber: 1 }],
    })
    expect(completeRes.isErr()).toBe(true)
    if (completeRes.isErr()) {
      expect(completeRes.error).toBeInstanceOf(ObjectNotFoundError)
      expect(completeRes.error.message).toBe('Upload missing-id not found')
    }
    expect(completed).not.toHaveBeenCalled()
  })
})
