import {
  jest,
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
} from '@jest/globals'
import { S3UseCases } from '../../../src/core/s3/index.js'
import {
  ownershipRepository,
  s3ObjectMappingsRepository,
} from '../../../src/infrastructure/repositories/index.js'
import { UploadsUseCases } from '../../../src/core/uploads/uploads.js'
import { uploadsRepository } from '../../../src/infrastructure/repositories/uploads/uploads.js'
import { DownloadUseCase } from '../../../src/core/downloads/index.js'
import { ObjectUseCases } from '../../../src/core/objects/object.js'
import { UserWithOrganization } from '@auto-drive/models'
import { ok, err } from 'neverthrow'
import {
  DeleteMarkerVersionError,
  ObjectNotFoundError,
  ForbiddenError,
  InvalidVersionIdError,
  VersionNotFoundError,
} from '../../../src/errors/index.js'
import { config } from '../../../src/config.js'

/** Quoted single-object MD5 ETag: `"<32 hex chars>"` */
const MD5_ETAG_RE = /^"[a-f0-9]{32}"$/
/** Version ids must parse as CIDs before any lookup runs. */
const OLD_CID = 'bafkr6ic6xpbslpbhdq46t4jck3dx4gdjr6lrddkbqo3xur4jnf44vb2poa'
const UNKNOWN_CID =
  'bafkr6ihn4xsh3jvcw5p2dnmqgrsqpq3rvnmf2rbj4mfzmi5fjaw4m4osdu'
/** Composite multipart ETag: `"<32 hex chars>-<N>"` */
const MULTIPART_ETAG_RE = /^"[a-f0-9]{32}-\d+"$/
/** Multipart MD5 as stored in the DB (no outer quotes): `<32 hex chars>-<N>` */
const MULTIPART_MD5_RE = /^[a-f0-9]{32}-\d+$/

