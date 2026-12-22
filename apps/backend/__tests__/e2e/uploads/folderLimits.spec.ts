import { createRequire } from 'module'
import path from 'path'
import { randomBytes } from 'crypto'
import { jest } from '@jest/globals'
import { ok } from 'neverthrow'
import PizZip from 'pizzip'
import { v4 } from 'uuid'
import { asyncIterableToPromiseOfArray } from '@autonomys/asynchronous'
import {
  FolderTree,
  FolderTreeFolder,
  InteractionType,
  OrganizationRole,
  User,
  UserRole,
  UserWithOrganization,
} from '@auto-drive/models'
import { AccountsUseCases } from '../../../src/core/users/accounts.js'
import { OrganizationsUseCases } from '../../../src/core/users/organizations.js'
import { UploadsUseCases } from '../../../src/core/uploads/uploads.js'
import { ObjectUseCases } from '../../../src/core/objects/object.js'
import { DownloadUseCase } from '../../../src/core/downloads/index.js'
import { AuthManager } from '../../../src/infrastructure/services/auth/index.js'
import { getDatabase } from '../../../src/infrastructure/drivers/pg.js'
import { accountsRepository } from '../../../src/infrastructure/repositories/users/accounts.js'
import { purchasedCreditsRepository } from '../../../src/infrastructure/repositories/users/purchasedCredits.js'
import { PaymentRequiredError } from '../../../src/errors/index.js'
import { dbMigration } from '../../utils/dbMigrate.js'
import { createMockUser, mockRabbitPublish } from '../../utils/mocks.js'

const admin = { role: UserRole.Admin, publicId: 'admin-pub' } as User

// How the SDK builds the tree of a folder; it doesn't export it.
const sdk = path.dirname(
  createRequire(import.meta.url).resolve('@autonomys/auto-drive'),
)
const { constructFromFileSystemEntries } = (await import(
  path.join(sdk, 'api/models/folderTree.js')
)) as { constructFromFileSystemEntries: (entries: string[]) => FolderTree }

const folderOf = (children: FolderTree[]): FolderTreeFolder => ({
  name: 'folder',
  type: 'folder',
  id: 'folder',
  children,
})

