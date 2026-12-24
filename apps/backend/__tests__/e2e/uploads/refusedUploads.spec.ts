import { jest } from '@jest/globals'
import {
  FolderTreeFolder,
  InteractionType,
  UserWithOrganization,
} from '@auto-drive/models'
import { S3UseCases } from '../../../src/core/s3/index.js'
import { UploadsUseCases } from '../../../src/core/uploads/uploads.js'
import { AccountsUseCases } from '../../../src/core/users/accounts.js'
import {
  ForbiddenError,
  PaymentRequiredError,
} from '../../../src/errors/index.js'
import { getDatabase } from '../../../src/infrastructure/drivers/pg.js'
import { completedUploadsRepository } from '../../../src/infrastructure/repositories/uploads/completedUploads.js'
import { dbMigration } from '../../utils/dbMigrate.js'
import {
  createMockUser,
  mockRabbitPublish,
  unmockMethods,
} from '../../utils/mocks.js'

describe('Uploads that are refused leave nothing behind', () => {
  beforeAll(async () => {
    await dbMigration.up()
  })

  afterAll(async () => {
    await dbMigration.down()
  })

  beforeEach(() => {
    mockRabbitPublish()
  })

  afterEach(() => {
    unmockMethods()
  })

  const count = async (query: string, values: unknown[]) => {
    const db = await getDatabase()
    const result = await db.query<{ count: string }>(query, values)
    return Number(result.rows[0].count)
  }

  const uploadsOf = (user: UserWithOrganization) =>
    count(
      'SELECT count(*) FROM uploads.uploads WHERE oauth_provider = $1 AND oauth_user_id = $2',
      [user.oauthProvider, user.oauthUserId],
    )

  const partsOf = (uploadId: string) =>
    count('SELECT count(*) FROM uploads.file_parts WHERE upload_id = $1', [
      uploadId,
    ])

  describe('a caller with no organisation', () => {
    // What auth answers for an account that has not onboarded. The backend
    // types that answer as UserWithOrganization.
    const notOnboarded = {
      ...createMockUser(),
      onboarded: false,
      organizationId: null,
    } as unknown as UserWithOrganization

    const folderTree: FolderTreeFolder = {
      name: 'folder',
      type: 'folder',
      id: 'folder',
      children: [{ name: 'file', type: 'file', id: 'folder/file' }],
    }

    it('cannot create a file upload', async () => {
      const attempt = UploadsUseCases.createFileUpload(
        notOnboarded,
        'file.bin',
        null,
        null,
      )

      await expect(attempt).rejects.toBeInstanceOf(ForbiddenError)
      await expect(attempt).rejects.toThrow('User not onboarded')
      expect(await uploadsOf(notOnboarded)).toBe(0)
    })

    it('cannot create a folder upload', async () => {
      await expect(
        UploadsUseCases.createFolderUpload(
          notOnboarded,
          'folder',
          folderTree,
          null,
        ),
      ).rejects.toBeInstanceOf(ForbiddenError)
      expect(await uploadsOf(notOnboarded)).toBe(0)
    })

    it('cannot add a file to a folder upload they created before', async () => {
      const onboarded = createMockUser()
      const folder = await UploadsUseCases.createFolderUpload(
        onboarded,
        'folder',
        folderTree,
        null,
      )
      const sameCaller = {
        ...onboarded,
        onboarded: false,
        organizationId: null,
      } as unknown as UserWithOrganization

      await expect(
        UploadsUseCases.createFileInFolder(
          sameCaller,
          folder.id,
          'folder/file',
          'file',
          null,
        ),
      ).rejects.toBeInstanceOf(ForbiddenError)
      expect(await uploadsOf(onboarded)).toBe(1)
    })

    it('cannot add a part to an upload they created before', async () => {
      const onboarded = createMockUser()
      const upload = await UploadsUseCases.createFileUpload(
        onboarded,
        'file.bin',
        null,
        null,
      )
      const sameCaller = {
        ...onboarded,
        onboarded: false,
        organizationId: null,
      } as unknown as UserWithOrganization

      await expect(
        UploadsUseCases.uploadChunk(
          sameCaller,
          upload.id,
          0,
          Buffer.from('part'),
        ),
      ).rejects.toBeInstanceOf(ForbiddenError)
      expect(await partsOf(upload.id)).toBe(0)
    })
  })

  // The client is never told the upload id behind a PutObject, so it could
  // neither retry nor abort an upload that a failed one left.
  describe('S3 PutObject', () => {
    const CREDITS = 100

    const callerWithCredits = async () => {
      const user = createMockUser()
      await AccountsUseCases.initAccount(user.organizationId!, CREDITS, 0)
      return user
    }

    const put = (user: UserWithOrganization, bytes: number) =>
      S3UseCases.putObject(user, {
        Bucket: 'bucket',
        Key: 'object.bin',
        Body: Buffer.alloc(bytes, 1),
      })

    it('leaves no upload when the account cannot pay for the object', async () => {
      const user = await callerWithCredits()

      await expect(put(user, CREDITS + 1)).rejects.toBeInstanceOf(
        PaymentRequiredError,
      )
      expect(await uploadsOf(user)).toBe(0)
    })

    it('keeps the upload of an object that is paid for until it is migrated', async () => {
      const user = await callerWithCredits()

      const result = await put(user, CREDITS)

      expect(result.isOk()).toBe(true)
      expect(await uploadsOf(user)).toBe(1)
    })

    it('keeps an upload that was charged before its completion failed', async () => {
      const user = await callerWithCredits()
      const failure = new Error('completion record write failed')
      const record = jest
        .spyOn(completedUploadsRepository, 'recordCompletion')
        .mockRejectedValueOnce(failure)

      await expect(put(user, CREDITS)).rejects.toBe(failure)

      const [uploadId, cid] = record.mock.calls[0]
      await expect(
        UploadsUseCases.completeUpload(user, uploadId),
      ).resolves.toBe(cid)
      expect(
        await AccountsUseCases.getPendingCreditsByUserAndType(
          user,
          InteractionType.Upload,
        ),
      ).toBe(0)
    })
  })
})