/* eslint-disable @typescript-eslint/no-explicit-any */
describe('S3UseCases', () => {
  // The S3 namespace is per user; the use cases pass this user's identity into
  // every scoped repository call. 'google'/'user1' is the caller throughout.
  const mockUser: UserWithOrganization = {
    id: 'user1',
    publicId: 'pub1',
    organizationId: 'org1',
    walletAddress: '0xuser',
    oauthProvider: 'google',
    oauthUserId: 'user1',
  } as any

  const mapping = (over: Record<string, unknown> = {}) =>
    ({
      bucket: 'my-bucket',
      key: 'file.txt',
      cid: 'cid123',
      md5: null,
      mtime: null,
      metadata: null,
      ownerOauthProvider: 'google',
      ownerOauthUserId: 'user1',
      createdAt: new Date(0),
      updatedAt: new Date(0),
      ...over,
    }) as any

  // Key writes and deletes run their queries on the client of a content-lock
  // transaction; a stand-in client keeps these tests off the database.
  const lockClient = {} as any

  beforeEach(() => {
    jest.clearAllMocks()
    jest
      .spyOn(s3ObjectMappingsRepository, 'withContentLock')
      .mockImplementation(((
        _p: string,
        _u: string,
        _c: string,
        _mode: string,
        fn: any,
      ) => fn(lockClient)) as any)
    jest.spyOn(ownershipRepository, 'restoreIfDeleted').mockResolvedValue(false)
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  describe('getObject', () => {
    // getObject (non-versioned) looks up the current version to anchor
    // Last-Modified to its write time; default to "no version row" so the tests
    // that don't exercise it fall back to the mapping without hitting the DB.
    // The object's size picks the download path; default to one under the
    // anonymous cap.
    beforeEach(() => {
      jest
        .spyOn(s3ObjectMappingsRepository, 'findVersionByCid')
        .mockResolvedValue(null)
      objectOfSize(13)
    })

    const objectOfSize = (size: number) =>
      jest
        .spyOn(ObjectUseCases, 'getMetadata')
        .mockResolvedValue(ok({ totalSize: BigInt(size) }) as any)

    it('returns an error when the caller has no such key', async () => {
      const findSpy = jest
        .spyOn(s3ObjectMappingsRepository, 'findByKey')
        .mockResolvedValue(null)

      const result = await S3UseCases.getObject(mockUser, {
        Bucket: 'my-bucket',
        Key: 'nope.txt',
      } as any)

      expect(result.isErr()).toBe(true)
      expect(result._unsafeUnwrapErr()).toBeInstanceOf(ObjectNotFoundError)
      // Lookup is scoped to the caller.
      expect(findSpy).toHaveBeenCalledWith('google', 'user1', 'my-bucket', 'nope.txt')
    })

    it('propagates a download error', async () => {
      jest
        .spyOn(s3ObjectMappingsRepository, 'findByKey')
        .mockResolvedValue(mapping({ md5: 'abc123' }))
      jest
        .spyOn(DownloadUseCase, 'downloadObjectByAnonymous')
        .mockResolvedValue(err(new ObjectNotFoundError('Download failed')) as any)

      const result = await S3UseCases.getObject(mockUser, {
        Bucket: 'my-bucket',
        Key: 'file.txt',
      } as any)

      expect(result.isErr()).toBe(true)
    })

    it('returns the download result with cid and MD5 etag', async () => {
      jest
        .spyOn(s3ObjectMappingsRepository, 'findByKey')
        .mockResolvedValue(mapping({ md5: 'abc123def456abc123def456abc123de' }))
      jest
        .spyOn(DownloadUseCase, 'downloadObjectByAnonymous')
        .mockResolvedValue(ok({ read: jest.fn() }) as any)

      const result = await S3UseCases.getObject(mockUser, {
        Bucket: 'my-bucket',
        Key: 'file.txt',
      } as any)

      expect(result.isOk()).toBe(true)
      expect(result._unsafeUnwrap().cid).toBe('cid123')
      expect(result._unsafeUnwrap().etag).toBe(
        '"abc123def456abc123def456abc123de"',
      )
    })

    it('surfaces the stored object metadata for the response layer', async () => {
      const objectMetadata = {
        contentType: 'text/csv',
        cacheControl: 'max-age=99',
        userMetadata: { foo: 'bar' },
      }
      jest
        .spyOn(s3ObjectMappingsRepository, 'findByKey')
        .mockResolvedValue(mapping({ metadata: objectMetadata }))
      jest
        .spyOn(DownloadUseCase, 'downloadObjectByAnonymous')
        .mockResolvedValue(ok({ read: jest.fn() }) as any)

      const result = await S3UseCases.getObject(mockUser, {
        Bucket: 'my-bucket',
        Key: 'file.txt',
      } as any)

      expect(result.isOk()).toBe(true)
      expect(result._unsafeUnwrap().objectMetadata).toEqual(objectMetadata)
    })

    it('anchors Last-Modified to the current version’s createdAt, not mapping.updatedAt', async () => {
      const writtenAt = new Date(1720000000000)
      jest
        .spyOn(s3ObjectMappingsRepository, 'findByKey')
        .mockResolvedValue(mapping({ updatedAt: new Date(1730000000000) }))
      jest
        .spyOn(s3ObjectMappingsRepository, 'findVersionByCid')
        .mockResolvedValue({
          bucket: 'my-bucket',
          key: 'file.txt',
          cid: 'cid123',
          md5: null,
          mtime: null,
          metadata: null,
          createdAt: writtenAt,
        })
      jest
        .spyOn(DownloadUseCase, 'downloadObjectByAnonymous')
        .mockResolvedValue(ok({ read: jest.fn() }) as any)

      const result = await S3UseCases.getObject(mockUser, {
        Bucket: 'my-bucket',
        Key: 'file.txt',
      } as any)

      expect(result.isOk()).toBe(true)
      // The version's immutable write time, not the drift-prone mapping.updatedAt.
      expect(result._unsafeUnwrap().lastModified).toEqual(writtenAt)
    })

    it('returns a null etag for legacy objects without md5', async () => {
      jest
        .spyOn(s3ObjectMappingsRepository, 'findByKey')
        .mockResolvedValue(mapping({ md5: null }))
      jest
        .spyOn(DownloadUseCase, 'downloadObjectByAnonymous')
        .mockResolvedValue(ok({} as any) as any)

      const result = await S3UseCases.getObject(mockUser, {
        Bucket: 'my-bucket',
        Key: 'file.txt',
      } as any)

      expect(result.isOk()).toBe(true)
      expect(result._unsafeUnwrap().etag).toBeNull()
    })

    it('passes the byte range to the download use case', async () => {
      const downloadSpy = jest
        .spyOn(DownloadUseCase, 'downloadObjectByAnonymous')
        .mockResolvedValue(ok({} as any) as any)
      jest
        .spyOn(s3ObjectMappingsRepository, 'findByKey')
        .mockResolvedValue(mapping())

      await S3UseCases.getObject(mockUser, {
        Bucket: 'my-bucket',
        Key: 'file.txt',
        Range: [100, 200],
      } as any)

      expect(downloadSpy).toHaveBeenCalledWith(
        'cid123',
        expect.objectContaining({ byteRange: [100, 200] }),
      )
    })

    it('serves a specific version by CID and returns that version’s content', async () => {
      const version = {
        bucket: 'my-bucket',
        key: 'file.txt',
        cid: OLD_CID,
        md5: 'abc123def456abc123def456abc123de',
        mtime: '111.5',
        metadata: { contentType: 'text/csv' },
        createdAt: new Date(5000),
      }
      const findVersionSpy = jest
        .spyOn(s3ObjectMappingsRepository, 'findVersionByCid')
        .mockResolvedValue(version as any)
      const findByKeySpy = jest.spyOn(s3ObjectMappingsRepository, 'findByKey')
      const downloadSpy = jest
        .spyOn(DownloadUseCase, 'downloadObjectByAnonymous')
        .mockResolvedValue(ok({ read: jest.fn() }) as any)

      const result = await S3UseCases.getObject(mockUser, {
        Bucket: 'my-bucket',
        Key: 'file.txt',
        VersionId: OLD_CID,
      } as any)

      expect(result.isOk()).toBe(true)
      const value = result._unsafeUnwrap()
      expect(value.cid).toBe(OLD_CID)
      expect(value.mtime).toBe('111.5')
      expect(value.objectMetadata).toEqual({ contentType: 'text/csv' })
      expect(value.lastModified).toEqual(new Date(5000))
      // The version is fetched by its own CID, and the current-pointer lookup is
      // bypassed entirely.
      expect(findVersionSpy).toHaveBeenCalledWith(
        'google',
        'user1',
        'my-bucket',
        'file.txt',
        OLD_CID,
      )
      expect(downloadSpy).toHaveBeenCalledWith(OLD_CID, expect.any(Object))
      expect(findByKeySpy).not.toHaveBeenCalled()
    })

    it('returns version-not-found for an unknown versionId', async () => {
      jest
        .spyOn(s3ObjectMappingsRepository, 'findVersionByCid')
        .mockResolvedValue(null)
      jest
        .spyOn(s3ObjectMappingsRepository, 'findByKey')
        .mockResolvedValue({ cid: OLD_CID } as any)

      const result = await S3UseCases.getObject(mockUser, {
        Bucket: 'my-bucket',
        Key: 'file.txt',
        VersionId: UNKNOWN_CID,
      } as any)

      expect(result.isErr()).toBe(true)
      expect(result._unsafeUnwrapErr()).toBeInstanceOf(VersionNotFoundError)
    })

    it('serves the current cid by its id when it has no version row', async () => {
      jest
        .spyOn(s3ObjectMappingsRepository, 'findVersionByCid')
        .mockResolvedValue(null)
      jest.spyOn(s3ObjectMappingsRepository, 'findByKey').mockResolvedValue({
        cid: OLD_CID,
        md5: null,
        mtime: '222.5',
        metadata: null,
        updatedAt: new Date(7000),
      } as any)
      const downloadSpy = jest
        .spyOn(DownloadUseCase, 'downloadObjectByAnonymous')
        .mockResolvedValue(ok({ read: jest.fn() }) as any)

      const result = await S3UseCases.getObject(mockUser, {
        Bucket: 'my-bucket',
        Key: 'file.txt',
        VersionId: OLD_CID,
      } as any)

      expect(result._unsafeUnwrap()).toMatchObject({
        cid: OLD_CID,
        mtime: '222.5',
        lastModified: new Date(7000),
      })
      expect(downloadSpy).toHaveBeenCalledWith(OLD_CID, expect.any(Object))
    })

    it.each(['\x01x', '\x00', 'abc', 'dm-', 'dm-1x'])(
      'refuses version id %j as invalid before any lookup',
      async (versionId) => {
        const findVersionSpy = jest.spyOn(
          s3ObjectMappingsRepository,
          'findVersionByCid',
        )
        const findMarkerSpy = jest.spyOn(
          s3ObjectMappingsRepository,
          'findDeleteMarkerTime',
        )

        const result = await S3UseCases.getObject(mockUser, {
          Bucket: 'my-bucket',
          Key: 'file.txt',
          VersionId: versionId,
        } as any)

        expect(result._unsafeUnwrapErr()).toBeInstanceOf(InvalidVersionIdError)
        expect(findVersionSpy).not.toHaveBeenCalled()
        expect(findMarkerSpy).not.toHaveBeenCalled()
      },
    )

    it('refuses the current delete marker id of the key as a delete marker', async () => {
      const markerTime = new Date('2026-11-09T12:00:00.123Z')
      jest
        .spyOn(s3ObjectMappingsRepository, 'findDeleteMarkerTime')
        .mockResolvedValue(markerTime)
      const findVersionSpy = jest.spyOn(
        s3ObjectMappingsRepository,
        'findVersionByCid',
      )

      const result = await S3UseCases.getObject(mockUser, {
        Bucket: 'my-bucket',
        Key: 'file.txt',
        VersionId: `dm-${markerTime.getTime()}`,
      } as any)

      const error = result._unsafeUnwrapErr()
      expect(error).toBeInstanceOf(DeleteMarkerVersionError)
      expect(error).toMatchObject({
        versionId: `dm-${markerTime.getTime()}`,
        lastModified: markerTime,
      })
      expect(findVersionSpy).not.toHaveBeenCalled()
    })

    it.each([
      ['a key with no delete marker', null],
      ['a key whose marker is a different one', new Date(1_000)],
    ])(
      'returns version-not-found for a delete marker id on %s',
      async (_, markerTime) => {
        jest
          .spyOn(s3ObjectMappingsRepository, 'findDeleteMarkerTime')
          .mockResolvedValue(markerTime)

        const result = await S3UseCases.getObject(mockUser, {
          Bucket: 'my-bucket',
          Key: 'file.txt',
          VersionId: 'dm-2000',
        } as any)

        expect(result._unsafeUnwrapErr()).toBeInstanceOf(VersionNotFoundError)
      },
    )

    describe('picks the download path by object size', () => {
      const cap = config.params.maxAnonymousDownloadSize

      const spyBothPaths = () => ({
        anonymous: jest
          .spyOn(DownloadUseCase, 'downloadObjectByAnonymous')
          .mockResolvedValue(ok({} as any) as any),
        byUser: jest
          .spyOn(DownloadUseCase, 'downloadObjectByUser')
          .mockResolvedValue(ok({} as any) as any),
      })

      beforeEach(() => {
        jest
          .spyOn(s3ObjectMappingsRepository, 'findByKey')
          .mockResolvedValue(mapping())
      })

      it('reads an object exactly at the anonymous cap anonymously', async () => {
        objectOfSize(cap)
        const { anonymous, byUser } = spyBothPaths()

        await S3UseCases.getObject(mockUser, {
          Bucket: 'my-bucket',
          Key: 'file.txt',
        } as any)

        expect(anonymous).toHaveBeenCalledWith('cid123', {
          byteRange: undefined,
        })
        expect(byUser).not.toHaveBeenCalled()
      })

      it('reads an object one byte over the cap as the caller', async () => {
        objectOfSize(cap + 1)
        const { anonymous, byUser } = spyBothPaths()

        await S3UseCases.getObject(mockUser, {
          Bucket: 'my-bucket',
          Key: 'file.txt',
        } as any)

        expect(byUser).toHaveBeenCalledWith(mockUser, 'cid123', {
          byteRange: undefined,
        })
        expect(anonymous).not.toHaveBeenCalled()
      })

      it('decides by the object size, not the size of the range', async () => {
        objectOfSize(cap + 1)
        const { anonymous, byUser } = spyBothPaths()

        await S3UseCases.getObject(mockUser, {
          Bucket: 'my-bucket',
          Key: 'file.txt',
          Range: [0, 9],
        } as any)

        expect(byUser).toHaveBeenCalledWith(mockUser, 'cid123', {
          byteRange: [0, 9],
        })
        expect(anonymous).not.toHaveBeenCalled()
      })

      it('applies the same rule to a versioned read', async () => {
        jest
          .spyOn(s3ObjectMappingsRepository, 'findVersionByCid')
          .mockResolvedValue({
            bucket: 'my-bucket',
            key: 'file.txt',
            cid: OLD_CID,
            md5: null,
            mtime: null,
            metadata: null,
            createdAt: new Date(0),
          })
        const getMetadata = objectOfSize(cap + 1)
        const { anonymous, byUser } = spyBothPaths()

        await S3UseCases.getObject(mockUser, {
          Bucket: 'my-bucket',
          Key: 'file.txt',
          VersionId: OLD_CID,
        } as any)

        expect(getMetadata).toHaveBeenCalledWith(OLD_CID)
        expect(byUser).toHaveBeenCalledWith(mockUser, OLD_CID, {
          byteRange: undefined,
        })
        expect(anonymous).not.toHaveBeenCalled()
      })

      it('looks the size up once and resolves a suffix range against it', async () => {
        const getMetadata = objectOfSize(70)
        const { anonymous } = spyBothPaths()

        await S3UseCases.getObject(mockUser, {
          Bucket: 'my-bucket',
          Key: 'file.txt',
          SuffixLength: 10,
        } as any)

        expect(getMetadata).toHaveBeenCalledTimes(1)
        expect(anonymous).toHaveBeenCalledWith('cid123', {
          byteRange: [60, 69],
        })
      })
    })
  })

  describe('getObjectVersions', () => {
    const row = (over: Record<string, unknown> = {}) => ({
      key: 'file.txt',
      cid: 'cid1',
      md5: null,
      size: 10n,
      lastModified: new Date(1000),
      pointerDeletedAt: null,
      ownerRemoved: false,
      ...over,
    })

    it('marks the newest version of a live key IsLatest and orders by the rows given', async () => {
      // Repo returns newest-first per key.
      jest
        .spyOn(s3ObjectMappingsRepository, 'listObjectVersions')
        .mockResolvedValue([
          row({ cid: 'cid2', lastModified: new Date(2000) }),
          row({ cid: 'cid1', lastModified: new Date(1000) }),
        ] as any)

      const result = await S3UseCases.getObjectVersions(mockUser, {
        bucket: 'b',
        prefix: '',
        keyMarker: null,
        maxKeys: 1000,
      })

      expect(result.versions.map((v) => v.versionId)).toEqual(['cid2', 'cid1'])
      expect(result.versions[0].isLatest).toBe(true)
      expect(result.versions[1].isLatest).toBe(false)
      expect(result.deleteMarkers).toHaveLength(0)
      expect(result.isTruncated).toBe(false)
    })

    it('synthesises a delete marker as latest when the current pointer is deleted', async () => {
      const deletedAt = new Date(3000)
      jest
        .spyOn(s3ObjectMappingsRepository, 'listObjectVersions')
        .mockResolvedValue([
          row({ cid: 'cid2', pointerDeletedAt: deletedAt }),
          row({ cid: 'cid1', pointerDeletedAt: deletedAt }),
        ] as any)

      const result = await S3UseCases.getObjectVersions(mockUser, {
        bucket: 'b',
        prefix: '',
        keyMarker: null,
        maxKeys: 1000,
      })

      // No content version is latest; the synthesised marker is.
      expect(result.versions.every((v) => !v.isLatest)).toBe(true)
      expect(result.deleteMarkers).toHaveLength(1)
      expect(result.deleteMarkers[0].isLatest).toBe(true)
      expect(result.deleteMarkers[0].lastModified).toEqual(deletedAt)
    })

    it('synthesises a delete marker for an owner-removed key with no deleted_at', async () => {
      // Web-app Trash / moderation: mapping still live (pointerDeletedAt null) but
      // the content is owner-removed. GET/ListObjectsV2/GetObjectRetention treat
      // it as absent, so ListObjectVersions must show a delete marker, not a live
      // content version.
      jest
        .spyOn(s3ObjectMappingsRepository, 'listObjectVersions')
        .mockResolvedValue([
          row({ cid: 'cid2', lastModified: new Date(2000), ownerRemoved: true }),
          row({ cid: 'cid1', lastModified: new Date(1000), ownerRemoved: true }),
        ] as any)

      const result = await S3UseCases.getObjectVersions(mockUser, {
        bucket: 'b',
        prefix: '',
        keyMarker: null,
        maxKeys: 1000,
      })

      // Both content versions remain listed (history survives), none IsLatest.
      expect(result.versions.map((v) => v.versionId)).toEqual(['cid2', 'cid1'])
      expect(result.versions.every((v) => !v.isLatest)).toBe(true)
      // Marker is latest; with no deleted_at it takes the newest version's time.
      expect(result.deleteMarkers).toHaveLength(1)
      expect(result.deleteMarkers[0].isLatest).toBe(true)
      expect(result.deleteMarkers[0].lastModified).toEqual(new Date(2000))
    })

    it('truncates at maxKeys and reports the next key marker', async () => {
      jest
        .spyOn(s3ObjectMappingsRepository, 'listObjectVersions')
        .mockResolvedValue([
          row({ key: 'a.txt', cid: 'a1' }),
          row({ key: 'b.txt', cid: 'b1' }),
          row({ key: 'c.txt', cid: 'c1' }),
        ] as any)

      const result = await S3UseCases.getObjectVersions(mockUser, {
        bucket: 'b',
        prefix: '',
        keyMarker: null,
        maxKeys: 2,
      })

      expect(result.versions.map((v) => v.key)).toEqual(['a.txt', 'b.txt'])
      expect(result.isTruncated).toBe(true)
      expect(result.nextKeyMarker).toBe('b.txt')
    })

    it('answers maxKeys=0 with an empty, untruncated page without reading versions', async () => {
      const listSpy = jest
        .spyOn(s3ObjectMappingsRepository, 'listObjectVersions')
        .mockResolvedValue([row({ key: 'a.txt', cid: 'a1' })] as any)

      const result = await S3UseCases.getObjectVersions(mockUser, {
        bucket: 'b',
        prefix: '',
        keyMarker: null,
        maxKeys: 0,
      })

      expect(result).toEqual({
        versions: [],
        deleteMarkers: [],
        isTruncated: false,
        nextKeyMarker: null,
      })
      expect(listSpy).not.toHaveBeenCalled()
    })

    it('collapses repeated same-CID writes into one version (versionId = CID is unique per key)', async () => {
      // The repo returns newest-first; the same CID recurs when identical content
      // is written more than once (e.g. an mtime-only copy-to-self / SetModTime).
      jest
        .spyOn(s3ObjectMappingsRepository, 'listObjectVersions')
        .mockResolvedValue([
          row({ cid: 'cidX', md5: 'newmd5', lastModified: new Date(3000) }),
          row({ cid: 'cidY', md5: 'ymd5', lastModified: new Date(2000) }),
          row({ cid: 'cidX', md5: 'oldmd5', lastModified: new Date(1000) }),
        ] as any)

      const result = await S3UseCases.getObjectVersions(mockUser, {
        bucket: 'b',
        prefix: '',
        keyMarker: null,
        maxKeys: 1000,
      })

      // cidX collapses to a single entry — no duplicate versionId in the listing.
      expect(result.versions.map((v) => v.versionId)).toEqual(['cidX', 'cidY'])
      expect(result.versions[0].isLatest).toBe(true)
      // The newest cidX row's metadata is the one kept.
      expect(result.versions[0].etag).toBe('"newmd5"')
    })
  })

  describe('createMultipartUpload', () => {
    it('creates the upload; stashes nothing when neither mtime nor metadata is supplied', async () => {
      jest
        .spyOn(UploadsUseCases, 'createFileUpload')
        .mockResolvedValue({ id: 'upload123' } as any)
      const metaSpy = jest.spyOn(s3ObjectMappingsRepository, 'setMultipartMeta')

      const result = await S3UseCases.createMultipartUpload(mockUser, {
        Bucket: 'bucket',
        Key: 'file.txt',
        ContentType: 'text/plain',
      } as any)

      expect(result.isOk()).toBe(true)
      expect(metaSpy).not.toHaveBeenCalled()
    })

    it('stashes the client mtime by upload id when provided', async () => {
      jest
        .spyOn(UploadsUseCases, 'createFileUpload')
        .mockResolvedValue({ id: 'upload123' } as any)
      const metaSpy = jest
        .spyOn(s3ObjectMappingsRepository, 'setMultipartMeta')
        .mockResolvedValue(undefined)

      await S3UseCases.createMultipartUpload(mockUser, {
        Bucket: 'bucket',
        Key: 'file.txt',
        Mtime: '1620000000.5',
      } as any)

      expect(metaSpy).toHaveBeenCalledWith('upload123', '1620000000.5', null)
    })

    it('stashes the object metadata by upload id when provided', async () => {
      jest
        .spyOn(UploadsUseCases, 'createFileUpload')
        .mockResolvedValue({ id: 'upload123' } as any)
      const metaSpy = jest
        .spyOn(s3ObjectMappingsRepository, 'setMultipartMeta')
        .mockResolvedValue(undefined)

      const metadata = { contentType: 'text/csv', userMetadata: { a: '1' } }
      await S3UseCases.createMultipartUpload(mockUser, {
        Bucket: 'bucket',
        Key: 'file.txt',
        Metadata: metadata,
      } as any)

      expect(metaSpy).toHaveBeenCalledWith('upload123', null, metadata)
    })
  })

  describe('uploadPart', () => {
    it('uploads the part and returns its MD5 ETag', async () => {
      jest
        .spyOn(UploadsUseCases, 'uploadChunk')
        .mockResolvedValue(ok({} as any) as any)

      const result = await S3UseCases.uploadPart(mockUser, {
        Bucket: 'bucket',
        Key: 'file.txt',
        PartNumber: 1,
        UploadId: 'upload123',
        Body: Buffer.from('data'),
      } as any)

      expect(result.isOk()).toBe(true)
      expect(result._unsafeUnwrap().ETag).toMatch(MD5_ETAG_RE)
    })

    // The route maps a not-found error to NoSuchUpload, so S3 clients see the
    // standard code for an unknown upload.
    it('returns a not-found error for an unknown upload', async () => {
      jest
        .spyOn(UploadsUseCases, 'uploadChunk')
        .mockRejectedValue(
          new ObjectNotFoundError('Upload upload123 not found'),
        )

      const result = await S3UseCases.uploadPart(mockUser, {
        Bucket: 'bucket',
        Key: 'file.txt',
        PartNumber: 1,
        UploadId: 'upload123',
        Body: Buffer.from('data'),
      } as any)

      expect(result._unsafeUnwrapErr()).toBeInstanceOf(ObjectNotFoundError)
    })
  })

  describe('completeMultipartUpload', () => {
    it('returns a not-found error for an unknown upload', async () => {
      jest
        .spyOn(UploadsUseCases, 'completeUpload')
        .mockRejectedValue(
          new ObjectNotFoundError('Upload upload123 not found'),
        )
      const mappingSpy = jest.spyOn(s3ObjectMappingsRepository, 'createMapping')

      const result = await S3UseCases.completeMultipartUpload(mockUser, {
        Bucket: 'my-bucket',
        Key: 'file.txt',
        UploadId: 'upload123',
        Parts: [{ PartNumber: 1, ETag: '"aabbccdd11223344aabbccdd11223344"' }],
      } as any)

      expect(result._unsafeUnwrapErr()).toBeInstanceOf(ObjectNotFoundError)
      expect(mappingSpy).not.toHaveBeenCalled()
    })

    it('completes the upload, persists the composite ETag + stashed mtime/metadata under the caller', async () => {
      const completeSpy = jest
        .spyOn(UploadsUseCases, 'completeUpload')
        .mockResolvedValue('cid123')
      const mappingSpy = jest
        .spyOn(s3ObjectMappingsRepository, 'createMapping')
        .mockResolvedValue(mapping())
      const stashedMetadata = { contentType: 'text/csv' }
      jest
        .spyOn(s3ObjectMappingsRepository, 'getMultipartMeta')
        .mockResolvedValue({ mtime: '1620000000.5', metadata: stashedMetadata })
      const clearMetaSpy = jest
        .spyOn(s3ObjectMappingsRepository, 'deleteMultipartMeta')
        .mockResolvedValue(undefined)

      const result = await S3UseCases.completeMultipartUpload(mockUser, {
        Bucket: 'my-bucket',
        Key: 'file.txt',
        UploadId: 'upload123',
        Parts: [
          { PartNumber: 1, ETag: '"aabbccdd11223344aabbccdd11223344"' },
          { PartNumber: 2, ETag: '"eeff00112233445566778899aabbccdd"' },
        ],
      } as any)

      expect(result.isOk()).toBe(true)
      expect(completeSpy).toHaveBeenCalledWith(mockUser, 'upload123')
      expect(result._unsafeUnwrap().ETag).toMatch(MULTIPART_ETAG_RE)
      expect(result._unsafeUnwrap().Cid).toBe('cid123')
      // createMapping is owner-scoped: (owner, owner, bucket, key, cid, md5, mtime, metadata).
      expect(mappingSpy).toHaveBeenCalledWith(
        'google',
        'user1',
        'my-bucket',
        'file.txt',
        'cid123',
        expect.stringMatching(MULTIPART_MD5_RE),
        '1620000000.5',
        stashedMetadata,
        lockClient,
      )
      expect(clearMetaSpy).toHaveBeenCalledWith('upload123')
    })
  })

  describe('putObject', () => {
    const setupPut = () => {
      jest
        .spyOn(UploadsUseCases, 'createFileUpload')
        .mockResolvedValue({ id: 'upload123' } as any)
      jest
        .spyOn(UploadsUseCases, 'uploadChunk')
        .mockResolvedValue(ok({} as any) as any)
      jest.spyOn(UploadsUseCases, 'completeUpload').mockResolvedValue('cid123')
    }

    const setupFailedUpload = (chargedAt: Date | null) => {
      jest
        .spyOn(uploadsRepository, 'getUploadEntryById')
        .mockResolvedValue({ charged_at: chargedAt } as any)
      return jest
        .spyOn(UploadsUseCases, 'abortUpload')
        .mockResolvedValue(ok(undefined))
    }

    it('puts the object and returns the MD5 ETag + CID', async () => {
      setupPut()
      jest
        .spyOn(s3ObjectMappingsRepository, 'createMapping')
        .mockResolvedValue(mapping({ md5: 'd41d8cd98f00b204e9800998ecf8427e' }))

      const result = await S3UseCases.putObject(mockUser, {
        Bucket: 'my-bucket',
        Key: 'path/file.txt',
        Body: Buffer.from('data'),
        ContentType: 'text/plain',
      } as any)

      expect(result.isOk()).toBe(true)
      expect(result._unsafeUnwrap().ETag).toMatch(MD5_ETAG_RE)
      expect(result._unsafeUnwrap().Cid).toBe('cid123')
    })

    it('extracts the filename from the key path', async () => {
      const createSpy = jest
        .spyOn(UploadsUseCases, 'createFileUpload')
        .mockResolvedValue({ id: 'upload123' } as any)
      jest
        .spyOn(UploadsUseCases, 'uploadChunk')
        .mockResolvedValue(ok({} as any) as any)
      jest.spyOn(UploadsUseCases, 'completeUpload').mockResolvedValue('cid123')
      jest
        .spyOn(s3ObjectMappingsRepository, 'createMapping')
        .mockResolvedValue(mapping())

      await S3UseCases.putObject(mockUser, {
        Bucket: 'my-bucket',
        Key: 'deep/path/file.txt',
        Body: Buffer.from('data'),
      } as any)

      expect(createSpy).toHaveBeenCalledWith(
        mockUser,
        'file.txt',
        null,
        null,
        null,
        null,
        null,
      )
    })

    it('surfaces an upload-chunk error and removes the upload it created', async () => {
      jest
        .spyOn(UploadsUseCases, 'createFileUpload')
        .mockResolvedValue({ id: 'upload123' } as any)
      jest
        .spyOn(UploadsUseCases, 'uploadChunk')
        .mockRejectedValue(new Error('Upload failed'))
      jest.spyOn(UploadsUseCases, 'completeUpload').mockResolvedValue('cid123')
      const abortSpy = setupFailedUpload(null)
      jest
        .spyOn(s3ObjectMappingsRepository, 'createMapping')
        .mockResolvedValue(mapping())

      const result = await S3UseCases.putObject(mockUser, {
        Bucket: 'my-bucket',
        Key: 'file.txt',
        Body: Buffer.from('data'),
      } as any)

      expect(result.isErr()).toBe(true)
      expect(abortSpy).toHaveBeenCalledWith(mockUser, 'upload123')
    })

    it('rethrows a completion error and removes the upload it created', async () => {
      setupPut()
      const refused = new Error('Not enough upload credits')
      jest.spyOn(UploadsUseCases, 'completeUpload').mockRejectedValue(refused)
      const abortSpy = setupFailedUpload(null)
      const mappingSpy = jest.spyOn(s3ObjectMappingsRepository, 'createMapping')

      await expect(
        S3UseCases.putObject(mockUser, {
          Bucket: 'my-bucket',
          Key: 'file.txt',
          Body: Buffer.from('data'),
        } as any),
      ).rejects.toBe(refused)

      expect(abortSpy).toHaveBeenCalledWith(mockUser, 'upload123')
      expect(mappingSpy).not.toHaveBeenCalled()
    })

    it('rethrows a completion error and keeps an upload that was charged', async () => {
      setupPut()
      const failure = new Error('completion record write failed')
      jest.spyOn(UploadsUseCases, 'completeUpload').mockRejectedValue(failure)
      const abortSpy = setupFailedUpload(new Date())

      await expect(
        S3UseCases.putObject(mockUser, {
          Bucket: 'my-bucket',
          Key: 'file.txt',
          Body: Buffer.from('data'),
        } as any),
      ).rejects.toBe(failure)

      expect(abortSpy).not.toHaveBeenCalled()
    })

    it('rethrows a completion error when the upload cannot be removed', async () => {
      setupPut()
      const refused = new Error('Not enough upload credits')
      jest.spyOn(UploadsUseCases, 'completeUpload').mockRejectedValue(refused)
      setupFailedUpload(null).mockResolvedValue(
        err(new ObjectNotFoundError('Upload not found')),
      )

      await expect(
        S3UseCases.putObject(mockUser, {
          Bucket: 'my-bucket',
          Key: 'file.txt',
          Body: Buffer.from('data'),
        } as any),
      ).rejects.toBe(refused)
    })

    it('creates the mapping under the caller with the body MD5 and mtime', async () => {
      setupPut()
      const mappingSpy = jest
        .spyOn(s3ObjectMappingsRepository, 'createMapping')
        .mockResolvedValue(mapping())

      await S3UseCases.putObject(mockUser, {
        Bucket: 'my-bucket',
        Key: 'file.txt',
        Body: Buffer.from('Hello, world!'),
      } as any)

      // MD5 of "Hello, world!"; owner-scoped (owner, owner, bucket, key, cid, md5, mtime, metadata).
      expect(mappingSpy).toHaveBeenCalledWith(
        'google',
        'user1',
        'my-bucket',
        'file.txt',
        'cid123',
        '6cd3556deb0da54bca060b4c39479839',
        null,
        null,
        lockClient,
      )
    })

    it('persists the captured object metadata onto the mapping', async () => {
      setupPut()
      const mappingSpy = jest
        .spyOn(s3ObjectMappingsRepository, 'createMapping')
        .mockResolvedValue(mapping())
      const metadata = {
        contentType: 'text/csv',
        cacheControl: 'no-cache',
        userMetadata: { author: 'alice' },
      }

      await S3UseCases.putObject(mockUser, {
        Bucket: 'my-bucket',
        Key: 'file.txt',
        Body: Buffer.from('data'),
        Metadata: metadata,
      } as any)

      // metadata is the 8th positional argument.
      expect(mappingSpy).toHaveBeenCalledWith(
        'google',
        'user1',
        'my-bucket',
        'file.txt',
        'cid123',
        expect.any(String),
        null,
        metadata,
        lockClient,
      )
    })
  })

  describe('listObjects', () => {
    // dbLimit for delimiter listings is min(maxKeys * 10 + 100, 10_000), so
    // maxKeys=2 yields dbLimit=120 — small enough to construct test data for.
    const DELIMITER_DB_LIMIT = (maxKeys: number) =>
      Math.min(maxKeys * 10 + 100, 10_000)

    const makeListing = (key: string) => ({
      key,
      cid: 'cid',
      size: 0n,
      lastModified: new Date(0),
      md5: null,
    })

    it('scopes the listing to the caller and advances the token past a folded CommonPrefix', async () => {
      const maxKeys = 2
      const dbLimit = DELIMITER_DB_LIMIT(maxKeys)
      const fullBatch = Array.from({ length: dbLimit }, (_, i) =>
        makeListing(`big/${String(i).padStart(6, '0')}`),
      )
      const listSpy = jest
        .spyOn(s3ObjectMappingsRepository, 'listObjects')
        .mockResolvedValue(fullBatch as any)

      const result = await S3UseCases.listObjects(mockUser, {
        bucket: 'my-bucket',
        prefix: '',
        delimiter: '/',
        maxKeys,
        continuationToken: null,
      })

      // Scoped to the caller: (owner, owner, bucket, prefix, token, dbLimit).
      expect(listSpy).toHaveBeenCalledWith(
        'google',
        'user1',
        'my-bucket',
        '',
        null,
        dbLimit,
      )
      expect(result.commonPrefixes).toEqual(['big/'])
      expect(result.objects).toEqual([])
      expect(result.isTruncated).toBe(true)
      expect(result.nextContinuationToken).toBe('big/￿')
      expect(
        result.nextContinuationToken! > fullBatch[fullBatch.length - 1].key,
      ).toBe(true)
    })

    it('uses the raw last key as the token when the last scanned key did not fold into a prefix', async () => {
      const maxKeys = 2
      const dbLimit = DELIMITER_DB_LIMIT(maxKeys)
      const batch = [
        ...Array.from({ length: dbLimit - 1 }, (_, i) =>
          makeListing(`folder/${String(i).padStart(6, '0')}`),
        ),
        makeListing('zzz-top-level'),
      ]
      jest
        .spyOn(s3ObjectMappingsRepository, 'listObjects')
        .mockResolvedValue(batch as any)

      const result = await S3UseCases.listObjects(mockUser, {
        bucket: 'my-bucket',
        prefix: '',
        delimiter: '/',
        maxKeys,
        continuationToken: null,
      })

      expect(result.isTruncated).toBe(true)
      expect(result.nextContinuationToken).toBe('zzz-top-level')
    })

    it('uses the raw last key as the token when no delimiter is set', async () => {
      const maxKeys = 2
      const batch = [
        makeListing('a.txt'),
        makeListing('b.txt'),
        makeListing('c.txt'),
      ]
      jest
        .spyOn(s3ObjectMappingsRepository, 'listObjects')
        .mockResolvedValue(batch as any)

      const result = await S3UseCases.listObjects(mockUser, {
        bucket: 'my-bucket',
        prefix: '',
        delimiter: null,
        maxKeys,
        continuationToken: null,
      })

      expect(result.objects.map((o) => o.key)).toEqual(['a.txt', 'b.txt'])
      expect(result.isTruncated).toBe(true)
      expect(result.nextContinuationToken).toBe('b.txt')
    })

    it('answers maxKeys=0 with an empty, untruncated page without reading keys', async () => {
      const listSpy = jest
        .spyOn(s3ObjectMappingsRepository, 'listObjects')
        .mockResolvedValue([makeListing('a.txt')] as any)

      const result = await S3UseCases.listObjects(mockUser, {
        bucket: 'my-bucket',
        prefix: 'dir/',
        delimiter: '/',
        maxKeys: 0,
        continuationToken: null,
      })

      expect(result).toEqual({
        name: 'my-bucket',
        prefix: 'dir/',
        maxKeys: 0,
        isTruncated: false,
        nextContinuationToken: null,
        objects: [],
        commonPrefixes: [],
      })
      expect(listSpy).not.toHaveBeenCalled()
    })
  })

  describe('deleteObject', () => {
    const hideKey = () =>
      jest
        .spyOn(s3ObjectMappingsRepository, 'softDeleteMapping')
        .mockResolvedValue(new Date(5000))
    const remainingKeys = (count: number) =>
      jest
        .spyOn(s3ObjectMappingsRepository, 'countActiveMappingsByCid')
        .mockResolvedValue(count)
    const trash = (moved = true) =>
      jest
        .spyOn(ownershipRepository, 'markAsDeletedIfActive')
        .mockResolvedValue(moved)

    it('hides the key, then trashes the object at the key’s delete time when it was the caller’s last reference', async () => {
      jest
        .spyOn(s3ObjectMappingsRepository, 'findByKey')
        .mockResolvedValue(mapping())
      const softDeleteSpy = hideKey()
      const countSpy = remainingKeys(0)
      const trashSpy = trash()

      const result = await S3UseCases.deleteObject(
        mockUser,
        'my-bucket',
        'file.txt',
      )

      expect(result.isOk()).toBe(true)
      // A delete marker was created; its versionId derives from the delete time
      // (new Date(5000) → dm-5000), matching what ListObjectVersions reports.
      expect(result._unsafeUnwrap()).toEqual({
        deleteMarker: true,
        versionId: 'dm-5000',
      })
      expect(s3ObjectMappingsRepository.withContentLock).toHaveBeenCalledWith(
        'google',
        'user1',
        'cid123',
        'exclusive',
        expect.any(Function),
      )
      expect(softDeleteSpy).toHaveBeenCalledWith(
        'google',
        'user1',
        'my-bucket',
        'file.txt',
        'cid123',
        lockClient,
      )
      expect(countSpy).toHaveBeenCalledWith(
        'google',
        'user1',
        'cid123',
        lockClient,
      )
      expect(trashSpy).toHaveBeenCalledWith(
        'google',
        'user1',
        'cid123',
        new Date(5000),
        lockClient,
      )
    })

    it('does not trash the object when the caller still has another key for it', async () => {
      jest
        .spyOn(s3ObjectMappingsRepository, 'findByKey')
        .mockResolvedValue(mapping({ key: 'copy.txt' }))
      hideKey()
      remainingKeys(1)
      const trashSpy = trash()

      const result = await S3UseCases.deleteObject(
        mockUser,
        'my-bucket',
        'copy.txt',
      )

      expect(result.isOk()).toBe(true)
      expect(trashSpy).not.toHaveBeenCalled()
    })

    it('leaves the object alone when the key was deleted or rewritten before it could be hidden', async () => {
      jest
        .spyOn(s3ObjectMappingsRepository, 'findByKey')
        .mockResolvedValue(mapping())
      jest
        .spyOn(s3ObjectMappingsRepository, 'softDeleteMapping')
        .mockResolvedValue(null)
      const countSpy = remainingKeys(0)
      const trashSpy = trash()

      const result = await S3UseCases.deleteObject(
        mockUser,
        'my-bucket',
        'file.txt',
      )

      expect(result._unsafeUnwrap()).toEqual({
        deleteMarker: false,
        versionId: null,
      })
      expect(countSpy).not.toHaveBeenCalled()
      expect(trashSpy).not.toHaveBeenCalled()
    })

    it('is a no-op with no marker when the key never existed', async () => {
      jest
        .spyOn(s3ObjectMappingsRepository, 'findByKey')
        .mockResolvedValue(null)
      // No soft-deleted row either: the key never existed → no delete marker.
      jest
        .spyOn(s3ObjectMappingsRepository, 'findSoftDeletedByKey')
        .mockResolvedValue(null)
      const softDeleteSpy = jest.spyOn(
        s3ObjectMappingsRepository,
        'softDeleteMapping',
      )
      const trashSpy = jest.spyOn(ownershipRepository, 'markAsDeletedIfActive')

      const result = await S3UseCases.deleteObject(
        mockUser,
        'my-bucket',
        'missing.txt',
      )

      expect(result.isOk()).toBe(true)
      // No active key was hidden and none was already deleted, so no marker.
      expect(result._unsafeUnwrap()).toEqual({
        deleteMarker: false,
        versionId: null,
      })
      expect(softDeleteSpy).not.toHaveBeenCalled()
      expect(trashSpy).not.toHaveBeenCalled()
    })

    it('reports the existing delete marker on a repeat delete of an already-deleted key', async () => {
      // findByKey hides soft-deleted rows, so a repeat DeleteObject sees no live
      // key — but the current state IS a delete marker, so report it (no new
      // marker is created).
      jest
        .spyOn(s3ObjectMappingsRepository, 'findByKey')
        .mockResolvedValue(null)
      jest
        .spyOn(s3ObjectMappingsRepository, 'findSoftDeletedByKey')
        .mockResolvedValue({ deletedAt: new Date(5000) })
      const softDeleteSpy = jest.spyOn(
        s3ObjectMappingsRepository,
        'softDeleteMapping',
      )

      const result = await S3UseCases.deleteObject(
        mockUser,
        'my-bucket',
        'already-deleted.txt',
      )

      expect(result.isOk()).toBe(true)
      // Current state is the existing marker (dm-<its deleted_at>); nothing new.
      expect(result._unsafeUnwrap()).toEqual({
        deleteMarker: true,
        versionId: 'dm-5000',
      })
      expect(softDeleteSpy).not.toHaveBeenCalled()
    })

    it('still succeeds when the object cannot be moved to Trash', async () => {
      jest
        .spyOn(s3ObjectMappingsRepository, 'findByKey')
        .mockResolvedValue(mapping())
      hideKey()
      remainingKeys(0)
      trash(false)

      const result = await S3UseCases.deleteObject(
        mockUser,
        'my-bucket',
        'file.txt',
      )

      expect(result._unsafeUnwrap()).toEqual({
        deleteMarker: true,
        versionId: 'dm-5000',
      })
    })
  })

  describe('copyObject', () => {
    const source = mapping({
      bucket: 'src',
      key: 'a.txt',
      cid: 'srccid',
      md5: 'd41d8cd98f00b204e9800998ecf8427e',
    })

    beforeEach(() => {
      jest
        .spyOn(ObjectUseCases, 'authorizeDownload')
        .mockResolvedValue(ok(undefined))
    })

    it('remaps the destination to the source cid in the caller’s namespace', async () => {
      const findSpy = jest
        .spyOn(s3ObjectMappingsRepository, 'findByKey')
        .mockResolvedValue(source)
      const createSpy = jest
        .spyOn(s3ObjectMappingsRepository, 'createMapping')
        .mockResolvedValue({ ...source, updatedAt: new Date(1000) })

      const result = await S3UseCases.copyObject(mockUser, {
        SourceBucket: 'src',
        SourceKey: 'a.txt',
        Bucket: 'dst',
        Key: 'b.txt',
      })

      expect(result.isOk()).toBe(true)
      expect(result._unsafeUnwrap().Cid).toBe('srccid')
      expect(result._unsafeUnwrap().ETag).toMatch(MD5_ETAG_RE)
      // Source lookup + destination creation are both scoped to the caller.
      expect(findSpy).toHaveBeenCalledWith('google', 'user1', 'src', 'a.txt')
      // Default COPY directive: the destination inherits the source metadata.
      expect(createSpy).toHaveBeenCalledWith(
        'google',
        'user1',
        'dst',
        'b.txt',
        'srccid',
        source.md5,
        null,
        source.metadata,
        lockClient,
      )
    })

    it('returns a not-found error when the caller has no such source key', async () => {
      jest.spyOn(s3ObjectMappingsRepository, 'findByKey').mockResolvedValue(null)

      const result = await S3UseCases.copyObject(mockUser, {
        SourceBucket: 'src',
        SourceKey: 'missing.txt',
        Bucket: 'dst',
        Key: 'b.txt',
      })

      expect(result.isErr()).toBe(true)
      expect(result._unsafeUnwrapErr()).toBeInstanceOf(ObjectNotFoundError)
    })

    it('refuses to copy a source that is not downloadable (removed/banned)', async () => {
      jest.spyOn(s3ObjectMappingsRepository, 'findByKey').mockResolvedValue(source)
      jest
        .spyOn(ObjectUseCases, 'authorizeDownload')
        .mockResolvedValue(err(new ObjectNotFoundError('Object not found')))
      const createSpy = jest.spyOn(s3ObjectMappingsRepository, 'createMapping')

      const result = await S3UseCases.copyObject(mockUser, {
        SourceBucket: 'src',
        SourceKey: 'a.txt',
        Bucket: 'dst',
        Key: 'b.txt',
      })

      expect(result.isErr()).toBe(true)
      expect(createSpy).not.toHaveBeenCalled()
    })

    it('inherits the source mtime when no override is given', async () => {
      jest
        .spyOn(s3ObjectMappingsRepository, 'findByKey')
        .mockResolvedValue(mapping({ ...source, mtime: '111.5' }))
      const createSpy = jest
        .spyOn(s3ObjectMappingsRepository, 'createMapping')
        .mockResolvedValue({ ...source, updatedAt: new Date(1000) })

      await S3UseCases.copyObject(mockUser, {
        SourceBucket: 'src',
        SourceKey: 'a.txt',
        Bucket: 'dst',
        Key: 'b.txt',
      })

      expect(createSpy).toHaveBeenCalledWith(
        'google',
        'user1',
        'dst',
        'b.txt',
        'srccid',
        source.md5,
        '111.5',
        source.metadata,
        lockClient,
      )
    })

    it('applies an mtime override on the destination (SetModTime)', async () => {
      jest
        .spyOn(s3ObjectMappingsRepository, 'findByKey')
        .mockResolvedValue(mapping({ ...source, mtime: '111.5' }))
      const createSpy = jest
        .spyOn(s3ObjectMappingsRepository, 'createMapping')
        .mockResolvedValue({ ...source, updatedAt: new Date(1000) })

      await S3UseCases.copyObject(mockUser, {
        SourceBucket: 'src',
        SourceKey: 'a.txt',
        Bucket: 'dst',
        Key: 'b.txt',
        Mtime: '222.9',
      })

      expect(createSpy).toHaveBeenCalledWith(
        'google',
        'user1',
        'dst',
        'b.txt',
        'srccid',
        source.md5,
        '222.9',
        source.metadata,
        lockClient,
      )
    })

    it('clears the destination mtime when an explicit null is given (REPLACE, no mtime)', async () => {
      jest
        .spyOn(s3ObjectMappingsRepository, 'findByKey')
        .mockResolvedValue(mapping({ ...source, mtime: '111.5' }))
      const createSpy = jest
        .spyOn(s3ObjectMappingsRepository, 'createMapping')
        .mockResolvedValue({ ...source, updatedAt: new Date(1000) })

      await S3UseCases.copyObject(mockUser, {
        SourceBucket: 'src',
        SourceKey: 'a.txt',
        Bucket: 'dst',
        Key: 'b.txt',
        Mtime: null,
      })

      expect(createSpy).toHaveBeenCalledWith(
        'google',
        'user1',
        'dst',
        'b.txt',
        'srccid',
        source.md5,
        null,
        source.metadata,
        lockClient,
      )
    })

    it('inherits the source metadata under the default COPY directive', async () => {
      const srcMeta = { contentType: 'text/csv', userMetadata: { a: '1' } }
      jest
        .spyOn(s3ObjectMappingsRepository, 'findByKey')
        .mockResolvedValue(mapping({ ...source, metadata: srcMeta }))
      const createSpy = jest
        .spyOn(s3ObjectMappingsRepository, 'createMapping')
        .mockResolvedValue({ ...source, updatedAt: new Date(1000) })

      await S3UseCases.copyObject(mockUser, {
        SourceBucket: 'src',
        SourceKey: 'a.txt',
        Bucket: 'dst',
        Key: 'b.txt',
      })

      expect(createSpy).toHaveBeenCalledWith(
        'google',
        'user1',
        'dst',
        'b.txt',
        'srccid',
        source.md5,
        null,
        srcMeta,
        lockClient,
      )
    })

    it('replaces the destination metadata when the REPLACE directive provides it', async () => {
      const srcMeta = { contentType: 'text/csv' }
      const replacement = {
        contentType: 'application/json',
        userMetadata: { b: '2' },
      }
      jest
        .spyOn(s3ObjectMappingsRepository, 'findByKey')
        .mockResolvedValue(mapping({ ...source, metadata: srcMeta }))
      const createSpy = jest
        .spyOn(s3ObjectMappingsRepository, 'createMapping')
        .mockResolvedValue({ ...source, updatedAt: new Date(1000) })

      await S3UseCases.copyObject(mockUser, {
        SourceBucket: 'src',
        SourceKey: 'a.txt',
        Bucket: 'dst',
        Key: 'b.txt',
        Metadata: replacement,
      })

      // The replacement wins over the source metadata; mtime is untouched here.
      expect(createSpy).toHaveBeenCalledWith(
        'google',
        'user1',
        'dst',
        'b.txt',
        'srccid',
        source.md5,
        null,
        replacement,
        lockClient,
      )
    })

    it('falls back to the CID as ETag for legacy objects without md5', async () => {
      jest
        .spyOn(s3ObjectMappingsRepository, 'findByKey')
        .mockResolvedValue(mapping({ ...source, md5: null }))
      jest
        .spyOn(s3ObjectMappingsRepository, 'createMapping')
        .mockResolvedValue(mapping({ ...source, md5: null, updatedAt: new Date() }))

      const result = await S3UseCases.copyObject(mockUser, {
        SourceBucket: 'src',
        SourceKey: 'a.txt',
        Bucket: 'dst',
        Key: 'b.txt',
      })

      expect(result._unsafeUnwrap().ETag).toBe('"srccid"')
    })
  })

  describe('abortMultipartUpload', () => {
    it('delegates to UploadsUseCases.abortUpload and clears the stashed metadata', async () => {
      const abortSpy = jest
        .spyOn(UploadsUseCases, 'abortUpload')
        .mockResolvedValue(ok(undefined))
      const clearMetaSpy = jest
        .spyOn(s3ObjectMappingsRepository, 'deleteMultipartMeta')
        .mockResolvedValue(undefined)

      const result = await S3UseCases.abortMultipartUpload(mockUser, 'upload123')

      expect(result.isOk()).toBe(true)
      expect(abortSpy).toHaveBeenCalledWith(mockUser, 'upload123')
      expect(clearMetaSpy).toHaveBeenCalledWith('upload123')
    })

    it('propagates a not-found error for an unknown upload id (no metadata clear)', async () => {
      jest
        .spyOn(UploadsUseCases, 'abortUpload')
        .mockResolvedValue(err(new ObjectNotFoundError('Upload not found')))
      const clearMetaSpy = jest.spyOn(
        s3ObjectMappingsRepository,
        'deleteMultipartMeta',
      )

      const result = await S3UseCases.abortMultipartUpload(mockUser, 'nope')

      expect(result.isErr()).toBe(true)
      expect(result._unsafeUnwrapErr()).toBeInstanceOf(ObjectNotFoundError)
      expect(clearMetaSpy).not.toHaveBeenCalled()
    })

    it('propagates a forbidden error when the caller does not own the upload', async () => {
      jest
        .spyOn(UploadsUseCases, 'abortUpload')
        .mockResolvedValue(err(new ForbiddenError('not your upload')))

      const result = await S3UseCases.abortMultipartUpload(mockUser, 'other')

      expect(result.isErr()).toBe(true)
      expect(result._unsafeUnwrapErr()).toBeInstanceOf(ForbiddenError)
    })
  })

  describe('objectExists', () => {
    it('returns false when the caller has no such mapping', async () => {
      jest.spyOn(s3ObjectMappingsRepository, 'findByKey').mockResolvedValue(null)

      expect(
        await S3UseCases.objectExists(mockUser, 'my-bucket', 'missing.txt'),
      ).toBe(false)
    })

    it('returns true when the mapping exists and the object is not removed', async () => {
      jest
        .spyOn(s3ObjectMappingsRepository, 'findByKey')
        .mockResolvedValue(mapping())
      jest.spyOn(ObjectUseCases, 'isObjectDeleted').mockResolvedValue(false)

      expect(await S3UseCases.objectExists(mockUser, 'my-bucket', 'file.txt')).toBe(
        true,
      )
    })

    it('returns false when the object was removed by its owner (Trash)', async () => {
      jest
        .spyOn(s3ObjectMappingsRepository, 'findByKey')
        .mockResolvedValue(mapping({ key: 'trashed.txt' }))
      jest.spyOn(ObjectUseCases, 'isObjectDeleted').mockResolvedValue(true)

      expect(
        await S3UseCases.objectExists(mockUser, 'my-bucket', 'trashed.txt'),
      ).toBe(false)
    })
  })

  describe('getObjectWriteTime', () => {
    it('returns null when the caller has no such mapping', async () => {
      jest.spyOn(s3ObjectMappingsRepository, 'findByKey').mockResolvedValue(null)

      expect(
        await S3UseCases.getObjectWriteTime(
          mockUser,
          'my-bucket',
          'missing.txt',
        ),
      ).toBeNull()
    })

    it('anchors to the version’s createdAt, not the (bump-prone) updatedAt', async () => {
      // updatedAt is bumped by soft-delete/restore without a new version, so
      // retention must use the version row's immutable createdAt.
      const writtenAt = new Date(1720000000000)
      jest
        .spyOn(s3ObjectMappingsRepository, 'findByKey')
        .mockResolvedValue(mapping({ updatedAt: new Date(1730000000000) }))
      jest.spyOn(ObjectUseCases, 'isObjectDeleted').mockResolvedValue(false)
      jest
        .spyOn(s3ObjectMappingsRepository, 'findVersionByCid')
        .mockResolvedValue({
          bucket: 'my-bucket',
          key: 'file.txt',
          cid: 'cid123',
          md5: null,
          mtime: null,
          metadata: null,
          createdAt: writtenAt,
        })

      expect(
        await S3UseCases.getObjectWriteTime(mockUser, 'my-bucket', 'file.txt'),
      ).toEqual(writtenAt)
    })

    it('falls back to updatedAt when the key has no version row (legacy)', async () => {
      const updatedAt = new Date(1720000000000)
      jest
        .spyOn(s3ObjectMappingsRepository, 'findByKey')
        .mockResolvedValue(mapping({ updatedAt }))
      jest.spyOn(ObjectUseCases, 'isObjectDeleted').mockResolvedValue(false)
      jest
        .spyOn(s3ObjectMappingsRepository, 'findVersionByCid')
        .mockResolvedValue(null)

      expect(
        await S3UseCases.getObjectWriteTime(mockUser, 'my-bucket', 'file.txt'),
      ).toEqual(updatedAt)
    })

    it('returns null when the object was removed by its owner (Trash)', async () => {
      jest
        .spyOn(s3ObjectMappingsRepository, 'findByKey')
        .mockResolvedValue(mapping())
      jest.spyOn(ObjectUseCases, 'isObjectDeleted').mockResolvedValue(true)

      expect(
        await S3UseCases.getObjectWriteTime(mockUser, 'my-bucket', 'file.txt'),
      ).toBeNull()
    })
  })
})
