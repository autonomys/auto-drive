import { UserWithOrganization } from '@auto-drive/models'
import { AuthManager } from '../../../src/infrastructure/services/auth/index.js'
import { ObjectUseCases } from '../../../src/core/index.js'
import { dbMigration } from '../../utils/dbMigrate.js'
import {
  createMockUser,
  mockRabbitPublish,
  unmockMethods,
} from '../../utils/mocks.js'
import { uploadFile, uploadFolder } from '../../utils/uploads.js'
import { jest } from '@jest/globals'
import { v4 } from 'uuid'
import { ForbiddenError } from '../../../src/errors/index.js'
import {
  metadataRepository,
  nodesRepository,
} from '../../../src/infrastructure/repositories/index.js'

describe('Object', () => {
  let user: UserWithOrganization
  let fileCid: string

  beforeAll(async () => {
    mockRabbitPublish()
    await dbMigration.up()
    user = createMockUser()
    fileCid = await uploadFile(user, 'test.txt', 'test', 'text/plain')
  })

  afterAll(async () => {
    unmockMethods()
    await dbMigration.down()
  })

  it('should get object summary by cid', async () => {
    const summary = await ObjectUseCases.getObjectSummaryByCID(fileCid)
    expect(summary).toBeDefined()
  })

  it('should not get listed in deleted objects', async () => {
    const summary = await ObjectUseCases.getMarkedAsDeletedRoots(user)
    expect(summary.rows.length).toBe(0)
  })

  it('for not admin user should not be able to share object', async () => {
    const mockUser = createMockUser()
    const result = await ObjectUseCases.shareObject(
      mockUser,
      fileCid,
      user.publicId!,
    )
    expect(result.isErr()).toBe(true)
    expect(result._unsafeUnwrapErr()).toBeInstanceOf(ForbiddenError)
  })

  it('User that is not owner should not be able to delete object', async () => {
    const mockUser = createMockUser()
    const result = await ObjectUseCases.markAsDeleted(mockUser, fileCid)
    expect(result.isErr()).toBe(true)
    expect(result._unsafeUnwrapErr()).toBeInstanceOf(ForbiddenError)
  })

  it('User that is not owner should not be able to restore object', async () => {
    const mockUser = createMockUser()
    const result = await ObjectUseCases.restoreObject(mockUser, fileCid)
    expect(result.isErr()).toBe(true)
    expect(result._unsafeUnwrapErr()).toBeInstanceOf(ForbiddenError)
  })

  it('isArchived should return false for not archived object', async () => {
    const isArchived = await ObjectUseCases.isArchived(v4())
    expect(isArchived).toBe(false)
  })

  it('isArchived should return true for archived object', async () => {
    await nodesRepository.saveNode({
      cid: fileCid,
      root_cid: fileCid,
      head_cid: fileCid,
      type: 'file',
      encoded_node: '',
      piece_index: null,
      piece_offset: null,
      block_published_on: null,
      tx_published_on: null,
    })
    await ObjectUseCases.onObjectArchived(fileCid)
    const isArchived = await ObjectUseCases.isArchived(fileCid)
    expect(isArchived).toBe(true)
  })

  it('should get listed in user objects', async () => {
    const summary = await ObjectUseCases.getRootObjects(
      {
        scope: 'user',
        user,
      },
      1,
      0,
    )
    expect(summary.rows).toMatchObject([
      {
        headCid: fileCid,
      },
    ])
  })

  it('should get listed in global objects', async () => {
    const summary = await ObjectUseCases.getRootObjects(
      {
        scope: 'global',
      },
      1,
      0,
    )
    expect(summary.rows).toMatchObject([
      {
        headCid: fileCid,
      },
    ])
  })

  it('should be able to mark as deleted and get listed in deleted objects', async () => {
    await expect(
      ObjectUseCases.markAsDeleted(user, fileCid),
    ).resolves.not.toThrow()

    const deletedSummary = await ObjectUseCases.getMarkedAsDeletedRoots(user)
    expect(deletedSummary.rows).toMatchObject([
      {
        headCid: fileCid,
      },
    ])
  })

  it('should be able to restore object', async () => {
    await expect(
      ObjectUseCases.restoreObject(user, fileCid),
    ).resolves.not.toThrow()

    const deletedSummary = await ObjectUseCases.getMarkedAsDeletedRoots(user)
    expect(deletedSummary.rows).toMatchObject([])

    const summary = await ObjectUseCases.getRootObjects(
      {
        scope: 'user',
        user,
      },
      1,
      0,
    )

    expect(summary.rows).toMatchObject([
      {
        headCid: fileCid,
      },
    ])

    const globalSummary = await ObjectUseCases.getRootObjects(
      {
        scope: 'global',
      },
      1,
      0,
    )

    expect(globalSummary.rows).toMatchObject([
      {
        headCid: fileCid,
      },
    ])
  })

  it('should be able to search object by name', async () => {
    const metadata = await ObjectUseCases.getMetadata(fileCid).then((e) =>
      e._unsafeUnwrap(),
    )

    const search = await ObjectUseCases.searchMetadataByName(
      metadata.name!,
      5,
      {
        scope: 'user',
        user,
      },
    )
    expect(search).toMatchObject([{ metadata }])
  })

  it('should be able to see another user with user scope', async () => {
    const metadata = await ObjectUseCases.getMetadata(fileCid).then((e) =>
      e._unsafeUnwrap(),
    )

    const mockUser = createMockUser()
    const search = await ObjectUseCases.searchMetadataByName(
      metadata.name!,
      5,
      {
        scope: 'user',
        user: mockUser,
      },
    )
    expect(search).toMatchObject([])
  })

  it('should be able to see another user with global scope', async () => {
    const metadata = await ObjectUseCases.getMetadata(fileCid).then((e) =>
      e._unsafeUnwrap(),
    )

    const search = await ObjectUseCases.searchMetadataByName(
      metadata.name!,
      5,
      {
        scope: 'global',
      },
    )
    expect(search).toMatchObject([{ metadata }])
  })

  it('should be able to search object by cid', async () => {
    const metadata = await ObjectUseCases.getMetadata(fileCid).then((e) =>
      e._unsafeUnwrap(),
    )

    const search = await ObjectUseCases.searchMetadataByCID(fileCid, 5, {
      scope: 'user',
      user,
    })
    expect(search).toMatchObject([{ metadata }])
  })

  it('should be able to search object by name (using common method)', async () => {
    const metadata = await ObjectUseCases.getMetadata(fileCid).then((e) =>
      e._unsafeUnwrap(),
    )

    const search = await ObjectUseCases.searchByCIDOrName(metadata.name!, 5, {
      scope: 'user',
      user,
    })
    expect(search).toMatchObject([
      {
        cid: fileCid,
        name: metadata.name,
      },
    ])
  })

  it('should be able to search object by cid (using common method)', async () => {
    const metadata = await ObjectUseCases.getMetadata(fileCid).then((e) =>
      e._unsafeUnwrap(),
    )

    const search = await ObjectUseCases.searchByCIDOrName(fileCid, 5, {
      scope: 'user',
      user,
    })
    expect(search).toMatchObject([
      {
        cid: fileCid,
        name: metadata.name,
      },
    ])
  })

  const sharedWithUser = createMockUser()
  describe('Share object', () => {
    let randomFile: string
    it('should be able to share object', async () => {
      const mockUser = createMockUser()
      randomFile = await uploadFile(
        mockUser,
        'test.txt',
        Buffer.from(Math.random().toString()),
        'text/plain',
      )

      jest
        .spyOn(AuthManager, 'getUserFromPublicId')
        .mockResolvedValueOnce(sharedWithUser)

      await expect(
        ObjectUseCases.shareObject(mockUser, randomFile, user.publicId!),
      ).resolves.not.toThrow()

      const sharedRoots = await ObjectUseCases.getSharedRoots(sharedWithUser)
      expect(sharedRoots.rows).toMatchObject([
        {
          headCid: randomFile,
        },
      ])
    })

    it('should be able to delete shared object', async () => {
      await expect(
        ObjectUseCases.markAsDeleted(sharedWithUser, randomFile),
      ).resolves.not.toThrow()
    })

    it('should not be listed in shared objects', async () => {
      const sharedRoots = await ObjectUseCases.getSharedRoots(sharedWithUser)
      expect(sharedRoots.rows).toMatchObject([])
    })

    it('should be able to restore shared object', async () => {
      await expect(
        ObjectUseCases.restoreObject(sharedWithUser, randomFile),
      ).resolves.not.toThrow()

      const sharedRoots = await ObjectUseCases.getSharedRoots(sharedWithUser)
      expect(sharedRoots.rows).toMatchObject([
        {
          headCid: randomFile,
        },
      ])
    })

    it('should be able to add tag to object', async () => {
      await expect(
        ObjectUseCases.addTag(fileCid, 'test'),
      ).resolves.not.toThrow()
    })

    it('should be able to search object by tag', async () => {
      const object = await ObjectUseCases.publishObject(user, fileCid)
      expect(object).toBeDefined()
    })

    it('should be able to unpublish object', async () => {
      await expect(
        ObjectUseCases.unpublishObject(user, fileCid),
      ).resolves.not.toThrow()

      await expect(
        ObjectUseCases.getPublishedObjectId(fileCid, user),
      ).resolves.toBeNull()
    })
  })

  describe('Search by name or CID', () => {
    const searcher = createMockUser()
    const fileNames = [
      'my_file.txt',
      'myXfile.txt',
      '100%.txt',
      '100 percent.txt',
      'back\\slash.txt',
      'backslash.txt',
    ]
    const cids: Record<string, string> = {}

    beforeAll(async () => {
      for (const name of fileNames) {
        cids[name] = await uploadFile(searcher, name, name, 'text/plain')
      }
      // The same file under a second root: two metadata rows, one object.
      const { folderCid, childCids } = await uploadFolder(searcher, 'folder', [
        { name: 'my_file.txt', content: 'my_file.txt', mimeType: 'text/plain' },
      ])
      cids['folder'] = folderCid
      expect(childCids['my_file.txt']).toBe(cids['my_file.txt'])
    })

    describe.each(['user', 'global'] as const)('%s scope', (scope) => {
      const filter = scope === 'user' ? { scope, user: searcher } : { scope }

      const searchCids = async (query: string, limit: number) => {
        const results = await ObjectUseCases.searchByCIDOrName(
          query,
          limit,
          filter,
        )
        return results.map((e) => e.cid).sort()
      }

      const allCids = async () => {
        if (scope === 'user') {
          return Object.values(cids).sort()
        }
        const metadata = await metadataRepository.getAllMetadata()
        return [...new Set(metadata.map((e) => e.head_cid))].sort()
      }

      // Every CID starts with 'b', so 'b' matches all the objects by CID and
      // some of them by name as well.
      it('should return an object once when both its name and CID match', async () => {
        expect(await searchCids('b', 100)).toEqual(await allCids())
      })

      it('should not lose matches to repeats when the limit is tight', async () => {
        const expected = await allCids()
        expect(await searchCids('b', expected.length)).toEqual(expected)
      })

      it('should list name matches first and respect the limit', async () => {
        const nameMatches = [cids['back\\slash.txt'], cids['backslash.txt']]
        const results = await ObjectUseCases.searchByCIDOrName('b', 3, filter)
        const found = results.map((e) => e.cid)

        expect(found).toHaveLength(3)
        expect(found.slice(0, 2).sort()).toEqual(nameMatches.sort())
        expect(nameMatches).not.toContain(found[2])
      })

      it('should return an object once when it has several roots', async () => {
        const cid = cids['my_file.txt']
        const byName = await ObjectUseCases.searchMetadataByName(
          'my_file.txt',
          5,
          filter,
        )
        const byCid = await ObjectUseCases.searchMetadataByCID(cid, 5, filter)

        expect(byName.map((e) => e.head_cid)).toEqual([cid])
        expect(byCid.map((e) => e.head_cid)).toEqual([cid])
      })

      it.each([
        ['my_file', 'my_file.txt'],
        ['100%', '100%.txt'],
        ['back\\slash', 'back\\slash.txt'],
      ])('should match %s literally in names', async (query, name) => {
        expect(await searchCids(query, 5)).toEqual([cids[name]])
      })

      it('should match wildcards literally in CIDs', async () => {
        const cid = cids['my_file.txt']

        expect(await searchCids(`_${cid.slice(1)}`, 5)).toEqual([])
        expect(await searchCids(`b%${cid.slice(-10)}`, 5)).toEqual([])
        expect(await searchCids(`\\${cid}`, 5)).toEqual([])
      })
    })
  })
})