describe('Folder upload limits', () => {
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
    jest.restoreAllMocks()
  })

  const userWithLimit = async (uploadLimit: number) => {
    const user = createMockUser()
    const account = await AccountsUseCases.initAccount(
      user.organizationId!,
      uploadLimit,
      1_000_000,
    )
    return { user, account }
  }

  const createFolder = (user: UserWithOrganization, tree = folderOf([])) =>
    UploadsUseCases.createFolderUpload(user, tree.name, tree, null)

  const uploadFile = async (
    user: UserWithOrganization,
    folderId: string,
    relativeId: string,
    data: Buffer,
  ) => {
    const file = await UploadsUseCases.createFileInFolder(
      user,
      folderId,
      relativeId,
      path.basename(relativeId),
      null,
    )
    await UploadsUseCases.uploadChunk(user, file.id, 0, data)
    return UploadsUseCases.completeUpload(user, file.id)
  }

  describe('upload credits', () => {
    it('refuses a new folder with no credits left, storing nothing', async () => {
      const { user } = await userWithLimit(0)

      await expect(createFolder(user)).rejects.toThrow(
        new PaymentRequiredError('Not enough upload credits'),
      )
      const { rows } = await (
        await getDatabase()
      ).query('SELECT id FROM uploads.uploads WHERE oauth_user_id = $1', [
        user.oauthUserId,
      ])
      expect(rows).toEqual([])
    })

    it('completes a folder whose files used the last credits', async () => {
      const { user } = await userWithLimit(100)
      const folder = await createFolder(
        user,
        folderOf([
          { name: 'a', type: 'file', id: 'a' },
          { name: 'empty', type: 'folder', id: 'empty', children: [] },
        ]),
      )
      await uploadFile(user, folder.id, 'a', randomBytes(100))
      expect(
        await AccountsUseCases.getPendingCreditsByUserAndType(
          user,
          InteractionType.Upload,
        ),
      ).toBe(0)

      await expect(createFolder(user)).rejects.toThrow(PaymentRequiredError)
      expect(await UploadsUseCases.completeUpload(user, folder.id)).toEqual(
        expect.any(String),
      )
    })

    it('counts purchased credits', async () => {
      const { user, account } = await userWithLimit(0)
      const db = await getDatabase()
      const intentId = `intent-${v4()}`
      await db.query(
        `INSERT INTO intents (id, user_public_id, status, shannons_per_byte, expires_at)
         VALUES ($1, $2, 'confirmed', '1', NOW())`,
        [intentId, user.publicId],
      )
      await purchasedCreditsRepository.createPurchasedCredit({
        accountId: account.id,
        intentId,
        uploadBytesOriginal: 1n,
        downloadBytesOriginal: 0n,
        expiresAt: new Date(Date.now() + 60_000),
      })

      expect((await createFolder(user)).id).toEqual(expect.any(String))
    })

    it('takes a partner end user on the credits of the partner', async () => {
      const organizationId = v4()
      jest
        .spyOn(AuthManager, 'createOrganization')
        .mockResolvedValue(ok({ id: organizationId, name: 'Partner' }))
      await OrganizationsUseCases.createPartnerOrganization(admin, 'Partner')
      const endUser: UserWithOrganization = {
        ...createMockUser(),
        oauthProvider: 'web3-wallet',
        organizationId,
        organizationRole: OrganizationRole.PartnerEndUser,
        customerReference: 'person-1',
        uploadQuotaBytes: null,
        endUserRemovedAt: null,
      }
      const account = await AccountsUseCases.getOrCreateAccount(endUser)
      await accountsRepository.setMaxEndUserQuota(account.id, 100, 'admin')
      await accountsRepository.setDailyUploadLimit(account.id, 100, 'admin')

      await expect(createFolder(endUser)).rejects.toThrow(
        'Not enough upload credits',
      )
      await AccountsUseCases.grantFreeCredits(admin, account.id, {
        uploadBytes: 100,
        reason: 'Pilot',
      })
      expect((await createFolder(endUser)).id).toEqual(expect.any(String))
    })
  })

  it('uploads and downloads a nested folder as the SDK sends it', async () => {
    const { user } = await userWithLimit(1_000_000)
    const contents = Object.fromEntries(
      [
        'project/README.md',
        'project/src/index.ts',
        'project/src/lib/core/a.ts',
        'project/test/fixtures/b.ts',
      ].map((name) => [name, randomBytes(50)]),
    )
    const tree = constructFromFileSystemEntries(
      Object.keys(contents),
    ) as FolderTreeFolder
    const folder = await createFolder(user, tree)
    for (const [name, data] of Object.entries(contents)) {
      await uploadFile(user, folder.id, name, data)
    }
    const cid = await UploadsUseCases.completeUpload(user, folder.id)
    await UploadsUseCases.processMigration(folder.id)

    jest.spyOn(ObjectUseCases, 'authorizeDownload').mockResolvedValue(ok())
    const download = (
      await DownloadUseCase.downloadObjectByUser(user, cid)
    )._unsafeUnwrap()
    const zip = new PizZip(
      Buffer.concat(
        await asyncIterableToPromiseOfArray(await download.startDownload()),
      ),
    )
    expect(
      Object.fromEntries(
        Object.values(zip.files)
          .filter((file) => !file.dir)
          .map((file) => [file.name, Buffer.from(file.asUint8Array())]),
      ),
    ).toEqual(contents)
  })

  it('stores only its own children for each sub-folder', async () => {
    const { user } = await userWithLimit(1_000_000)
    const sub = (name: string, children: FolderTree[]): FolderTree => ({
      name,
      type: 'folder',
      id: name,
      children,
    })
    const folder = await createFolder(
      user,
      folderOf([sub('a', [sub('b', [sub('c', [])]), sub('d', [])])]),
    )
    await UploadsUseCases.completeUpload(user, folder.id)

    const db = await getDatabase()
    const { rows } = await db.query(
      `SELECT name, file_tree->'children' AS children FROM uploads.uploads
        WHERE root_upload_id = $1 AND id <> $1 ORDER BY name`,
      [folder.id],
    )
    const stored = (name: string) => ({
      ...sub(name, []),
      id: expect.any(String),
    })
    expect(rows).toEqual([
      { name: 'a', children: [stored('b'), stored('d')] },
      { name: 'b', children: [stored('c')] },
      { name: 'c', children: [] },
      { name: 'd', children: [] },
    ])
  })

  // The whole tree is in the root upload's row, so reading that once for each
  // sub-folder, or every sub-folder's row for each, grows with the square of
  // their number.
  it('reads no more rows per sub-folder for a larger folder', async () => {
    const { user } = await userWithLimit(1_000_000)
    const db = await getDatabase()
    const query = db.query.bind(db) as (
      ...args: unknown[]
    ) => Promise<{ rows: { id?: string }[] }>

    const complete = async (subFolders: number) => {
      const folder = await createFolder(
        user,
        folderOf(
          Array.from({ length: subFolders }, (_, i) => ({
            name: `sub-${i}`,
            type: 'folder',
            id: 'same-id',
            children: [],
          })),
        ),
      )
      let rows = 0
      let rootReads = 0
      const spy = jest.spyOn(db, 'query').mockImplementation((async (
        ...args: unknown[]
      ) => {
        const result = await query(...args)
        rows += result.rows.length
        rootReads += result.rows.filter((row) => row.id === folder.id).length
        return result
      }) as never)
      await UploadsUseCases.completeUpload(user, folder.id)
      spy.mockRestore()
      return { rowsPerSubFolder: rows / subFolders, rootReads }
    }

    const small = await complete(10)
    const large = await complete(100)
    expect(large.rootReads).toBe(small.rootReads)
    expect(large.rowsPerSubFolder).toBeLessThanOrEqual(small.rowsPerSubFolder)
  })
})
