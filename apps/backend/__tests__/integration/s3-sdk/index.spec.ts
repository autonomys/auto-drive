import { gzipSync, gunzipSync, deflateSync, inflateSync } from 'zlib'
import { createHash, randomBytes } from 'crypto'
import { request } from 'http'
import { dbMigration } from '../../utils/dbMigrate.js'
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CopyObjectCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetBucketVersioningCommand,
  GetObjectCommand,
  GetObjectLockConfigurationCommand,
  GetObjectRetentionCommand,
  HeadObjectCommand,
  ListBucketsCommand,
  ListMultipartUploadsCommand,
  ListObjectsV2Command,
  ListObjectVersionsCommand,
  ListPartsCommand,
  PutObjectCommand,
  S3Client,
  UploadPartCommand,
  UploadPartCopyCommand,
} from '@aws-sdk/client-s3'
import {
  createMockUser,
  mockRabbitPublish,
  unmockMethods,
} from '../../utils/mocks.js'
import { jest } from '@jest/globals'
import {
  AuthLookupError,
  AuthManager,
} from '../../../src/infrastructure/services/auth/index.js'
import { config } from '../../../src/config.js'
import { AccountsUseCases, ObjectUseCases } from '../../../src/core/index.js'
import { getDatabase } from '../../../src/infrastructure/drivers/pg.js'
import { downloadService } from '../../../src/infrastructure/services/download/index.js'
import { InteractionType, ObjectTag } from '@auto-drive/models'

/** Quoted single-object MD5 ETag: `"<32 hex chars>"` */
const MD5_ETAG_RE = /^"[a-f0-9]{32}"$/
/** Composite multipart ETag: `"<32 hex chars>-<N>"` */
const MULTIPART_ETAG_RE = /^"[a-f0-9]{32}-\d+"$/

describe('AWS S3 - SDK', () => {
  let s3Client: S3Client
  const user = createMockUser()
  const BASE_PATH = `http://localhost:${config.express.port}`
  const Bucket = `${BASE_PATH}/s3`

  beforeAll(async () => {
    await dbMigration.up()

    // Mock warnings to clean test logs
    const consoleWarn = global.console.warn
    global.console.warn = () => {}
    // Start the frontend server
    await import('../../../src/app/apis/download.js')
    global.console.warn = consoleWarn
    // Wait for the server to start
    await new Promise((resolve) => setTimeout(resolve, 500))

    mockRabbitPublish()
    // onboard the user
    await AccountsUseCases.getOrCreateAccount(user)

    // mock auth manager returning the mock user
    jest.spyOn(AuthManager, 'getUserFromAccessToken').mockResolvedValue(user)
    jest.spyOn(AuthManager, 'getUserFromPublicId').mockResolvedValue(user)

    s3Client = new S3Client({
      region: 'us-east-1',
      // endpoint is required so that operations with no Bucket param (e.g.
      // ListBuckets) have a base URL to target; bucketEndpoint:true then
      // overrides the endpoint with the Bucket value for per-object operations.
      endpoint: `${BASE_PATH}/s3`,
      credentials: {
        accessKeyId: 'e046e71c8dc3459c8da189e62418203a',
        secretAccessKey: '',
      },
      bucketEndpoint: true,
    })
  })

  afterAll(async () => {
    unmockMethods()
    await dbMigration.down()
  })

  it('should be healthy the server', async () => {
    const response = await fetch(
      `http://localhost:${config.express.port}/health`,
    )
    expect(response.status).toBe(204)
  })

  const Key = 'test.txt'
  const Body = Buffer.from('Hello, world!')

  // Raw-fetch probes need a SigV4-shaped Authorization header; AuthManager is
  // mocked, so only the Credential's shape matters.
  const PROBE_AUTH =
    'AWS4-HMAC-SHA256 Credential=probekey/20200101/us-east-1/s3/aws4_request, SignedHeaders=host, Signature=0'

  it('should upload an object', async () => {
    const command = new PutObjectCommand({
      Bucket,
      Key: 'test.txt',
      Body,
    })
    const result = await s3Client.send(command)
    // ETag must be a quoted MD5 hex digest (standard S3 format)
    expect(result.ETag).toMatch(MD5_ETAG_RE)
  })

  it('should download the object', async () => {
    const command = new GetObjectCommand({
      Bucket,
      Key,
    })

    const result = await s3Client.send(command)

    expect(result.Body).toBeDefined()
    expect(Buffer.from(await result.Body!.transformToByteArray())).toEqual(Body)
  }, 15_000)

  it('should be able download first 10 bytes of the object', async () => {
    const command = new GetObjectCommand({
      Bucket,
      Key,
      Range: 'bytes=0-9',
    })

    const result = await s3Client.send(command)

    expect(result.Body).toBeDefined()
    expect(result.ContentRange).toBe('bytes 0-9/13')
    const body = await result.Body!.transformToByteArray()
    expect(body.length).toBe(10)
    expect(body).toMatchObject(Body.subarray(0, 10).buffer)
  })

  const SecondKey = 'test2.txt'
  const SecondBody = Buffer.from('Hello, world!')

  it('should be able to upload an object with multipart upload', async () => {
    const createCommand = new CreateMultipartUploadCommand({
      Bucket,
      Key: SecondKey,
    })

    const result = await s3Client.send(createCommand)
    expect(result).toMatchObject({
      UploadId: expect.any(String),
    })

    const uploadId = result.UploadId!

    const uploadPartCommand = new UploadPartCommand({
      Bucket,
      Key: SecondKey,
      UploadId: uploadId,
      PartNumber: 1,
      Body: SecondBody,
    })

    const partUploadResult = await s3Client.send(uploadPartCommand)
    // Part ETag must be a quoted MD5
    expect(partUploadResult.ETag).toMatch(MD5_ETAG_RE)

    const completeCommand = new CompleteMultipartUploadCommand({
      Bucket,
      Key: SecondKey,
      UploadId: uploadId,
      MultipartUpload: {
        Parts: [
          {
            ETag: partUploadResult.ETag!,
            PartNumber: 1,
          },
        ],
      },
    })

    const completeResult = await s3Client.send(completeCommand)
    // Single-part multipart ETag: "<md5>-1"
    expect(completeResult.ETag).toMatch(MULTIPART_ETAG_RE)
  })

  it('should be able to download the object', async () => {
    const command = new GetObjectCommand({
      Bucket,
      Key: SecondKey,
    })

    const result = await s3Client.send(command)

    expect(result.Body).toBeDefined()
    expect(Buffer.from(await result.Body!.transformToByteArray())).toEqual(
      SecondBody,
    )
  })

  // S3 allows parts to arrive in any order; PartNumber identifies position,
  // not arrival order.
  describe('Out-of-order multipart upload', () => {
    const OutOfOrderKey = 'multipart-out-of-order.bin'
    const PART_SIZE = 16 * 1024
    // Distinct content per part so misordered assembly is detectable.
    const PartA = Buffer.alloc(PART_SIZE, 'A')
    const PartB = Buffer.alloc(PART_SIZE, 'B')
    const PartC = Buffer.alloc(PART_SIZE, 'C')
    const ExpectedBody = Buffer.concat([PartA, PartB, PartC])

    it('uploaded as [2,1,3] and completed as [3,1,2] should assemble to A‖B‖C', async () => {
      const create = await s3Client.send(
        new CreateMultipartUploadCommand({ Bucket, Key: OutOfOrderKey }),
      )
      const uploadId = create.UploadId!

      // Upload parts in non-monotonic arrival order: 2, then 1, then 3.
      const upPart = (partNumber: number, body: Buffer) =>
        s3Client.send(
          new UploadPartCommand({
            Bucket,
            Key: OutOfOrderKey,
            UploadId: uploadId,
            PartNumber: partNumber,
            Body: body,
          }),
        )
      const e2 = await upPart(2, PartB)
      const e1 = await upPart(1, PartA)
      const e3 = await upPart(3, PartC)

      expect(e1.ETag).toMatch(MD5_ETAG_RE)
      expect(e2.ETag).toMatch(MD5_ETAG_RE)
      expect(e3.ETag).toMatch(MD5_ETAG_RE)

      // Complete with parts listed in yet another order (3, 1, 2).  The
      // server must sort by PartNumber regardless of either arrival order
      // or completion-list order.
      const complete = await s3Client.send(
        new CompleteMultipartUploadCommand({
          Bucket,
          Key: OutOfOrderKey,
          UploadId: uploadId,
          MultipartUpload: {
            Parts: [
              { ETag: e3.ETag!, PartNumber: 3 },
              { ETag: e1.ETag!, PartNumber: 1 },
              { ETag: e2.ETag!, PartNumber: 2 },
            ],
          },
        }),
      )
      expect(complete.ETag).toMatch(MULTIPART_ETAG_RE)

      // Download and verify the assembled body is A‖B‖C in PartNumber
      // order, not arrival or completion-list order.
      const downloaded = await s3Client.send(
        new GetObjectCommand({ Bucket, Key: OutOfOrderKey }),
      )
      const body = Buffer.from(
        await downloaded.Body!.transformToByteArray(),
      )
      expect(body.length).toBe(ExpectedBody.length)
      expect(body).toEqual(ExpectedBody)
    }, 30_000)

    // A gap (parts 1 and 3, no 2) must not finalise: part 3's bytes are
    // counted in the size but never reach the IPLD tree.
    it('completion should refuse when there is a gap in the parts sequence', async () => {
      const KeyGap = 'multipart-with-gap.bin'
      const create = await s3Client.send(
        new CreateMultipartUploadCommand({ Bucket, Key: KeyGap }),
      )
      const uploadId = create.UploadId!

      const e1 = await s3Client.send(
        new UploadPartCommand({
          Bucket,
          Key: KeyGap,
          UploadId: uploadId,
          PartNumber: 1,
          Body: PartA,
        }),
      )
      // Skip PartNumber 2; upload PartNumber 3 directly.
      const e3 = await s3Client.send(
        new UploadPartCommand({
          Bucket,
          Key: KeyGap,
          UploadId: uploadId,
          PartNumber: 3,
          Body: PartC,
        }),
      )

      // Both per-part requests succeed (parts are stored).  Completion is
      // where the gap surfaces.
      await expect(
        s3Client.send(
          new CompleteMultipartUploadCommand({
            Bucket,
            Key: KeyGap,
            UploadId: uploadId,
            MultipartUpload: {
              Parts: [
                { ETag: e1.ETag!, PartNumber: 1 },
                { ETag: e3.ETag!, PartNumber: 3 },
              ],
            },
          }),
        ),
      ).rejects.toMatchObject({
        $metadata: { httpStatusCode: 400 },
      })
    }, 30_000)

    // S3 allows re-uploading a PartNumber; an identical retry must succeed.
    it('should accept a part retry with the same PartNumber', async () => {
      const KeyRetry = 'multipart-retry.bin'
      const create = await s3Client.send(
        new CreateMultipartUploadCommand({ Bucket, Key: KeyRetry }),
      )
      const uploadId = create.UploadId!

      const upload = (body: Buffer) =>
        s3Client.send(
          new UploadPartCommand({
            Bucket,
            Key: KeyRetry,
            UploadId: uploadId,
            PartNumber: 1,
            Body: body,
          }),
        )

      const firstAttempt = await upload(PartA)
      expect(firstAttempt.ETag).toMatch(MD5_ETAG_RE)

      const retry = await upload(PartA)
      expect(retry.ETag).toMatch(MD5_ETAG_RE)
      expect(retry.ETag).toBe(firstAttempt.ETag)

      const complete = await s3Client.send(
        new CompleteMultipartUploadCommand({
          Bucket,
          Key: KeyRetry,
          UploadId: uploadId,
          MultipartUpload: {
            Parts: [{ ETag: retry.ETag!, PartNumber: 1 }],
          },
        }),
      )
      expect(complete.ETag).toMatch(MULTIPART_ETAG_RE)

      const downloaded = await s3Client.send(
        new GetObjectCommand({ Bucket, Key: KeyRetry }),
      )
      const body = Buffer.from(
        await downloaded.Body!.transformToByteArray(),
      )
      expect(body).toEqual(PartA)
    }, 30_000)

    // A processed part is already in the IPLD tree and cannot be replaced, so a
    // retry with different bytes is rejected rather than left inconsistent.
    it('should reject a divergent retry of an already-processed part', async () => {
      const KeyDiverge = 'multipart-divergent-retry.bin'
      const create = await s3Client.send(
        new CreateMultipartUploadCommand({ Bucket, Key: KeyDiverge }),
      )
      const uploadId = create.UploadId!

      // PartNumber 1 arrives in order and is processed immediately.
      const first = await s3Client.send(
        new UploadPartCommand({
          Bucket,
          Key: KeyDiverge,
          UploadId: uploadId,
          PartNumber: 1,
          Body: PartA,
        }),
      )
      expect(first.ETag).toMatch(MD5_ETAG_RE)

      // Re-upload PartNumber 1 with *different* bytes — must be rejected.
      await expect(
        s3Client.send(
          new UploadPartCommand({
            Bucket,
            Key: KeyDiverge,
            UploadId: uploadId,
            PartNumber: 1,
            Body: PartB,
          }),
        ),
      ).rejects.toMatchObject({
        $metadata: { httpStatusCode: 400 },
      })
    }, 30_000)

    // Concurrent uploads of the same part_index must converge to a single
    // processed chunk. Identical bytes keep the assertion deterministic.
    it('concurrent identical uploads of the same part should not corrupt', async () => {
      const KeySameIdx = 'multipart-same-index-concurrent.bin'
      const create = await s3Client.send(
        new CreateMultipartUploadCommand({ Bucket, Key: KeySameIdx }),
      )
      const uploadId = create.UploadId!

      const upPart1 = () =>
        s3Client.send(
          new UploadPartCommand({
            Bucket,
            Key: KeySameIdx,
            UploadId: uploadId,
            PartNumber: 1,
            Body: PartA,
          }),
        )

      const [r1, r2] = await Promise.all([upPart1(), upPart1()])
      expect(r1.ETag).toMatch(MD5_ETAG_RE)
      expect(r2.ETag).toMatch(MD5_ETAG_RE)
      expect(r1.ETag).toBe(r2.ETag)

      const complete = await s3Client.send(
        new CompleteMultipartUploadCommand({
          Bucket,
          Key: KeySameIdx,
          UploadId: uploadId,
          MultipartUpload: { Parts: [{ ETag: r1.ETag!, PartNumber: 1 }] },
        }),
      )
      expect(complete.ETag).toMatch(MULTIPART_ETAG_RE)

      const downloaded = await s3Client.send(
        new GetObjectCommand({ Bucket, Key: KeySameIdx }),
      )
      const body = Buffer.from(await downloaded.Body!.transformToByteArray())
      expect(body).toEqual(PartA)
    }, 30_000)

    // Distinct parts uploaded in parallel must still assemble in PartNumber
    // order. Best-effort: timing-dependent, so it catches a missing lock only
    // stochastically.
    it('concurrent uploadParts should still assemble correctly', async () => {
      const KeyConc = 'multipart-concurrent.bin'
      const create = await s3Client.send(
        new CreateMultipartUploadCommand({ Bucket, Key: KeyConc }),
      )
      const uploadId = create.UploadId!

      const upPart = (partNumber: number, body: Buffer) =>
        s3Client.send(
          new UploadPartCommand({
            Bucket,
            Key: KeyConc,
            UploadId: uploadId,
            PartNumber: partNumber,
            Body: body,
          }),
        )

      const [e1, e2, e3] = await Promise.all([
        upPart(1, PartA),
        upPart(2, PartB),
        upPart(3, PartC),
      ])
      expect(e1.ETag).toMatch(MD5_ETAG_RE)
      expect(e2.ETag).toMatch(MD5_ETAG_RE)
      expect(e3.ETag).toMatch(MD5_ETAG_RE)

      const complete = await s3Client.send(
        new CompleteMultipartUploadCommand({
          Bucket,
          Key: KeyConc,
          UploadId: uploadId,
          MultipartUpload: {
            Parts: [
              { ETag: e1.ETag!, PartNumber: 1 },
              { ETag: e2.ETag!, PartNumber: 2 },
              { ETag: e3.ETag!, PartNumber: 3 },
            ],
          },
        }),
      )
      expect(complete.ETag).toMatch(MULTIPART_ETAG_RE)

      const downloaded = await s3Client.send(
        new GetObjectCommand({ Bucket, Key: KeyConc }),
      )
      const body = Buffer.from(
        await downloaded.Body!.transformToByteArray(),
      )
      expect(body.length).toBe(ExpectedBody.length)
      expect(body).toEqual(ExpectedBody)
    }, 30_000)
  })

  // Bucket-prefixed key: first segment becomes the bucket name
  describe('Bucket-prefixed keys', () => {
    const BucketedKey = 'my-archive/report.txt'
    const BucketedBody = Buffer.from('Archived content')

    it('should upload an object with a bucket-prefixed key', async () => {
      const command = new PutObjectCommand({
        Bucket,
        Key: BucketedKey,
        Body: BucketedBody,
      })
      const result = await s3Client.send(command)
      expect(result).toMatchObject({ ETag: expect.any(String) })
    })

    it('should download a bucket-prefixed object', async () => {
      const command = new GetObjectCommand({ Bucket, Key: BucketedKey })
      const result = await s3Client.send(command)
      expect(result.Body).toBeDefined()
      expect(Buffer.from(await result.Body!.transformToByteArray())).toEqual(
        BucketedBody,
      )
    }, 15_000)

    it('should upload objects into a second bucket', async () => {
      const command = new PutObjectCommand({
        Bucket,
        Key: 'another-bucket/file.txt',
        Body: Buffer.from('Another bucket'),
      })
      const result = await s3Client.send(command)
      expect(result).toMatchObject({ ETag: expect.any(String) })
    })
  })

  // ── Decision lock: bucket-level ops fold into default-bucket object ops ─────
  // A true S3 CreateBucket/DeleteBucket/HeadBucket targets a bare `/{bucket}`
  // with no object key. Because the first path segment is folded into the
  // bucket name (parseBucketAndKey), such a request is indistinguishable from a
  // flat, default-bucket object op — the semantics the bucket-support migration
  // and legacy flat keys rely on. Bucket endpoints are therefore left
  // unimplemented, and clients must set `no_check_bucket = true` so they never
  // emit CreateBucket/HeadBucket. These tests lock
  // that decision: a bare, slash-less PUT/HEAD/DELETE is handled as a
  // default-bucket object op, so adopting a "no-slash = bucket op" rule later is
  // a conscious, test-breaking change rather than a silent regression.
  describe('Bucket-level ops fold into default-bucket object ops', () => {
    const S3_BASE = `${BASE_PATH}/s3`
    // Mirrors the raw-HTTP auth pattern above: handleS3Auth only needs a
    // `Credential=<alphanumeric>/` and AuthManager is mocked to return `user`.
    const AUTH =
      'AWS4-HMAC-SHA256 Credential=buckettestkey/20200101/us-east-1/s3/aws4_request, SignedHeaders=host, Signature=deadbeef'
    const raw = (method: string, path: string, body?: Uint8Array) =>
      fetch(`${S3_BASE}${path}`, {
        method,
        headers: { Authorization: AUTH },
        body: body as unknown as BodyInit | undefined,
      })

    it('PUT of a bare, slash-less name stores a default-bucket object (not CreateBucket)', async () => {
      const body = Buffer.from('looks like a bucket, stored as an object')
      const put = await raw('PUT', '/looks-like-a-bucket', body)
      expect(put.status).toBe(200)
      expect(put.headers.get('etag')).toMatch(MD5_ETAG_RE)

      // Retrievable as the object 'looks-like-a-bucket' in the default bucket —
      // proof the PUT was an object write, not a no-op bucket creation.
      const get = await raw('GET', '/looks-like-a-bucket')
      expect(get.status).toBe(200)
      expect(Buffer.from(await get.arrayBuffer())).toEqual(body)
    }, 15_000)

    it('HEAD of a bare, slash-less name returns default-bucket object metadata (200), not HeadBucket', async () => {
      // A missing-name HEAD would 404 either way — HeadObject (NoSuchKey) and
      // HeadBucket (NoSuchBucket) both return 404 — so that alone locks
      // nothing. Instead seed a bare object and HEAD the same bare path:
      // HeadObject answers 200 with the object's Content-Length and MD5 ETag,
      // whereas HeadBucket returns neither, so a future "no-slash = bucket op"
      // rule would break these assertions.
      const body = Buffer.from('bare-head-target')
      expect((await raw('PUT', '/bare-head-target', body)).status).toBe(200)

      const head = await raw('HEAD', '/bare-head-target')
      expect(head.status).toBe(200)
      expect(head.headers.get('content-length')).toBe(String(body.length))
      expect(head.headers.get('etag')).toMatch(MD5_ETAG_RE)
    }, 15_000)

    it('DELETE of a bare, slash-less name is DeleteObject (soft-delete, 204), not DeleteBucket', async () => {
      // Seed a bare object, then DELETE the same bare path. DeleteObject
      // soft-deletes it and answers 204 (idempotent), after which a GET 404s —
      // proof the object, not a bucket, was the target. A DeleteBucket would
      // instead 404 (NoSuchBucket) on this never-created bucket and leave the
      // object reachable, so a future "no-slash = bucket op" rule would break
      // these assertions.
      const body = Buffer.from('bare-delete-target')
      expect((await raw('PUT', '/bare-delete-target', body)).status).toBe(200)

      const del = await raw('DELETE', '/bare-delete-target')
      expect(del.status).toBe(204)

      expect((await raw('GET', '/bare-delete-target')).status).toBe(404)
    }, 15_000)
  })

  describe('ListBuckets', () => {
    it('should list all buckets', async () => {
      const command = new ListBucketsCommand({})
      const result = await s3Client.send(command)

      expect(result.Buckets).toBeDefined()
      expect(result.Buckets!.length).toBeGreaterThan(0)

      const bucketNames = result.Buckets!.map((b) => b.Name)
      // Flat keys land in 'default'; bucket-prefixed keys create named buckets
      expect(bucketNames).toContain('default')
      expect(bucketNames).toContain('my-archive')
      expect(bucketNames).toContain('another-bucket')
    })

    it('each bucket should have a creation date', async () => {
      const command = new ListBucketsCommand({})
      const result = await s3Client.send(command)
      for (const bucket of result.Buckets!) {
        expect(bucket.CreationDate).toBeInstanceOf(Date)
      }
    })
  })

  describe('ListObjectsV2', () => {
    // With bucketEndpoint:true, use the full URL as Bucket so the SDK sends
    // GET /list-test/?list-type=2 to our router.
    const ListBucket = `${BASE_PATH}/s3/list-test`

    beforeAll(async () => {
      // Populate the 'list-test' bucket with a mix of flat and nested keys.
      const uploads = [
        { Key: 'list-test/a.txt', Body: Buffer.from('aaa') },
        { Key: 'list-test/b.txt', Body: Buffer.from('bbb') },
        { Key: 'list-test/subdir/c.txt', Body: Buffer.from('ccc') },
        { Key: 'list-test/subdir/d.txt', Body: Buffer.from('ddd') },
        { Key: 'list-test/other/e.txt', Body: Buffer.from('eee') },
      ]
      for (const u of uploads) {
        await s3Client.send(new PutObjectCommand({ Bucket, ...u }))
      }
    })

    it('should list all objects in a bucket', async () => {
      const result = await s3Client.send(
        new ListObjectsV2Command({ Bucket: ListBucket }),
      )
      expect(result.KeyCount).toBe(5)
      expect(result.IsTruncated).toBe(false)
      const keys = result.Contents!.map((c) => c.Key)
      expect(keys).toContain('a.txt')
      expect(keys).toContain('b.txt')
      expect(keys).toContain('subdir/c.txt')
      expect(keys).toContain('subdir/d.txt')
      expect(keys).toContain('other/e.txt')
    })

    it('should include Size and LastModified for each object', async () => {
      const result = await s3Client.send(
        new ListObjectsV2Command({ Bucket: ListBucket }),
      )
      for (const obj of result.Contents!) {
        expect(typeof obj.Size).toBe('number')
        expect(obj.LastModified).toBeInstanceOf(Date)
      }
    })

    it('should return the MD5 ETag (not the CID), matching HeadObject', async () => {
      // Regression: the listing previously returned the CID as the ETag, so
      // checksum-verifying clients (rclone, AWS CLI) could not validate against
      // a listing. Every listed ETag must be a quoted 32-hex MD5 (a CID would
      // not match), and must equal the ETag HeadObject returns for that object.
      const list = await s3Client.send(
        new ListObjectsV2Command({ Bucket: ListBucket }),
      )
      const entry = list.Contents!.find((c) => c.Key === 'a.txt')
      expect(entry).toBeDefined()
      expect(entry!.ETag).toMatch(MD5_ETAG_RE)

      const head = await s3Client.send(
        new HeadObjectCommand({ Bucket, Key: 'list-test/a.txt' }),
      )
      expect(entry!.ETag).toBe(head.ETag)
    })

    it('should filter by prefix', async () => {
      const result = await s3Client.send(
        new ListObjectsV2Command({ Bucket: ListBucket, Prefix: 'subdir/' }),
      )
      expect(result.KeyCount).toBe(2)
      const keys = result.Contents!.map((c) => c.Key)
      expect(keys).toEqual(['subdir/c.txt', 'subdir/d.txt'])
    })

    it('should fold keys at delimiter into CommonPrefixes', async () => {
      const result = await s3Client.send(
        new ListObjectsV2Command({ Bucket: ListBucket, Delimiter: '/' }),
      )
      // 2 flat objects + 2 virtual subdirectories = 4 entries
      expect(result.KeyCount).toBe(4)
      expect(result.IsTruncated).toBe(false)

      const keys = result.Contents!.map((c) => c.Key)
      expect(keys).toEqual(['a.txt', 'b.txt'])

      const prefixes = result.CommonPrefixes!.map((p) => p.Prefix)
      expect(prefixes).toEqual(['other/', 'subdir/'])
    })

    it('should list a virtual subdirectory with prefix + delimiter', async () => {
      const result = await s3Client.send(
        new ListObjectsV2Command({
          Bucket: ListBucket,
          Prefix: 'subdir/',
          Delimiter: '/',
        }),
      )
      expect(result.KeyCount).toBe(2)
      const keys = result.Contents!.map((c) => c.Key)
      expect(keys).toEqual(['subdir/c.txt', 'subdir/d.txt'])
      expect(result.CommonPrefixes ?? []).toHaveLength(0)
    })

    it('should paginate with MaxKeys', async () => {
      // First page: 2 entries
      const page1 = await s3Client.send(
        new ListObjectsV2Command({ Bucket: ListBucket, MaxKeys: 2 }),
      )
      expect(page1.KeyCount).toBe(2)
      expect(page1.IsTruncated).toBe(true)
      expect(page1.NextContinuationToken).toBeDefined()

      // Second page: next 2 entries
      const page2 = await s3Client.send(
        new ListObjectsV2Command({
          Bucket: ListBucket,
          MaxKeys: 2,
          ContinuationToken: page1.NextContinuationToken,
        }),
      )
      expect(page2.KeyCount).toBe(2)
      expect(page2.IsTruncated).toBe(true)

      // Third page: last 1 entry
      const page3 = await s3Client.send(
        new ListObjectsV2Command({
          Bucket: ListBucket,
          MaxKeys: 2,
          ContinuationToken: page2.NextContinuationToken,
        }),
      )
      expect(page3.KeyCount).toBe(1)
      expect(page3.IsTruncated).toBe(false)

      // All pages together account for all 5 objects with no duplicates
      const allKeys = [
        ...(page1.Contents ?? []),
        ...(page2.Contents ?? []),
        ...(page3.Contents ?? []),
      ].map((c) => c.Key)
      expect(new Set(allKeys).size).toBe(5)
    })

    it('should return empty result for prefix with no matches', async () => {
      const result = await s3Client.send(
        new ListObjectsV2Command({ Bucket: ListBucket, Prefix: 'nonexistent/' }),
      )
      expect(result.KeyCount).toBe(0)
      expect(result.Contents ?? []).toHaveLength(0)
      expect(result.IsTruncated).toBe(false)
    })

    describe('max-keys', () => {
      const LISTINGS = [
        { op: 'ListObjectsV2', query: 'list-type=2' },
        { op: 'ListObjectVersions', query: 'versions' },
      ]

      it('ListObjectsV2 with MaxKeys 0 lists nothing and is not truncated', async () => {
        const result = await s3Client.send(
          new ListObjectsV2Command({ Bucket: ListBucket, MaxKeys: 0 }),
        )
        expect(result.MaxKeys).toBe(0)
        expect(result.KeyCount).toBe(0)
        expect(result.Contents ?? []).toHaveLength(0)
        expect(result.IsTruncated).toBe(false)
        expect(result.NextContinuationToken).toBeUndefined()
      })

      it('ListObjectVersions with MaxKeys 0 lists nothing and is not truncated', async () => {
        const result = await s3Client.send(
          new ListObjectVersionsCommand({ Bucket: ListBucket, MaxKeys: 0 }),
        )
        expect(result.MaxKeys).toBe(0)
        expect(result.Versions ?? []).toHaveLength(0)
        expect(result.IsTruncated).toBe(false)
        expect(result.NextKeyMarker).toBeUndefined()
      })

      it.each(LISTINGS)(
        '$op reads an empty max-keys as omitted',
        async ({ query }) => {
          const res = await fetch(`${ListBucket}?${query}&max-keys=`, {
            headers: { Authorization: PROBE_AUTH },
          })
          expect(res.status).toBe(200)
          const body = await res.text()
          expect(body).toContain('<MaxKeys>1000</MaxKeys>')
          expect(body).toContain('<Key>a.txt</Key>')
        },
      )

      it.each(LISTINGS)(
        '$op answers 400 InvalidArgument for a negative max-keys',
        async ({ query }) => {
          const res = await fetch(`${ListBucket}?${query}&max-keys=-1`, {
            headers: { Authorization: PROBE_AUTH },
          })
          expect(res.status).toBe(400)
          const body = await res.text()
          expect(body).toContain('<Code>InvalidArgument</Code>')
          expect(body).toContain('<ArgumentName>max-keys</ArgumentName>')
          expect(body).toContain('<ArgumentValue>-1</ArgumentValue>')
        },
      )

      // As on S3: an unencoded '+' is a space, a repeated max-keys counts by
      // its first value, and max-keys[a] is a different parameter.
      it.each([
        { value: '+5', argumentValue: ' 5' },
        { value: 'abc&max-keys=10', argumentValue: 'abc' },
      ])(
        'ListObjectsV2 answers 400 for max-keys=$value, echoing "$argumentValue"',
        async ({ value, argumentValue }) => {
          const res = await fetch(
            `${ListBucket}?list-type=2&max-keys=${value}`,
            { headers: { Authorization: PROBE_AUTH } },
          )
          expect(res.status).toBe(400)
          expect(await res.text()).toContain(
            `<ArgumentValue>${argumentValue}</ArgumentValue>`,
          )
        },
      )

      it('ListObjectsV2 ignores a bracketed max-keys', async () => {
        const res = await fetch(`${ListBucket}?list-type=2&max-keys[a]=1`, {
          headers: { Authorization: PROBE_AUTH },
        })
        expect(res.status).toBe(200)
        expect(await res.text()).toContain('<MaxKeys>1000</MaxKeys>')
      })
    })

    it('reads a repeated prefix by its first value', async () => {
      const res = await fetch(
        `${ListBucket}?list-type=2&prefix=subdir/&prefix=other/`,
        { headers: { Authorization: PROBE_AUTH } },
      )
      expect(res.status).toBe(200)
      const body = await res.text()
      expect(body).toContain('<Prefix>subdir/</Prefix>')
      expect(body).toContain('<Key>subdir/c.txt</Key>')
      expect(body).not.toContain('other/')
    })

    it('answers 400 InvalidArgument for a continuation token it did not issue', async () => {
      const res = await fetch(
        `${ListBucket}?list-type=2&continuation-token=a.txt`,
        { headers: { Authorization: PROBE_AUTH } },
      )
      expect(res.status).toBe(400)
      expect(await res.text()).toContain(
        '<ArgumentName>continuation-token</ArgumentName>',
      )
    })
  })

  // DeleteObject soft-deletes the (bucket, key) mapping: the S3 name is hidden
  // but the underlying content is never removed from the DSN. This is what makes
  // rclone delete/move/sync work while preserving permanence.
  describe('DeleteObject (soft delete)', () => {
    const DelListBucket = `${BASE_PATH}/s3/del-test`

    it('returns 204 and the object is then hidden from GET, HEAD and listings', async () => {
      const Del = 'del-test/gone.txt'
      await s3Client.send(
        new PutObjectCommand({ Bucket, Key: Del, Body: Buffer.from('bye') }),
      )
      // Present before deletion.
      await expect(
        s3Client.send(new HeadObjectCommand({ Bucket, Key: Del })),
      ).resolves.toBeDefined()

      const del = await s3Client.send(
        new DeleteObjectCommand({ Bucket, Key: Del }),
      )
      expect(del.$metadata.httpStatusCode).toBe(204)

      await expect(
        s3Client.send(new GetObjectCommand({ Bucket, Key: Del })),
      ).rejects.toMatchObject({ $metadata: { httpStatusCode: 404 } })
      await expect(
        s3Client.send(new HeadObjectCommand({ Bucket, Key: Del })),
      ).rejects.toMatchObject({ $metadata: { httpStatusCode: 404 } })

      const list = await s3Client.send(
        new ListObjectsV2Command({ Bucket: DelListBucket }),
      )
      expect((list.Contents ?? []).some((o) => o.Key === 'gone.txt')).toBe(false)
    })

    it('deleting a missing key succeeds (idempotent)', async () => {
      const del = await s3Client.send(
        new DeleteObjectCommand({ Bucket, Key: 'del-test/never-existed.txt' }),
      )
      expect(del.$metadata.httpStatusCode).toBe(204)
    })

    it('re-uploading a deleted key resurrects it with the new content', async () => {
      const Res = 'del-test/resurrect.txt'
      await s3Client.send(
        new PutObjectCommand({ Bucket, Key: Res, Body: Buffer.from('v1') }),
      )
      await s3Client.send(new DeleteObjectCommand({ Bucket, Key: Res }))
      await expect(
        s3Client.send(new GetObjectCommand({ Bucket, Key: Res })),
      ).rejects.toMatchObject({ $metadata: { httpStatusCode: 404 } })

      // PUT to the same key after DELETE re-creates the object.
      await s3Client.send(
        new PutObjectCommand({ Bucket, Key: Res, Body: Buffer.from('v2') }),
      )
      const got = await s3Client.send(
        new GetObjectCommand({ Bucket, Key: Res }),
      )
      expect(Buffer.from(await got.Body!.transformToByteArray()).toString()).toBe(
        'v2',
      )
    })
  })

  // Server-side copy is a content-addressed remap (destination key -> same CID),
  // so it needs no data transfer. rclone implements Move as Copy + Delete, so
  // these two together give move/rename.
  describe('CopyObject and Move', () => {
    it('server-side copies an object to a new key', async () => {
      const Src = 'copy-test/src.txt'
      const Dst = 'copy-test/dst.txt'
      const Content = Buffer.from('copy me')
      const put = await s3Client.send(
        new PutObjectCommand({ Bucket, Key: Src, Body: Content }),
      )

      const copy = await s3Client.send(
        new CopyObjectCommand({ Bucket, Key: Dst, CopySource: Src }),
      )
      expect(copy.$metadata.httpStatusCode).toBe(200)

      // Destination is readable and byte-identical to the source.
      const got = await s3Client.send(
        new GetObjectCommand({ Bucket, Key: Dst }),
      )
      expect(Buffer.from(await got.Body!.transformToByteArray())).toEqual(
        Content,
      )
      // Same content => same MD5 ETag as the source.
      expect(got.ETag).toBe(put.ETag)
      // Source is untouched.
      await expect(
        s3Client.send(new HeadObjectCommand({ Bucket, Key: Src })),
      ).resolves.toBeDefined()
    })

    it('move (copy + delete source) leaves only the destination', async () => {
      const Src = 'copy-test/move-src.txt'
      const Dst = 'copy-test/move-dst.txt'
      const Content = Buffer.from('move me')
      await s3Client.send(
        new PutObjectCommand({ Bucket, Key: Src, Body: Content }),
      )

      // rclone move = server-side copy then delete-source.
      await s3Client.send(
        new CopyObjectCommand({ Bucket, Key: Dst, CopySource: Src }),
      )
      await s3Client.send(new DeleteObjectCommand({ Bucket, Key: Src }))

      // Source gone, destination intact — deleting the source did NOT hide the
      // destination even though both point at the same CID.
      await expect(
        s3Client.send(new GetObjectCommand({ Bucket, Key: Src })),
      ).rejects.toMatchObject({ $metadata: { httpStatusCode: 404 } })
      const got = await s3Client.send(
        new GetObjectCommand({ Bucket, Key: Dst }),
      )
      expect(Buffer.from(await got.Body!.transformToByteArray())).toEqual(
        Content,
      )
    })

    it('returns 404 NoSuchKey when the copy source does not exist', async () => {
      await expect(
        s3Client.send(
          new CopyObjectCommand({
            Bucket,
            Key: 'copy-test/dst2.txt',
            CopySource: 'copy-test/does-not-exist.txt',
          }),
        ),
      ).rejects.toMatchObject({ $metadata: { httpStatusCode: 404 } })
    })
  })

  describe('AbortMultipartUpload', () => {
    it('aborts an in-progress upload; completing it afterwards fails', async () => {
      const AbortKey = 'abort-me.bin'
      const created = await s3Client.send(
        new CreateMultipartUploadCommand({ Bucket, Key: AbortKey }),
      )
      const UploadId = created.UploadId!

      const part = await s3Client.send(
        new UploadPartCommand({
          Bucket,
          Key: AbortKey,
          UploadId,
          PartNumber: 1,
          Body: Buffer.alloc(16 * 1024, 'x'),
        }),
      )

      const abort = await s3Client.send(
        new AbortMultipartUploadCommand({ Bucket, Key: AbortKey, UploadId }),
      )
      expect(abort.$metadata.httpStatusCode).toBe(204)

      // The aborted upload no longer exists — uploading parts or completing it
      // must return 404 NoSuchUpload (not 500 InternalError).
      await expect(
        s3Client.send(
          new UploadPartCommand({
            Bucket,
            Key: AbortKey,
            UploadId,
            PartNumber: 2,
            Body: Buffer.alloc(16 * 1024, 'y'),
          }),
        ),
      ).rejects.toMatchObject({
        name: 'NoSuchUpload',
        $metadata: { httpStatusCode: 404 },
      })

      await expect(
        s3Client.send(
          new CompleteMultipartUploadCommand({
            Bucket,
            Key: AbortKey,
            UploadId,
            MultipartUpload: {
              Parts: [{ ETag: part.ETag!, PartNumber: 1 }],
            },
          }),
        ),
      ).rejects.toMatchObject({
        name: 'NoSuchUpload',
        $metadata: { httpStatusCode: 404 },
      })

      // And the object was never created.
      await expect(
        s3Client.send(new HeadObjectCommand({ Bucket, Key: AbortKey })),
      ).rejects.toMatchObject({ $metadata: { httpStatusCode: 404 } })
    })

    it('UploadPart and CompleteMultipartUpload return 404 NoSuchUpload for an unknown UploadId', async () => {
      const UnknownKey = 'unknown-multipart.bin'
      const unknownUploadId = '00000000-0000-0000-0000-000000000000'

      await expect(
        s3Client.send(
          new UploadPartCommand({
            Bucket,
            Key: UnknownKey,
            UploadId: unknownUploadId,
            PartNumber: 1,
            Body: Buffer.from('chunk'),
          }),
        ),
      ).rejects.toMatchObject({
        name: 'NoSuchUpload',
        $metadata: { httpStatusCode: 404 },
      })

      await expect(
        s3Client.send(
          new CompleteMultipartUploadCommand({
            Bucket,
            Key: UnknownKey,
            UploadId: unknownUploadId,
            MultipartUpload: {
              Parts: [
                { ETag: '"d41d8cd98f00b204e9800998ecf8427e"', PartNumber: 1 },
              ],
            },
          }),
        ),
      ).rejects.toMatchObject({
        name: 'NoSuchUpload',
        $metadata: { httpStatusCode: 404 },
      })
    })

    // S3 clients issue Abort after a successful Complete on retry/cleanup. That
    // must NOT tear down the just-completed object (whose nodes may still be
    // migrating) — per the S3 spec it returns NoSuchUpload, and the object stays.
    it('aborting an already-completed upload returns 404 and leaves the object intact', async () => {
      const Key2 = 'abort-after-complete.bin'
      const created = await s3Client.send(
        new CreateMultipartUploadCommand({ Bucket, Key: Key2 }),
      )
      const UploadId = created.UploadId!
      const part = await s3Client.send(
        new UploadPartCommand({
          Bucket,
          Key: Key2,
          UploadId,
          PartNumber: 1,
          Body: Buffer.alloc(16 * 1024, 'y'),
        }),
      )
      await s3Client.send(
        new CompleteMultipartUploadCommand({
          Bucket,
          Key: Key2,
          UploadId,
          MultipartUpload: { Parts: [{ ETag: part.ETag!, PartNumber: 1 }] },
        }),
      )

      // Abort after Complete → NoSuchUpload (404), not a teardown.
      await expect(
        s3Client.send(
          new AbortMultipartUploadCommand({ Bucket, Key: Key2, UploadId }),
        ),
      ).rejects.toMatchObject({ $metadata: { httpStatusCode: 404 } })

      // So is UploadPart, whether or not migration has removed the upload yet.
      await expect(
        s3Client.send(
          new UploadPartCommand({
            Bucket,
            Key: Key2,
            UploadId,
            PartNumber: 2,
            Body: Buffer.alloc(16 * 1024, 'z'),
          }),
        ),
      ).rejects.toMatchObject({
        name: 'NoSuchUpload',
        $metadata: { httpStatusCode: 404 },
      })

      // The completed object is still there.
      await expect(
        s3Client.send(new HeadObjectCommand({ Bucket, Key: Key2 })),
      ).resolves.toBeDefined()
    })
  })

  // rclone stores the source file's modification time in x-amz-meta-mtime (a
  // float unix-seconds string) and reads it back via HEAD; SetModTime is a
  // server-side copy of the object onto itself with metadata REPLACE.
  describe('Modification time (x-amz-meta-mtime)', () => {
    it('round-trips the mtime metadata through PutObject and HeadObject', async () => {
      const MtimeKey = 'mtime-test/file.txt'
      const Mtime = '1620000000.123456789'
      await s3Client.send(
        new PutObjectCommand({
          Bucket,
          Key: MtimeKey,
          Body: Buffer.from('with mtime'),
          Metadata: { mtime: Mtime },
        }),
      )

      const head = await s3Client.send(
        new HeadObjectCommand({ Bucket, Key: MtimeKey }),
      )
      // Echoed back verbatim, full precision preserved.
      expect(head.Metadata?.mtime).toBe(Mtime)
    })

    it('updates the mtime via a metadata-REPLACE copy onto the same key (SetModTime)', async () => {
      const Key2 = 'mtime-test/setmodtime.txt'
      await s3Client.send(
        new PutObjectCommand({
          Bucket,
          Key: Key2,
          Body: Buffer.from('set mod time'),
          Metadata: { mtime: '1000000000.5' },
        }),
      )

      const NewMtime = '1699999999.987654321'
      await s3Client.send(
        new CopyObjectCommand({
          Bucket,
          Key: Key2,
          CopySource: Key2,
          MetadataDirective: 'REPLACE',
          Metadata: { mtime: NewMtime },
        }),
      )

      const head = await s3Client.send(
        new HeadObjectCommand({ Bucket, Key: Key2 }),
      )
      expect(head.Metadata?.mtime).toBe(NewMtime)
    })

    it('a plain server-side copy inherits the source mtime', async () => {
      const Src = 'mtime-test/inherit-src.txt'
      const Dst = 'mtime-test/inherit-dst.txt'
      const Mtime = '1500000000.25'
      await s3Client.send(
        new PutObjectCommand({
          Bucket,
          Key: Src,
          Body: Buffer.from('inherit'),
          Metadata: { mtime: Mtime },
        }),
      )
      await s3Client.send(
        new CopyObjectCommand({ Bucket, Key: Dst, CopySource: Src }),
      )

      const head = await s3Client.send(
        new HeadObjectCommand({ Bucket, Key: Dst }),
      )
      expect(head.Metadata?.mtime).toBe(Mtime)
    })

    // A metadata-REPLACE copy defines the destination's metadata explicitly, so
    // omitting mtime means the destination has none — it must NOT inherit the
    // source's mtime (that's COPY behaviour).
    it('a metadata-REPLACE copy without mtime clears it (does not inherit source)', async () => {
      const Src = 'mtime-test/replace-src.txt'
      const Dst = 'mtime-test/replace-dst.txt'
      await s3Client.send(
        new PutObjectCommand({
          Bucket,
          Key: Src,
          Body: Buffer.from('replace-clear'),
          Metadata: { mtime: '1500000000.25' },
        }),
      )
      await s3Client.send(
        new CopyObjectCommand({
          Bucket,
          Key: Dst,
          CopySource: Src,
          MetadataDirective: 'REPLACE',
          // No mtime in the replacement metadata.
        }),
      )

      const head = await s3Client.send(
        new HeadObjectCommand({ Bucket, Key: Dst }),
      )
      expect(head.Metadata?.mtime).toBeUndefined()
    })
  })

  // The object's name in the DAG is the key's last path segment, shortened when
  // it is over the DAG name limit. The key itself is never changed.
  describe('Object name length', () => {
    const NameBucket = `${BASE_PATH}/s3/name-length`

    const dagName = async (cid: string | undefined) =>
      (await ObjectUseCases.getMetadata(cid!))._unsafeUnwrap().name

    it('keeps a 255-byte last segment as the DAG name', async () => {
      const Key = `name-length/${'€'.repeat(85)}`
      const put = await s3Client.send(
        new PutObjectCommand({ Bucket, Key, Body: Buffer.from('data') }),
      )

      expect(await dagName(put.VersionId)).toBe('€'.repeat(85))
    })

    it('accepts a key over 255 bytes whose last segment fits', async () => {
      const Key = `name-length/${'d'.repeat(300)}/short.txt`
      const put = await s3Client.send(
        new PutObjectCommand({ Bucket, Key, Body: Buffer.from('data') }),
      )

      expect(await dagName(put.VersionId)).toBe('short.txt')
    })

    it('shortens a longer last segment on PutObject, keeping the extension and the key', async () => {
      const name = `${'€'.repeat(86)}.txt`
      const Key = `name-length/${name}`
      const put = await s3Client.send(
        new PutObjectCommand({ Bucket, Key, Body: Buffer.from('data') }),
      )

      expect(await dagName(put.VersionId)).toBe(`${'€'.repeat(83)}.txt`)
      const head = await s3Client.send(new HeadObjectCommand({ Bucket, Key }))
      expect(head.ContentLength).toBe(4)
      const list = await s3Client.send(
        new ListObjectsV2Command({ Bucket: NameBucket, Prefix: name }),
      )
      expect(list.Contents?.map((c) => c.Key)).toEqual([name])
    })

    it('shortens a longer last segment on a multipart upload', async () => {
      const Key = `name-length/${'文'.repeat(86)}`
      const { UploadId } = await s3Client.send(
        new CreateMultipartUploadCommand({ Bucket, Key }),
      )
      const part = await s3Client.send(
        new UploadPartCommand({
          Bucket,
          Key,
          UploadId,
          PartNumber: 1,
          Body: Buffer.from('data'),
        }),
      )
      const complete = await s3Client.send(
        new CompleteMultipartUploadCommand({
          Bucket,
          Key,
          UploadId,
          MultipartUpload: { Parts: [{ PartNumber: 1, ETag: part.ETag }] },
        }),
      )

      expect(await dagName(complete.VersionId)).toBe('文'.repeat(85))
    })
  })

  describe('Uploads the caller cannot pay for', () => {
    it('answers PutObject with 402 PaymentRequired and stores nothing', async () => {
      const Key = 'upload-credits/unpaid.txt'
      const noCredits = jest
        .spyOn(AccountsUseCases, 'getPendingCreditsByUserAndType')
        .mockResolvedValue(0)

      await expect(
        s3Client.send(
          new PutObjectCommand({ Bucket, Key, Body: Buffer.from('data') }),
        ),
      ).rejects.toMatchObject({
        $metadata: { httpStatusCode: 402 },
        Code: 'PaymentRequired',
        message: 'Not enough upload credits',
      })
      noCredits.mockRestore()

      await expect(
        s3Client.send(new HeadObjectCommand({ Bucket, Key })),
      ).rejects.toThrow()
    })
  })

  // S3 stores object metadata (system headers + arbitrary x-amz-meta-*) once at
  // write and returns it verbatim on GET/HEAD; CopyObject carries or replaces it
  // per the metadata directive. See issue #786.
  describe('Object metadata', () => {
    it('returns the stored Content-Type byte-for-byte, with no injected charset', async () => {
      const Key = 'metadata-test/verbatim.csv'
      await s3Client.send(
        new PutObjectCommand({
          Bucket,
          Key,
          Body: Buffer.from('a,b,c\n1,2,3'),
          ContentType: 'text/csv',
        }),
      )

      const head = await s3Client.send(new HeadObjectCommand({ Bucket, Key }))
      // Previously came back as "text/csv; charset=utf-8" (Express appended the
      // charset). It must now be exactly what was written.
      expect(head.ContentType).toBe('text/csv')

      const get = await s3Client.send(new GetObjectCommand({ Bucket, Key }))
      expect(get.ContentType).toBe('text/csv')
    })

    it('returns a Content-Type that is not a media type, and stores none with the object', async () => {
      const Key = 'metadata-test/not-a-media-type.csv'
      await s3Client.send(
        new PutObjectCommand({ Bucket, Key, Body: 'x,y', ContentType: 'csv' }),
      )

      const head = await s3Client.send(new HeadObjectCommand({ Bucket, Key }))
      expect(head.ContentType).toBe('csv')
      const stored = await ObjectUseCases.getMetadata(head.Metadata!.cid)
      expect(stored._unsafeUnwrap()).not.toHaveProperty('mimeType')
    })

    it('preserves an explicit charset in the Content-Type', async () => {
      const Key = 'metadata-test/charset.txt'
      await s3Client.send(
        new PutObjectCommand({
          Bucket,
          Key,
          Body: Buffer.from('hola'),
          ContentType: 'text/plain; charset=iso-8859-1',
        }),
      )

      const head = await s3Client.send(new HeadObjectCommand({ Bucket, Key }))
      expect(head.ContentType).toBe('text/plain; charset=iso-8859-1')
    })

    it('round-trips system metadata (Cache-Control, Content-Language, Content-Disposition)', async () => {
      const Key = 'metadata-test/system.txt'
      await s3Client.send(
        new PutObjectCommand({
          Bucket,
          Key,
          Body: Buffer.from('sys'),
          CacheControl: 'max-age=3600, public',
          ContentLanguage: 'en-GB',
          ContentDisposition: 'attachment; filename="report.txt"',
        }),
      )

      const head = await s3Client.send(new HeadObjectCommand({ Bucket, Key }))
      expect(head.CacheControl).toBe('max-age=3600, public')
      expect(head.ContentLanguage).toBe('en-GB')
      expect(head.ContentDisposition).toBe('attachment; filename="report.txt"')
    })

    it('round-trips arbitrary user metadata (x-amz-meta-*)', async () => {
      const Key = 'metadata-test/user.txt'
      await s3Client.send(
        new PutObjectCommand({
          Bucket,
          Key,
          Body: Buffer.from('user'),
          Metadata: { author: 'alice', project: 'auto-drive' },
        }),
      )

      const head = await s3Client.send(new HeadObjectCommand({ Bucket, Key }))
      expect(head.Metadata?.author).toBe('alice')
      expect(head.Metadata?.project).toBe('auto-drive')
    })

    it('rejects user metadata over the 2 KB limit with MetadataTooLarge', async () => {
      const Key = 'metadata-test/too-large.txt'
      // 'big'(3) + 2100-byte value = 2103 bytes of user metadata, over the 2 KB
      // S3 limit but well under Node's header budget (so the server, not Node,
      // rejects it) — matching real S3, which returns 400 MetadataTooLarge.
      let status: number | undefined
      let code: string | undefined
      try {
        await s3Client.send(
          new PutObjectCommand({
            Bucket,
            Key,
            Body: Buffer.from('data'),
            Metadata: { big: 'x'.repeat(2100) },
          }),
        )
        throw new Error('expected the oversized-metadata PUT to be rejected')
      } catch (e) {
        const err = e as {
          $metadata?: { httpStatusCode?: number }
          name?: string
        }
        status = err.$metadata?.httpStatusCode
        code = err.name
      }
      expect(status).toBe(400)
      expect(code).toBe('MetadataTooLarge')

      // The object must not have been created (rejected before the upload).
      await expect(
        s3Client.send(new HeadObjectCommand({ Bucket, Key })),
      ).rejects.toThrow()
    })

    it('stores the body verbatim under a client Content-Encoding and returns both unchanged', async () => {
      const Key = 'metadata-test/encoding.txt'
      // S3 stores object bytes byte-for-byte and treats Content-Encoding as
      // opaque metadata — it never inflates the stored body. A client uploading
      // gzipped bytes with Content-Encoding: gzip must therefore read those exact
      // gzipped bytes back (NOT a server-inflated body), still labelled gzip.
      // Auto Drive is not internally compressing this object, so it owns
      // Content-Encoding on the response.
      const gz = gzipSync(Buffer.from('encoded payload'))
      await s3Client.send(
        new PutObjectCommand({
          Bucket,
          Key,
          Body: gz,
          ContentEncoding: 'gzip',
        }),
      )

      const head = await s3Client.send(new HeadObjectCommand({ Bucket, Key }))
      expect(head.ContentEncoding).toBe('gzip')

      const get = await s3Client.send(new GetObjectCommand({ Bucket, Key }))
      expect(get.ContentEncoding).toBe('gzip')
      const body = Buffer.from(await get.Body!.transformToByteArray())
      // The stored bytes are the gzipped bytes, verbatim — not server-inflated —
      // so they still match the advertised Content-Encoding and gunzip cleanly.
      expect(body.equals(gz)).toBe(true)
      expect(gunzipSync(body).toString()).toBe('encoded payload')
    })

    it('round-trips an arbitrary (non-inflatable) Content-Encoding without rejecting it', async () => {
      const Key = 'metadata-test/encoding-opaque.bin'
      // Encodings the body parser cannot inflate (br, zstd, …) must not be
      // rejected with 415: S3 treats Content-Encoding opaquely. These bytes are
      // deliberately not valid brotli — the server stores and returns them
      // verbatim regardless.
      const bytes = Buffer.from([0x00, 0x01, 0x02, 0xfe, 0xff])
      await s3Client.send(
        new PutObjectCommand({
          Bucket,
          Key,
          Body: bytes,
          ContentEncoding: 'br',
        }),
      )

      const head = await s3Client.send(new HeadObjectCommand({ Bucket, Key }))
      expect(head.ContentEncoding).toBe('br')

      const get = await s3Client.send(new GetObjectCommand({ Bucket, Key }))
      expect(get.ContentEncoding).toBe('br')
      const body = Buffer.from(await get.Body!.transformToByteArray())
      expect(body.equals(bytes)).toBe(true)
    })

    it('round-trips a composite Content-Encoding byte-for-byte', async () => {
      const Key = 'metadata-test/encoding-composite.bin'
      // Stored verbatim, not renormalised: 'gzip,br' must not come back as
      // 'gzip, br', even though RFC 9110 treats the two as equivalent.
      await s3Client.send(
        new PutObjectCommand({
          Bucket,
          Key,
          Body: Buffer.from([0x00, 0x01]),
          ContentEncoding: 'gzip,br',
        }),
      )

      const head = await s3Client.send(new HeadObjectCommand({ Bucket, Key }))
      expect(head.ContentEncoding).toBe('gzip,br')
    })

    it('carries metadata through a plain (COPY-directive) server-side copy', async () => {
      const Src = 'metadata-test/copy-src.csv'
      const Dst = 'metadata-test/copy-dst.csv'
      await s3Client.send(
        new PutObjectCommand({
          Bucket,
          Key: Src,
          Body: Buffer.from('x'),
          ContentType: 'text/csv',
          CacheControl: 'max-age=60',
          Metadata: { origin: 'src' },
        }),
      )
      await s3Client.send(
        new CopyObjectCommand({ Bucket, Key: Dst, CopySource: Src }),
      )

      const head = await s3Client.send(new HeadObjectCommand({ Bucket, Key: Dst }))
      expect(head.ContentType).toBe('text/csv')
      expect(head.CacheControl).toBe('max-age=60')
      expect(head.Metadata?.origin).toBe('src')
    })

    it('replaces metadata on a REPLACE-directive copy', async () => {
      const Src = 'metadata-test/replace-src.csv'
      const Dst = 'metadata-test/replace-dst.json'
      await s3Client.send(
        new PutObjectCommand({
          Bucket,
          Key: Src,
          Body: Buffer.from('x'),
          ContentType: 'text/csv',
          Metadata: { origin: 'src' },
        }),
      )
      await s3Client.send(
        new CopyObjectCommand({
          Bucket,
          Key: Dst,
          CopySource: Src,
          MetadataDirective: 'REPLACE',
          ContentType: 'application/json',
          Metadata: { origin: 'dst' },
        }),
      )

      const head = await s3Client.send(new HeadObjectCommand({ Bucket, Key: Dst }))
      expect(head.ContentType).toBe('application/json')
      expect(head.Metadata?.origin).toBe('dst')
    })

    it('persists metadata supplied on CreateMultipartUpload', async () => {
      const Key = 'metadata-test/multipart.bin'
      const create = await s3Client.send(
        new CreateMultipartUploadCommand({
          Bucket,
          Key,
          ContentType: 'application/x-custom',
          CacheControl: 'no-store',
          Metadata: { part: 'meta' },
        }),
      )
      const uploadId = create.UploadId
      const part = await s3Client.send(
        new UploadPartCommand({
          Bucket,
          Key,
          UploadId: uploadId,
          PartNumber: 1,
          Body: Buffer.from('multipart body bytes'),
        }),
      )
      await s3Client.send(
        new CompleteMultipartUploadCommand({
          Bucket,
          Key,
          UploadId: uploadId,
          MultipartUpload: { Parts: [{ PartNumber: 1, ETag: part.ETag }] },
        }),
      )

      const head = await s3Client.send(new HeadObjectCommand({ Bucket, Key }))
      expect(head.ContentType).toBe('application/x-custom')
      expect(head.CacheControl).toBe('no-store')
      expect(head.Metadata?.part).toBe('meta')
    })

    it('round-trips a Content-Encoding set on CreateMultipartUpload (empty-body op)', async () => {
      // Content-Encoding is pure metadata on the bodyless CreateMultipartUpload
      // POST. Until neutralizeContentEncoding covered this op, 'br' 415'd (and
      // 'gzip' 400'd) at the body parser — which inspects the encoding before it
      // notices the empty body — before the handler could capture it.
      const Key = 'metadata-test/multipart-encoding.bin'
      const create = await s3Client.send(
        new CreateMultipartUploadCommand({ Bucket, Key, ContentEncoding: 'br' }),
      )
      const uploadId = create.UploadId
      const part = await s3Client.send(
        new UploadPartCommand({
          Bucket,
          Key,
          UploadId: uploadId,
          PartNumber: 1,
          Body: Buffer.from('multipart body bytes'),
        }),
      )
      await s3Client.send(
        new CompleteMultipartUploadCommand({
          Bucket,
          Key,
          UploadId: uploadId,
          MultipartUpload: { Parts: [{ PartNumber: 1, ETag: part.ETag }] },
        }),
      )

      const head = await s3Client.send(new HeadObjectCommand({ Bucket, Key }))
      expect(head.ContentEncoding).toBe('br')
    })

    it('round-trips a Content-Encoding on a REPLACE-directive copy (empty-body op)', async () => {
      // Same empty-body parser hazard: a REPLACE copy is a bodyless PUT carrying
      // Content-Encoding as metadata.
      const Src = 'metadata-test/copy-encoding-src.txt'
      const Dst = 'metadata-test/copy-encoding-dst.txt'
      await s3Client.send(
        new PutObjectCommand({ Bucket, Key: Src, Body: Buffer.from('x') }),
      )
      await s3Client.send(
        new CopyObjectCommand({
          Bucket,
          Key: Dst,
          CopySource: Src,
          MetadataDirective: 'REPLACE',
          ContentEncoding: 'br',
        }),
      )

      const head = await s3Client.send(
        new HeadObjectCommand({ Bucket, Key: Dst }),
      )
      expect(head.ContentEncoding).toBe('br')
    })
  })

  // Issue #814, acceptance criterion 5. An object carrying Auto Drive's own
  // compression flag (x-amz-meta-compression) has to round-trip like any other:
  // the S3 read path ships the STORED bytes, the ETag is their MD5, and every
  // header must describe those same bytes. The shared download helper instead
  // describes a body re-encoded for a browser, which is what these assertions
  // pin down.
  describe('Internally-compressed objects (x-amz-meta-compression)', () => {
    const CKey = 'compression-test/payload.bin'
    const Plain = Buffer.from('a payload worth compressing. '.repeat(8))
    // The stored bytes are a real zlib stream, so the flag survives the upload
    // (auto-dag-data drops a ZLIB flag whose first chunk isn't actually zlib).
    const Stored = deflateSync(Plain)
    const storedMd5 = createHash('md5').update(Stored).digest('hex')

    it('stores the object with the compression flag set', async () => {
      const res = await s3Client.send(
        new PutObjectCommand({
          Bucket,
          Key: CKey,
          Body: Stored,
          Metadata: { compression: 'ZLIB' },
        }),
      )
      // The ETag is the MD5 of what the client sent — the stored bytes.
      expect(res.ETag).toBe(`"${storedMd5}"`)
    }, 15_000)

    it('HeadObject reports the stored size and offers ranges', async () => {
      const head = await s3Client.send(
        new HeadObjectCommand({ Bucket, Key: CKey }),
      )
      expect(head.ContentLength).toBe(Stored.length)
      expect(head.AcceptRanges).toBe('bytes')
      // Nothing re-encodes the body, so no Content-Encoding is ours to claim:
      // a `deflate` label here would have any hop that honours it inflate the
      // body, and the delivered bytes would stop matching the ETag.
      expect(head.ContentEncoding).toBeUndefined()
      // The compression flag itself still round-trips.
      expect(head.Metadata?.compression).toBe('ZLIB')
      expect(head.ETag).toBe(`"${storedMd5}"`)
    }, 15_000)

    it('GetObject returns the stored bytes verbatim, matching the ETag', async () => {
      const get = await s3Client.send(
        new GetObjectCommand({ Bucket, Key: CKey }),
      )
      expect(get.ContentEncoding).toBeUndefined()
      expect(get.ContentLength).toBe(Stored.length)
      const body = Buffer.from(await get.Body!.transformToByteArray())
      expect(body.equals(Stored)).toBe(true)
      expect(createHash('md5').update(body).digest('hex')).toBe(storedMd5)
      // Still the exact zlib stream that was uploaded.
      expect(inflateSync(body).equals(Plain)).toBe(true)
    }, 15_000)

    it('answers a range request with 206 and the matching slice', async () => {
      const get = await s3Client.send(
        new GetObjectCommand({ Bucket, Key: CKey, Range: 'bytes=0-9' }),
      )
      // This used to come back 200 with no Content-Range while the body was the
      // slice, so a client read 10 bytes as the whole object.
      expect(get.$metadata.httpStatusCode).toBe(206)
      expect(get.ContentRange).toBe(`bytes 0-9/${Stored.length}`)
      const body = Buffer.from(await get.Body!.transformToByteArray())
      expect(body.equals(Stored.subarray(0, 10))).toBe(true)
    }, 15_000)
  })

  // A Range the object cannot satisfy, and the ranged HEAD whose 206 used to be
  // overwritten on the way out.
  describe('Range handling', () => {
    const RKey = 'range-test/seventy.bin'
    const RBody = Buffer.alloc(70, 0x41)

    it('stores the fixture', async () => {
      await s3Client.send(
        new PutObjectCommand({ Bucket, Key: RKey, Body: RBody }),
      )
    }, 15_000)

    it('answers a range starting past the object with 416 InvalidRange', async () => {
      // The download use case clamps only the range END, so this used to survive
      // as `Content-Range: bytes 100-69/70` with a Content-Length of -30.
      const res = await fetch(`${BASE_PATH}/s3/${RKey}`, {
        headers: { Authorization: PROBE_AUTH, Range: 'bytes=100-' },
      })
      expect(res.status).toBe(416)
      expect(res.headers.get('content-range')).toBe('bytes */70')
      const body = await res.text()
      expect(body).toContain('<Code>InvalidRange</Code>')
      expect(body).toContain('<ActualObjectSize>70</ActualObjectSize>')
    }, 15_000)

    it('answers a ranged HeadObject with 206 and a matching Content-Length', async () => {
      const res = await fetch(`${BASE_PATH}/s3/${RKey}`, {
        method: 'HEAD',
        headers: { Authorization: PROBE_AUTH, Range: 'bytes=0-9' },
      })
      // A trailing res.status(200) used to overwrite the 206, so the reply said
      // "whole object" while carrying a 10-byte Content-Length.
      expect(res.status).toBe(206)
      expect(res.headers.get('content-range')).toBe('bytes 0-9/70')
      expect(res.headers.get('content-length')).toBe('10')
    }, 15_000)

    it('serves a suffix range as the LAST bytes, not the first', async () => {
      // bytes=-10 on 70 bytes of 0x41 must be bytes 60-69. The shared parser read
      // this as [0, 10] and handed back the head of the object with a
      // Content-Range that claimed exactly that — a trailer reader would take it.
      const res = await fetch(`${BASE_PATH}/s3/${RKey}`, {
        headers: { Authorization: PROBE_AUTH, Range: 'bytes=-10' },
      })
      expect(res.status).toBe(206)
      expect(res.headers.get('content-range')).toBe('bytes 60-69/70')
      expect(res.headers.get('content-length')).toBe('10')
      expect(Buffer.from(await res.arrayBuffer())).toEqual(
        RBody.subarray(60, 70),
      )
    }, 15_000)

    it('clamps a suffix longer than the object to the whole object', async () => {
      const res = await fetch(`${BASE_PATH}/s3/${RKey}`, {
        headers: { Authorization: PROBE_AUTH, Range: 'bytes=-500' },
      })
      expect(res.status).toBe(206)
      expect(res.headers.get('content-range')).toBe('bytes 0-69/70')
      expect(Buffer.from(await res.arrayBuffer())).toEqual(RBody)
    }, 15_000)

    it('refuses a zero-length suffix with 416 and the real size', async () => {
      // bytes=-0 is syntactically valid and names no bytes: S3 answers 416 with
      // the object's size, not an empty 206. The use case resolves this against
      // the cid it read, so the size reported is the one the bytes came from.
      const res = await fetch(`${BASE_PATH}/s3/${RKey}`, {
        headers: { Authorization: PROBE_AUTH, Range: 'bytes=-0' },
      })
      expect(res.status).toBe(416)
      expect(res.headers.get('content-range')).toBe('bytes */70')
      const body = await res.text()
      expect(body).toContain('<Code>InvalidRange</Code>')
      expect(body).toContain('<ActualObjectSize>70</ActualObjectSize>')
    }, 15_000)

    it.each(['bytes=0-9, 20-29', 'bytes=0-abc'])(
      'ignores %s and serves the whole object',
      async (range) => {
        // These used to yield `Content-Range: bytes 0-NaN/70` and a NaN
        // Content-Length, so the client hung or aborted on a length mismatch.
        const res = await fetch(`${BASE_PATH}/s3/${RKey}`, {
          headers: { Authorization: PROBE_AUTH, Range: range },
        })
        expect(res.status).toBe(200)
        expect(res.headers.get('content-length')).toBe('70')
        expect(res.headers.get('content-range')).toBeNull()
        expect(Buffer.from(await res.arrayBuffer())).toEqual(RBody)
      },
      15_000,
    )

    it.each(['0', '-1', '10001', '1abc'])(
      'rejects partNumber=%s with 400 InvalidArgument',
      async (partNumber) => {
        // partNumber=0 became a -1 internal index that uploadChunk dropped, so
        // the part's bytes were lost while the handler answered 200 with an ETag
        // that CompleteMultipartUpload then folded into the composite.
        const res = await fetch(
          `${BASE_PATH}/s3/range-test/part.bin?uploadId=nope&partNumber=${partNumber}`,
          {
            method: 'PUT',
            headers: { Authorization: PROBE_AUTH },
            body: 'x',
          },
        )
        expect(res.status).toBe(400)
        expect(await res.text()).toContain('<Code>InvalidArgument</Code>')
      },
      15_000,
    )

    it('rejects a non-numeric partNumber with 400 InvalidArgument', async () => {
      // A client mistake, previously answered with a 500 JSON body.
      const res = await fetch(
        `${BASE_PATH}/s3/range-test/part.bin?uploadId=nope&partNumber=abc`,
        {
          method: 'PUT',
          headers: { Authorization: PROBE_AUTH },
          body: 'x',
        },
      )
      expect(res.status).toBe(400)
      expect(await res.text()).toContain('<Code>InvalidArgument</Code>')
    }, 15_000)
  })

  // Failures that never reach a handler: body-parser rejects the request first,
  // and Express's default handler would answer HTML — retryable to every S3
  // client. The router-level error handler renders them as <Error> documents.
  describe('Pre-handler failures are S3 XML errors', () => {
    it('answers an undecodable body encoding with 501 NotImplemented', async () => {
      // A client using chunked SigV4 sends Content-Encoding: aws-chunked, whose
      // framing this API does not decode. Previously an HTML 415.
      const res = await fetch(`${BASE_PATH}/s3/encoding-test/chunked.bin`, {
        method: 'PUT',
        headers: {
          Authorization: PROBE_AUTH,
          'Content-Encoding': 'aws-chunked',
        },
        body: 'x',
      })
      expect(res.status).toBe(501)
      expect(res.headers.get('content-type')).toContain('application/xml')
      const body = await res.text()
      expect(body).toContain('<Code>NotImplemented</Code>')
      expect(body).toContain('aws-chunked')
    }, 15_000)
  })

  // An authentication failure has to be an S3 protocol error. A rejected API key
  // used to reach Express's default handler as an HTML 500 — and 5xx is in every
  // S3 client's and rclone's retryable set, so a credential that can never work
  // was retried with backoff instead of failing immediately.
  describe('Authentication failures are S3 XML errors', () => {
    const AUTH =
      'AWS4-HMAC-SHA256 Credential=authtestkey/20200101/us-east-1/s3/aws4_request, SignedHeaders=host, Signature=deadbeef'

    const probe = (headers: Record<string, string> = {}) =>
      fetch(`${BASE_PATH}/s3/auth-test/probe.txt`, { method: 'GET', headers })

    it('answers an unsigned request with 403 AccessDenied XML', async () => {
      const res = await probe()
      expect(res.status).toBe(403)
      expect(res.headers.get('content-type')).toContain('application/xml')
      expect(await res.text()).toContain('<Code>AccessDenied</Code>')
    })

    it('answers a rejected API key with 403 InvalidAccessKeyId, not a 5xx', async () => {
      jest
        .spyOn(AuthManager, 'getUserFromAccessToken')
        .mockRejectedValueOnce(new AuthLookupError('rejected', true, 401))

      const res = await probe({ Authorization: AUTH })
      expect(res.status).toBe(403)
      expect(await res.text()).toContain('<Code>InvalidAccessKeyId</Code>')
    })

    it('answers an unavailable auth service with a retryable 503', async () => {
      jest
        .spyOn(AuthManager, 'getUserFromAccessToken')
        .mockRejectedValueOnce(new AuthLookupError('unreachable', false))

      const res = await probe({ Authorization: AUTH })
      // The one failure a client SHOULD retry.
      expect(res.status).toBe(503)
      expect(await res.text()).toContain('<Code>ServiceUnavailable</Code>')
    })

    // The body parser answers this encoding 501 when it reaches the body, so a
    // 403 shows the credentials were checked first. Sent with http.request
    // because fetch refuses a body on GET.
    it.each(['PUT', 'POST', 'DELETE', 'GET'])(
      'answers an unsigned %s before reading its body',
      async (method) => {
        const res = await new Promise<{ status?: number; body: string }>(
          (resolve, reject) => {
            const req = request(
              `${BASE_PATH}/s3/auth-test/probe.txt`,
              {
                method,
                headers: {
                  'Content-Encoding': 'aws-chunked',
                  'Content-Length': '1',
                },
              },
              (response) => {
                let body = ''
                response.setEncoding('utf8')
                response.on('data', (chunk) => (body += chunk))
                response.on('end', () =>
                  resolve({ status: response.statusCode, body }),
                )
              },
            )
            req.on('error', reject)
            req.end('x')
          },
        )
        expect(res.status).toBe(403)
        expect(res.body).toContain('<Code>AccessDenied</Code>')
      },
    )

    it('authenticates a write once', async () => {
      const lookup = jest.spyOn(AuthManager, 'getUserFromAccessToken')
      lookup.mockClear()

      const res = await fetch(`${BASE_PATH}/s3/auth-test/once.txt`, {
        method: 'PUT',
        headers: { Authorization: AUTH },
        body: 'x',
      })
      expect(res.status).toBe(200)
      expect(lookup).toHaveBeenCalledTimes(1)
    })
  })

  // Versioned-WORM (issue #781): versioning is always on, versionId = the
  // content CID, DeleteObject writes a delete marker (hides the key, keeps
  // history), and destroying a specific version is refused. Object Lock is
  // advertised as an honest COMPLIANCE lock.
  describe('Versioning and Object Lock (WORM)', () => {
    // Bucket-level ops address the bucket via the URL (as ListObjectsV2 does);
    // object ops use the shared endpoint Bucket + a versions-test/* key.
    const VBucket = `${BASE_PATH}/s3/versions-test`

    const putVersion = (key: string, body: string) =>
      s3Client.send(
        new PutObjectCommand({ Bucket, Key: key, Body: Buffer.from(body) }),
      )

    it('reports bucket versioning as Enabled', async () => {
      const res = await s3Client.send(
        new GetBucketVersioningCommand({ Bucket: VBucket }),
      )
      expect(res.Status).toBe('Enabled')
    })

    it('advertises an Enabled COMPLIANCE Object Lock configuration', async () => {
      const res = await s3Client.send(
        new GetObjectLockConfigurationCommand({ Bucket: VBucket }),
      )
      expect(res.ObjectLockConfiguration?.ObjectLockEnabled).toBe('Enabled')
      expect(
        res.ObjectLockConfiguration?.Rule?.DefaultRetention?.Mode,
      ).toBe('COMPLIANCE')
    })

    it('reports a COMPLIANCE 100-year retention for an object', async () => {
      const key = 'versions-test/retention.txt'
      await putVersion(key, 'retained')
      const res = await s3Client.send(
        new GetObjectRetentionCommand({ Bucket, Key: key }),
      )
      expect(res.Retention?.Mode).toBe('COMPLIANCE')
      // The 100-year COMPLIANCE window from the write (this run): effectively
      // permanent, and consistent with the bucket's Years=100 default. Allow a
      // one-year slack for the (unlikely) New-Year boundary between write & now.
      const nowYear = new Date().getUTCFullYear()
      const retainYear = res.Retention?.RetainUntilDate?.getUTCFullYear() ?? 0
      expect(retainYear).toBeGreaterThanOrEqual(nowYear + 99)
      expect(retainYear).toBeLessThanOrEqual(nowYear + 100)
    })

    it('returns the version id (= CID) on PutObject and stacks a new version per overwrite', async () => {
      const key = 'versions-test/stack.txt'
      const v1 = await putVersion(key, 'v1')
      const v2 = await putVersion(key, 'v2-different')

      expect(v1.VersionId).toBeTruthy()
      expect(v2.VersionId).toBeTruthy()
      // Distinct content ⇒ distinct CID ⇒ distinct versionId.
      expect(v1.VersionId).not.toBe(v2.VersionId)

      const list = await s3Client.send(
        new ListObjectVersionsCommand({ Bucket: VBucket, Prefix: 'stack.txt' }),
      )
      const forKey = (list.Versions ?? []).filter((v) => v.Key === 'stack.txt')
      expect(forKey.length).toBeGreaterThanOrEqual(2)
      // The overwrite is the latest version.
      const latest = forKey.find((v) => v.IsLatest)
      expect(latest?.VersionId).toBe(v2.VersionId)
      expect(list.DeleteMarkers ?? []).not.toContainEqual(
        expect.objectContaining({ Key: 'stack.txt' }),
      )
    })

    it('collapses repeated same-content writes into one version entry', async () => {
      // versionId = CID: writing identical bytes twice yields the same versionId,
      // so ListObjectVersions must show ONE entry for it, not a duplicate.
      const key = 'versions-test/dedup.txt'
      const a = await putVersion(key, 'identical-bytes')
      const b = await putVersion(key, 'identical-bytes')
      expect(a.VersionId).toBe(b.VersionId)

      const list = await s3Client.send(
        new ListObjectVersionsCommand({ Bucket: VBucket, Prefix: 'dedup.txt' }),
      )
      const forKey = (list.Versions ?? []).filter((v) => v.Key === 'dedup.txt')
      expect(forKey).toHaveLength(1)
      expect(forKey[0].VersionId).toBe(a.VersionId)
      expect(forKey[0].IsLatest).toBe(true)
    })

    it('serves an older version by versionId', async () => {
      const key = 'versions-test/read-old.txt'
      const v1 = await putVersion(key, 'old-content')
      await putVersion(key, 'new-content')

      // Current read returns the newest content.
      const current = await s3Client.send(
        new GetObjectCommand({ Bucket, Key: key }),
      )
      expect(
        Buffer.from(await current.Body!.transformToByteArray()).toString(),
      ).toBe('new-content')

      // Reading v1 by its CID returns the original bytes.
      const old = await s3Client.send(
        new GetObjectCommand({ Bucket, Key: key, VersionId: v1.VersionId }),
      )
      expect(
        Buffer.from(await old.Body!.transformToByteArray()).toString(),
      ).toBe('old-content')
    })

    it('refuses to destroy a specific version (403 AccessDenied)', async () => {
      const key = 'versions-test/no-destroy.txt'
      const v = await putVersion(key, 'immutable')

      let status: number | undefined
      let code: string | undefined
      try {
        await s3Client.send(
          new DeleteObjectCommand({ Bucket, Key: key, VersionId: v.VersionId }),
        )
        throw new Error('expected the versioned delete to be refused')
      } catch (e) {
        const err = e as {
          $metadata?: { httpStatusCode?: number }
          name?: string
        }
        status = err.$metadata?.httpStatusCode
        code = err.name
      }
      expect(status).toBe(403)
      expect(code).toBe('AccessDenied')

      // The version is still readable — it was never destroyed.
      const still = await s3Client.send(
        new GetObjectCommand({ Bucket, Key: key, VersionId: v.VersionId }),
      )
      expect(
        Buffer.from(await still.Body!.transformToByteArray()).toString(),
      ).toBe('immutable')
    })

    it('a bare DeleteObject hides the key but keeps the history behind a delete marker', async () => {
      const key = 'versions-test/marker.txt'
      const v1 = await putVersion(key, 'oldest')
      await putVersion(key, 'newest-then-deleted')

      const del = await s3Client.send(
        new DeleteObjectCommand({ Bucket, Key: key }),
      )
      // Soft-delete: succeeds (204-class), never destroys content.
      expect(del.$metadata.httpStatusCode).toBe(204)
      // Versioning-aware clients must see that a delete MARKER was written (not a
      // destructive remove): x-amz-delete-marker + the marker's versionId.
      expect(del.DeleteMarker).toBe(true)
      expect(del.VersionId).toMatch(/^dm-\d+$/)

      // The key is hidden from a normal read.
      await expect(
        s3Client.send(new HeadObjectCommand({ Bucket, Key: key })),
      ).rejects.toThrow()

      // ...but the version history survives, with a delete marker as latest and
      // both content versions still listed.
      const list = await s3Client.send(
        new ListObjectVersionsCommand({ Bucket: VBucket, Prefix: 'marker.txt' }),
      )
      const versions = (list.Versions ?? []).filter((v) => v.Key === 'marker.txt')
      expect(versions.length).toBeGreaterThanOrEqual(2)
      const markers = (list.DeleteMarkers ?? []).filter(
        (m) => m.Key === 'marker.txt',
      )
      expect(markers.length).toBe(1)
      expect(markers[0].IsLatest).toBe(true)
      // No content version is latest once the marker is on top.
      expect(versions.every((v) => !v.IsLatest)).toBe(true)

      // An older, non-current version is still retrievable by versionId despite
      // the marker (the deleting delete only Trashed the current version's CID;
      // moderation/removal applies per CID to retrieval, not to listing).
      const old = await s3Client.send(
        new GetObjectCommand({ Bucket, Key: key, VersionId: v1.VersionId }),
      )
      expect(
        Buffer.from(await old.Body!.transformToByteArray()).toString(),
      ).toBe('oldest')
    })

    it('a repeat DeleteObject on an already-deleted key still returns delete-marker headers', async () => {
      const key = 'versions-test/repeat-delete.txt'
      await putVersion(key, 'content')

      const first = await s3Client.send(
        new DeleteObjectCommand({ Bucket, Key: key }),
      )
      expect(first.DeleteMarker).toBe(true)
      const firstVersionId = first.VersionId
      expect(firstVersionId).toMatch(/^dm-\d+$/)

      // Deleting again: no new marker is created, but the current state IS a
      // delete marker, so the response must still say so (same marker id).
      const second = await s3Client.send(
        new DeleteObjectCommand({ Bucket, Key: key }),
      )
      expect(second.$metadata.httpStatusCode).toBe(204)
      expect(second.DeleteMarker).toBe(true)
      expect(second.VersionId).toBe(firstVersionId)
    })

    it('a moderated/removed version’s CID is not retrievable via versionId', async () => {
      // DeleteObject on the sole key moves that content to the web-app Trash
      // (owner-removal), so retrieval of that exact version is blocked even
      // though the version is retained and still listed.
      const key = 'versions-test/removed.txt'
      const v = await putVersion(key, 'gone-on-delete')
      await s3Client.send(new DeleteObjectCommand({ Bucket, Key: key }))

      await expect(
        s3Client.send(
          new GetObjectCommand({ Bucket, Key: key, VersionId: v.VersionId }),
        ),
      ).rejects.toMatchObject({
        $metadata: { httpStatusCode: 404 },
        name: 'NoSuchKey',
      })
      await expect(
        s3Client.send(
          new HeadObjectCommand({ Bucket, Key: key, VersionId: v.VersionId }),
        ),
      ).rejects.toMatchObject({ $metadata: { httpStatusCode: 404 } })

      // Retention ≠ retrieval: the version is still enumerated in the history.
      const list = await s3Client.send(
        new ListObjectVersionsCommand({
          Bucket: VBucket,
          Prefix: 'removed.txt',
        }),
      )
      expect(
        (list.Versions ?? []).some((ver) => ver.VersionId === v.VersionId),
      ).toBe(true)
    })

    describe('GetObject and HeadObject of a version that cannot be served', () => {
      const getVersion = (key: string, versionId: string) =>
        s3Client.send(
          new GetObjectCommand({ Bucket, Key: key, VersionId: versionId }),
        )
      const headVersion = (key: string, versionId: string) =>
        s3Client.send(
          new HeadObjectCommand({ Bucket, Key: key, VersionId: versionId }),
        )

      // The SDK keeps a failed call's headers on the non-enumerable $response.
      const rejection = async (request: Promise<unknown>) => {
        try {
          await request
        } catch (e) {
          const err = e as {
            name: string
            $metadata: { httpStatusCode?: number }
            $response?: { headers: Record<string, string> }
            Key?: string
            VersionId?: string
          }
          return {
            status: err.$metadata.httpStatusCode,
            name: err.name,
            headers: err.$response?.headers ?? {},
            Key: err.Key,
            VersionId: err.VersionId,
          }
        }
        throw new Error('expected the request to be refused')
      }

      const findMarker = async (name: string) => {
        const list = await s3Client.send(
          new ListObjectVersionsCommand({ Bucket: VBucket, Prefix: name }),
        )
        return (list.DeleteMarkers ?? []).find((m) => m.Key === name)
      }

      it('answers 404 NoSuchVersion for a version the key never had', async () => {
        const key = 'versions-test/get-unknown.txt'
        await putVersion(key, 'get-unknown-only-version')
        // A real CID, but a version of a different key.
        const other = await putVersion(
          'versions-test/get-unknown-other.txt',
          'get-unknown-other-content',
        )

        expect(
          await rejection(getVersion(key, other.VersionId!)),
        ).toMatchObject({
          status: 404,
          name: 'NoSuchVersion',
          Key: 'get-unknown.txt',
          VersionId: other.VersionId,
        })
        expect(
          (await rejection(headVersion(key, other.VersionId!))).status,
        ).toBe(404)
      })

      it('answers 405 MethodNotAllowed with delete-marker headers for a delete marker id', async () => {
        const key = 'versions-test/get-marker.txt'
        await putVersion(key, 'get-marker-content')
        const del = await s3Client.send(
          new DeleteObjectCommand({ Bucket, Key: key }),
        )
        const markerId = del.VersionId!
        expect(markerId).toMatch(/^dm-\d+$/)
        const marker = await findMarker('get-marker.txt')
        expect(marker?.VersionId).toBe(markerId)
        const markerHeaders = {
          'x-amz-delete-marker': 'true',
          'x-amz-version-id': markerId,
          'last-modified': marker!.LastModified!.toUTCString(),
        }

        const get = await rejection(getVersion(key, markerId))
        expect(get).toMatchObject({ status: 405, name: 'MethodNotAllowed' })
        expect(get.headers).toMatchObject(markerHeaders)

        const head = await rejection(headVersion(key, markerId))
        expect(head.status).toBe(405)
        expect(head.headers).toMatchObject(markerHeaders)
      })

      it('answers 405 for the delete marker of a key whose content was trashed in the web app', async () => {
        // The pointer is still live, so the marker ListObjectVersions shows is
        // dated by the newest version rather than by a DeleteObject.
        const key = 'versions-test/get-web-trashed.txt'
        const v = await putVersion(key, 'get-web-trashed-content')
        await ObjectUseCases.markAsDeleted(user, v.VersionId!)
        const marker = await findMarker('get-web-trashed.txt')
        expect(marker?.VersionId).toMatch(/^dm-\d+$/)

        const head = await rejection(headVersion(key, marker!.VersionId!))
        expect(head.status).toBe(405)
        expect(head.headers).toMatchObject({
          'x-amz-delete-marker': 'true',
          'last-modified': marker!.LastModified!.toUTCString(),
        })
      })

      it('answers 404 NoSuchVersion for a delete marker id the key does not have', async () => {
        const key = 'versions-test/get-foreign-marker.txt'
        await putVersion(key, 'get-foreign-marker-live')
        const deleted = 'versions-test/get-foreign-marker-deleted.txt'
        await putVersion(deleted, 'get-foreign-marker-deleted')
        const del = await s3Client.send(
          new DeleteObjectCommand({ Bucket, Key: deleted }),
        )

        const get = await rejection(getVersion(key, del.VersionId!))
        expect(get).toMatchObject({
          status: 404,
          name: 'NoSuchVersion',
          VersionId: del.VersionId,
        })
        expect(get.headers['x-amz-delete-marker']).toBeUndefined()
        expect((await rejection(headVersion(key, del.VersionId!))).status).toBe(
          404,
        )
      })

      it('answers 404 NoSuchVersion for a delete marker a later write replaced', async () => {
        // Only a key's current delete marker is kept: a write after the delete
        // drops the marker from ListObjectVersions, so it is no longer a version.
        const key = 'versions-test/get-stale-marker.txt'
        await putVersion(key, 'get-stale-marker-before')
        const del = await s3Client.send(
          new DeleteObjectCommand({ Bucket, Key: key }),
        )
        await putVersion(key, 'get-stale-marker-after')
        expect(await findMarker('get-stale-marker.txt')).toBeUndefined()

        expect(await rejection(getVersion(key, del.VersionId!))).toMatchObject({
          status: 404,
          name: 'NoSuchVersion',
        })
      })

      it('answers 400 InvalidArgument for a version id that names no version', async () => {
        const key = 'versions-test/get-bad-id.txt'
        await putVersion(key, 'get-bad-id-content')

        // \x01 cannot be echoed into an XML body and Postgres rejects \x00.
        for (const id of ['\x01x', '\x00', 'abc', 'dm-', 'dm-1x', 'dm-\x01']) {
          expect({
            id,
            ...(await rejection(getVersion(key, id))),
          }).toMatchObject({ id, status: 400, name: 'InvalidArgument' })
          expect({
            id,
            status: (await rejection(headVersion(key, id))).status,
          }).toEqual({ id, status: 400 })
        }
      })

      it('answers 404 NoSuchVersion for a key that XML cannot carry', async () => {
        const other = await putVersion(
          'versions-test/get-ctl-other.txt',
          'get-ctl-other-content',
        )

        for (const char of ['\x01', '\uFFFE', '\uFFFF']) {
          const key = `versions-test/get-ctl-${char}.txt`
          await putVersion(key, 'get-ctl-content')
          expect({
            char,
            ...(await rejection(getVersion(key, other.VersionId!))),
          }).toMatchObject({
            char,
            status: 404,
            name: 'NoSuchVersion',
            Key: 'get-ctl-\uFFFD.txt',
          })
        }
      })

      it('answers 405 for the delete marker of a key with no version row', async () => {
        const key = 'versions-test/get-no-row-marker.txt'
        await putVersion(key, 'get-no-row-marker-content')
        const db = await getDatabase()
        const deleted = await db.query(
          'DELETE FROM "S3".object_versions WHERE bucket = $1 AND "key" = $2',
          ['versions-test', 'get-no-row-marker.txt'],
        )
        expect(deleted.rowCount).toBe(1)
        const del = await s3Client.send(
          new DeleteObjectCommand({ Bucket, Key: key }),
        )
        expect(del.VersionId).toMatch(/^dm-\d+$/)

        const get = await rejection(getVersion(key, del.VersionId!))
        expect(get).toMatchObject({ status: 405, name: 'MethodNotAllowed' })
        expect(get.headers).toMatchObject({
          'x-amz-delete-marker': 'true',
          'x-amz-version-id': del.VersionId,
        })
      })

      it('serves the current version by its id when it has no version row', async () => {
        // Keys written by a pre-#781 pod during that rollout have no row.
        const key = 'versions-test/get-no-row.txt'
        const v = await putVersion(key, 'get-no-row-content')
        const db = await getDatabase()
        const deleted = await db.query(
          'DELETE FROM "S3".object_versions WHERE bucket = $1 AND "key" = $2',
          ['versions-test', 'get-no-row.txt'],
        )
        expect(deleted.rowCount).toBe(1)

        const head = await headVersion(key, v.VersionId!)
        expect(head).toMatchObject({ VersionId: v.VersionId, ETag: v.ETag })
        const got = await getVersion(key, v.VersionId!)
        expect(got).toMatchObject({ VersionId: v.VersionId, ETag: v.ETag })
        expect(
          Buffer.from(await got.Body!.transformToByteArray()).toString(),
        ).toBe('get-no-row-content')
      })

      it('keeps answering 451 for a version whose content is banned', async () => {
        const key = 'versions-test/get-banned.txt'
        const v1 = await putVersion(key, 'get-banned-content')
        await putVersion(key, 'get-banned-current')
        await ObjectUseCases.addTag(v1.VersionId!, ObjectTag.Banned)

        expect(await rejection(getVersion(key, v1.VersionId!))).toMatchObject({
          status: 451,
          name: 'UnavailableForLegalReasons',
        })
        expect((await rejection(headVersion(key, v1.VersionId!))).status).toBe(
          451,
        )
      })
    })

    describe('CopyObject of a specific source version', () => {
      const copyVersion = (
        srcKey: string,
        versionId: string | undefined,
        dstKey: string,
      ) =>
        s3Client.send(
          new CopyObjectCommand({
            Bucket,
            Key: dstKey,
            CopySource: `${srcKey}?versionId=${versionId}`,
          }),
        )

      const readBody = async (key: string) => {
        const got = await s3Client.send(
          new GetObjectCommand({ Bucket, Key: key }),
        )
        return {
          body: Buffer.from(await got.Body!.transformToByteArray()).toString(),
          etag: got.ETag,
        }
      }

      it('copies the named older version, not the current one', async () => {
        const src = 'versions-test/copy-old-src.txt'
        const dst = 'versions-test/copy-old-dst.txt'
        const v1 = await putVersion(src, 'old')
        await putVersion(src, 'new-and-longer')

        const copy = await copyVersion(src, v1.VersionId, dst)
        expect(copy.CopyObjectResult?.ETag).toBe(v1.ETag)
        expect(copy.VersionId).toBe(v1.VersionId)
        expect(copy.CopySourceVersionId).toBe(v1.VersionId)

        expect(await readBody(dst)).toEqual({ body: 'old', etag: v1.ETag })
        expect((await readBody(src)).body).toBe('new-and-longer')
      })

      it('restores an older version onto its own key', async () => {
        // rclone's `copyto --s3-versions remote:b/f-v<time>.txt remote:b/f.txt`.
        const key = 'versions-test/copy-restore.txt'
        const v1 = await putVersion(key, 'restore-me')
        await putVersion(key, 'overwritten-content')

        await copyVersion(key, v1.VersionId, key)

        expect(await readBody(key)).toEqual({
          body: 'restore-me',
          etag: v1.ETag,
        })
        const list = await s3Client.send(
          new ListObjectVersionsCommand({
            Bucket: VBucket,
            Prefix: 'copy-restore.txt',
          }),
        )
        const latest = (list.Versions ?? []).find(
          (v) => v.Key === 'copy-restore.txt' && v.IsLatest,
        )
        expect(latest?.VersionId).toBe(v1.VersionId)
      })

      it('restores a version of a key whose current state is a delete marker', async () => {
        const key = 'versions-test/copy-undelete.txt'
        const v1 = await putVersion(key, 'before-delete')
        await putVersion(key, 'deleted-content')
        await s3Client.send(new DeleteObjectCommand({ Bucket, Key: key }))

        await copyVersion(key, v1.VersionId, key)

        expect(await readBody(key)).toEqual({
          body: 'before-delete',
          etag: v1.ETag,
        })
      })

      it('carries the version metadata under COPY and the request metadata under REPLACE', async () => {
        const src = 'versions-test/copy-meta-src.txt'
        const v1 = await s3Client.send(
          new PutObjectCommand({
            Bucket,
            Key: src,
            Body: Buffer.from('meta-v1'),
            ContentType: 'text/x-v1',
            Metadata: { mtime: '1000.5', tag: 'v1' },
          }),
        )
        await s3Client.send(
          new PutObjectCommand({
            Bucket,
            Key: src,
            Body: Buffer.from('meta-v2'),
            ContentType: 'text/x-v2',
            Metadata: { mtime: '2000.5', tag: 'v2' },
          }),
        )

        await copyVersion(src, v1.VersionId, 'versions-test/copy-meta-copy.txt')
        const copied = await s3Client.send(
          new HeadObjectCommand({
            Bucket,
            Key: 'versions-test/copy-meta-copy.txt',
          }),
        )
        expect(copied.ContentType).toBe('text/x-v1')
        expect(copied.Metadata).toMatchObject({ mtime: '1000.5', tag: 'v1' })

        await s3Client.send(
          new CopyObjectCommand({
            Bucket,
            Key: 'versions-test/copy-meta-replace.txt',
            CopySource: `${src}?versionId=${v1.VersionId}`,
            MetadataDirective: 'REPLACE',
            ContentType: 'text/x-replaced',
            Metadata: { mtime: '3000.5' },
          }),
        )
        const replaced = await s3Client.send(
          new HeadObjectCommand({
            Bucket,
            Key: 'versions-test/copy-meta-replace.txt',
          }),
        )
        expect(replaced.ETag).toBe(v1.ETag)
        expect(replaced.ContentType).toBe('text/x-replaced')
        expect(replaced.Metadata?.mtime).toBe('3000.5')
        expect(replaced.Metadata?.tag).toBeUndefined()
      })

      it('answers 404 NoSuchVersion for a version the source key never had', async () => {
        const src = 'versions-test/copy-unknown-src.txt'
        await putVersion(src, 'only-version')
        // A real CID, but a version of a different key.
        const other = await putVersion(
          'versions-test/copy-unknown-other.txt',
          'other-content',
        )

        await expect(
          copyVersion(
            src,
            other.VersionId,
            'versions-test/copy-unknown-dst.txt',
          ),
        ).rejects.toMatchObject({
          $metadata: { httpStatusCode: 404 },
          name: 'NoSuchVersion',
        })
        await expect(
          s3Client.send(
            new HeadObjectCommand({
              Bucket,
              Key: 'versions-test/copy-unknown-dst.txt',
            }),
          ),
        ).rejects.toMatchObject({ $metadata: { httpStatusCode: 404 } })
      })

      it('answers 400 InvalidRequest for a delete marker version id', async () => {
        const key = 'versions-test/copy-marker.txt'
        await putVersion(key, 'marked')
        const del = await s3Client.send(
          new DeleteObjectCommand({ Bucket, Key: key }),
        )
        expect(del.VersionId).toMatch(/^dm-\d+$/)

        await expect(
          copyVersion(key, del.VersionId, 'versions-test/copy-marker-dst.txt'),
        ).rejects.toMatchObject({
          $metadata: { httpStatusCode: 400 },
          name: 'InvalidRequest',
        })
      })

      it('refuses a version whose content was removed (404 NoSuchKey)', async () => {
        // The sole key's DeleteObject moves its content to the web-app Trash, so
        // that version must not be copyable, just as it is not readable.
        const key = 'versions-test/copy-removed.txt'
        const v = await putVersion(key, 'trashed-on-delete')
        await s3Client.send(new DeleteObjectCommand({ Bucket, Key: key }))

        await expect(
          copyVersion(key, v.VersionId, 'versions-test/copy-removed-dst.txt'),
        ).rejects.toMatchObject({
          $metadata: { httpStatusCode: 404 },
          name: 'NoSuchKey',
        })
      })

      it('answers 400 InvalidArgument for a version id that is not a CID', async () => {
        const key = 'versions-test/copy-bad-id.txt'
        const dst = 'versions-test/copy-bad-id-dst.txt'
        await putVersion(key, 'bad-id')

        // %01 cannot be echoed into an XML body and Postgres rejects %00.
        for (const id of ['%01x', '%00', 'abc']) {
          await expect(copyVersion(key, id, dst)).rejects.toMatchObject({
            $metadata: { httpStatusCode: 400 },
            name: 'InvalidArgument',
          })
        }
        await expect(
          s3Client.send(new HeadObjectCommand({ Bucket, Key: dst })),
        ).rejects.toMatchObject({ $metadata: { httpStatusCode: 404 } })
      })

      it('copies the current version by its id when it has no version row', async () => {
        // Keys written by a pre-#781 pod during that rollout have no row.
        const key = 'versions-test/copy-no-row.txt'
        const dst = 'versions-test/copy-no-row-dst.txt'
        const v = await putVersion(key, 'no-version-row')
        const db = await getDatabase()
        const deleted = await db.query(
          'DELETE FROM "S3".object_versions WHERE bucket = $1 AND "key" = $2',
          ['versions-test', 'copy-no-row.txt'],
        )
        expect(deleted.rowCount).toBe(1)

        const copy = await copyVersion(key, v.VersionId, dst)
        expect(copy.VersionId).toBe(v.VersionId)
        expect(await readBody(dst)).toEqual({
          body: 'no-version-row',
          etag: v.ETag,
        })
      })
    })

    describe('ListObjectVersions pagination', () => {
      const listPage = (
        Prefix: string,
        MaxKeys: number,
        KeyMarker?: string,
        VersionIdMarker?: string,
        Bucket = VBucket,
      ) =>
        s3Client.send(
          new ListObjectVersionsCommand({
            Bucket,
            Prefix,
            MaxKeys,
            KeyMarker,
            VersionIdMarker,
          }),
        )

      const listAllPages = async (
        Prefix: string,
        MaxKeys: number,
        Bucket = VBucket,
      ) => {
        const pages = [
          await listPage(Prefix, MaxKeys, undefined, undefined, Bucket),
        ]
        while (pages[pages.length - 1].IsTruncated && pages.length < 50) {
          const last = pages[pages.length - 1]
          pages.push(
            await listPage(
              Prefix,
              MaxKeys,
              last.NextKeyMarker,
              last.NextVersionIdMarker,
              Bucket,
            ),
          )
        }
        return pages
      }

      type Page = Awaited<ReturnType<typeof listPage>>
      const versionsOf = (pages: Page[]) =>
        pages.flatMap((p) => p.Versions ?? [])
      const markersOf = (pages: Page[]) =>
        pages.flatMap((p) => p.DeleteMarkers ?? [])

      it('pages a key with more versions than max-keys without losing or repeating one', async () => {
        const ids: string[] = []
        for (let i = 1; i <= 5; i++) {
          const put = await putVersion(
            'versions-test/paged-deep.txt',
            `paged-deep-${i}`,
          )
          ids.unshift(put.VersionId!)
        }

        const pages = await listAllPages('paged-deep.txt', 2)

        expect(pages.map((p) => (p.Versions ?? []).length)).toEqual([2, 2, 1])
        expect(versionsOf(pages).map((v) => v.VersionId)).toEqual(ids)
        expect(versionsOf(pages).map((v) => v.IsLatest)).toEqual([
          true,
          false,
          false,
          false,
          false,
        ])
        for (let i = 1; i < pages.length; i++) {
          expect(pages[i - 1].NextKeyMarker).toBe('paged-deep.txt')
          expect(pages[i].KeyMarker).toBe(pages[i - 1].NextKeyMarker)
          expect(pages[i].VersionIdMarker).toBe(
            pages[i - 1].NextVersionIdMarker,
          )
        }
        expect(pages[pages.length - 1].NextVersionIdMarker).toBeUndefined()
      })

      describe('a deleted key with a rewritten version, then another key', () => {
        let x: string, y: string, z: string, b1: string, b2: string
        beforeAll(async () => {
          x = (await putVersion('versions-test/paged-mixed/a.txt', 'px'))
            .VersionId!
          y = (await putVersion('versions-test/paged-mixed/a.txt', 'py'))
            .VersionId!
          await putVersion('versions-test/paged-mixed/a.txt', 'px')
          z = (await putVersion('versions-test/paged-mixed/a.txt', 'pz'))
            .VersionId!
          await s3Client.send(
            new DeleteObjectCommand({
              Bucket,
              Key: 'versions-test/paged-mixed/a.txt',
            }),
          )
          b1 = (await putVersion('versions-test/paged-mixed/b.txt', 'pb1'))
            .VersionId!
          b2 = (await putVersion('versions-test/paged-mixed/b.txt', 'pb2'))
            .VersionId!
        })

        it('lists the marker, then each version once, newest first', async () => {
          const [page] = await listAllPages('paged-mixed/', 1000)
          expect(page.IsTruncated).toBe(false)
          expect(
            (page.DeleteMarkers ?? []).map((m) => [m.Key, m.IsLatest]),
          ).toEqual([['paged-mixed/a.txt', true]])
          expect(
            (page.Versions ?? []).map((v) => [v.Key, v.VersionId, v.IsLatest]),
          ).toEqual([
            ['paged-mixed/a.txt', z, false],
            ['paged-mixed/a.txt', x, false],
            ['paged-mixed/a.txt', y, false],
            ['paged-mixed/b.txt', b2, true],
            ['paged-mixed/b.txt', b1, false],
          ])
        })

        it.each([1, 2, 3])(
          'returns the same entries %i at a time',
          async (maxKeys) => {
            const [whole] = await listAllPages('paged-mixed/', 1000)
            const pages = await listAllPages('paged-mixed/', maxKeys)

            for (const page of pages) {
              const entries =
                (page.Versions ?? []).length + (page.DeleteMarkers ?? []).length
              expect(entries).toBeLessThanOrEqual(maxKeys)
              expect(entries).toBeGreaterThan(0)
            }
            expect(versionsOf(pages)).toEqual(whole.Versions)
            expect(markersOf(pages)).toEqual(whole.DeleteMarkers)
          },
        )
      })

      it.each([
        { name: 'an empty key', bucket: 'versions-empty-key', key: '' },
        {
          name: 'a key with a carriage return',
          bucket: 'versions-cr-key',
          key: 'cr\rkey',
        },
      ])('pages past $name', async ({ bucket, key }) => {
        const first = await putVersion(`${bucket}/${key}`, 'first')
        const second = await putVersion(`${bucket}/${key}`, 'second')
        const other = await putVersion(`${bucket}/other`, 'other')
        const PagedBucket = `${BASE_PATH}/s3/${bucket}`

        const pages = await listAllPages('', 1, PagedBucket)
        expect(versionsOf(pages).map((v) => [v.Key, v.VersionId])).toEqual([
          [key, second.VersionId],
          [key, first.VersionId],
          ['other', other.VersionId],
        ])

        const objects = await s3Client.send(
          new ListObjectsV2Command({ Bucket: PagedBucket }),
        )
        expect(objects.Contents?.map((o) => o.Key)).toEqual([key, 'other'])
      })

      it('lists an empty key when key-marker is empty', async () => {
        await putVersion('versions-empty-marker/', 'x')
        const page = await listPage(
          '',
          1000,
          '',
          undefined,
          `${BASE_PATH}/s3/versions-empty-marker`,
        )
        expect(page.Versions?.map((v) => v.Key)).toEqual([''])
      })

      it.each([
        {
          query: 'version-id-marker=1',
          message:
            'A version-id marker cannot be specified without a key marker.',
        },
        {
          query: 'key-marker=a&version-id-marker=',
          message: 'A version-id marker cannot be empty.',
        },
        {
          query: 'key-marker=a&version-id-marker=abc',
          message: 'Invalid version id specified',
        },
        {
          query: 'key-marker=a&version-id-marker=9223372036854775808',
          message: 'Invalid version id specified',
        },
      ])('answers 400 InvalidArgument for $query', async ({ query, message }) => {
        const res = await fetch(`${VBucket}?versions&${query}`, {
          headers: { Authorization: PROBE_AUTH },
        })
        expect(res.status).toBe(400)
        const body = await res.text()
        expect(body).toContain('<Code>InvalidArgument</Code>')
        expect(body).toContain(`<Message>${message}</Message>`)
        expect(body).toContain('<ArgumentName>version-id-marker</ArgumentName>')
      })
    })
  })

  describe('Missing keys', () => {
    const MissingKey = 'this-key-was-never-uploaded-' + Date.now() + '.txt'

    it('GetObject on a missing key should return 404 NoSuchKey', async () => {
      const command = new GetObjectCommand({ Bucket, Key: MissingKey })
      // name comes from the <Code> in the body; a JSON error would leave the SDK
      // with an opaque failure it cannot map to NoSuchKey.
      await expect(s3Client.send(command)).rejects.toMatchObject({
        $metadata: { httpStatusCode: 404 },
        name: 'NoSuchKey',
      })
    })

    it('HeadObject on a missing key should return 404', async () => {
      const command = new HeadObjectCommand({ Bucket, Key: MissingKey })
      await expect(s3Client.send(command)).rejects.toMatchObject({
        $metadata: { httpStatusCode: 404 },
      })
    })

    it('answers a missing key with a parsable XML error document', async () => {
      const res = await fetch(`${BASE_PATH}/s3/default/${MissingKey}`, {
        headers: { Authorization: PROBE_AUTH },
      })
      expect(res.status).toBe(404)
      expect(res.headers.get('content-type')).toContain('application/xml')
      expect(await res.text()).toContain('<Code>NoSuchKey</Code>')
    })

    // \x19 is a control character XML 1.0 cannot represent, and the error
    // document echoes the key.
    const ControlCharKey = `missing-ctl\x19key-${Date.now()}.txt`

    it('GetObject on a missing key with an XML-illegal character returns 404 NoSuchKey', async () => {
      await expect(
        s3Client.send(new GetObjectCommand({ Bucket, Key: ControlCharKey })),
      ).rejects.toMatchObject({
        $metadata: { httpStatusCode: 404 },
        name: 'NoSuchKey',
      })
    })

    it('HeadObject on a missing key with an XML-illegal character returns 404', async () => {
      await expect(
        s3Client.send(new HeadObjectCommand({ Bucket, Key: ControlCharKey })),
      ).rejects.toMatchObject({ $metadata: { httpStatusCode: 404 } })
    })

    it('echoes an XML-illegal character in the key as U+FFFD', async () => {
      const res = await fetch(
        `${BASE_PATH}/s3/default/${encodeURIComponent(ControlCharKey)}`,
        { headers: { Authorization: PROBE_AUTH } },
      )
      expect(res.status).toBe(404)
      const body = await res.text()
      expect(body).toContain('<Code>NoSuchKey</Code>')
      expect(body).toContain(ControlCharKey.replace('\x19', '\uFFFD'))
    })
  })

  describe('Error documents echoing an XML-illegal character', () => {
    it.each<{
      op: string
      method: string
      path: string
      headers?: Record<string, string>
      status: number
      code: string
    }>([
      {
        op: 'GetObjectRetention of a missing key',
        method: 'GET',
        path: '/default/missing-ctl%19key?retention',
        status: 404,
        code: 'NoSuchKey',
      },
      {
        op: 'CopyObject from a missing source',
        method: 'PUT',
        path: '/default/copy-ctl-dst.txt',
        headers: { 'x-amz-copy-source': '/default/missing-ctl%19key' },
        status: 404,
        code: 'NoSuchKey',
      },
      {
        op: 'UploadPart with an unparsable partNumber',
        method: 'PUT',
        path: '/default/part-ctl.bin?uploadId=probe&partNumber=%19',
        status: 400,
        code: 'InvalidArgument',
      },
      {
        op: 'AbortMultipartUpload of an unknown upload id',
        method: 'DELETE',
        path: '/default/part-ctl.bin?uploadId=%19',
        status: 404,
        code: 'NoSuchUpload',
      },
    ])(
      '$op answers $status $code',
      async ({ method, path, headers, status, code }) => {
        const res = await fetch(`${BASE_PATH}/s3${path}`, {
          method,
          headers: { Authorization: PROBE_AUTH, ...headers },
        })
        expect(res.status).toBe(status)
        expect(await res.text()).toContain(`<Code>${code}</Code>`)
      },
    )
  })

  describe('Listing a key that contains U+FFFF', () => {
    beforeAll(async () => {
      await s3Client.send(
        new PutObjectCommand({
          Bucket,
          Key: 'nonchar-list/k\uFFFF',
          Body: Buffer.from('x'),
        }),
      )
    })

    it.each([
      { op: 'ListObjectsV2', query: 'list-type=2' },
      { op: 'ListObjectVersions', query: 'versions' },
    ])(
      '$op without encoding-type answers 400 InvalidArgument',
      async ({ query }) => {
        const res = await fetch(`${BASE_PATH}/s3/nonchar-list?${query}`, {
          headers: { Authorization: PROBE_AUTH },
        })
        expect(res.status).toBe(400)
        expect(await res.text()).toContain('<Code>InvalidArgument</Code>')
      },
    )

    it('ListObjectsV2 with encoding-type=url returns the key encoded', async () => {
      const res = await fetch(
        `${BASE_PATH}/s3/nonchar-list?list-type=2&encoding-type=url`,
        { headers: { Authorization: PROBE_AUTH } },
      )
      expect(res.status).toBe(200)
      expect(await res.text()).toContain('<Key>k%EF%BF%BF</Key>')
    })
  })

  // A listing echoes the prefix, the key-marker and a resume position, and each
  // can hold a character XML cannot carry.
  describe('Listing values echoed into the response', () => {
    const EchoBucket = `${BASE_PATH}/s3/echo-list`
    const LISTINGS = [
      { op: 'ListObjectsV2', query: 'list-type=2' },
      { op: 'ListObjectVersions', query: 'versions' },
    ]
    const list = (query: string) =>
      fetch(`${EchoBucket}?${query}`, {
        headers: { Authorization: PROBE_AUTH },
      })

    beforeAll(async () => {
      for (const Key of ['echo-list/d/\x01', 'echo-list/e.txt']) {
        await s3Client.send(
          new PutObjectCommand({ Bucket, Key, Body: Buffer.from('x') }),
        )
      }
    })

    it('ListObjectsV2 pages on from a key XML cannot carry', async () => {
      // d/\x01 folds into d/ and is the last key page 1 reads, so page 1's
      // token names it.
      const page1 = await s3Client.send(
        new ListObjectsV2Command({
          Bucket: EchoBucket,
          Delimiter: '/',
          MaxKeys: 1,
        }),
      )
      expect(page1.CommonPrefixes?.map((p) => p.Prefix)).toEqual(['d/'])
      expect(page1.IsTruncated).toBe(true)

      const page2 = await s3Client.send(
        new ListObjectsV2Command({
          Bucket: EchoBucket,
          Delimiter: '/',
          MaxKeys: 1,
          ContinuationToken: page1.NextContinuationToken,
        }),
      )
      expect(page2.Contents?.map((c) => c.Key)).toEqual(['e.txt'])
      expect(page2.IsTruncated).toBe(false)
    })

    it('ListObjectsV2 pages on past a folder that fills the database batch', async () => {
      // With a delimiter, max-keys=1 reads 110 rows, so 110 keys under d/ fill
      // the batch and page 1 resumes from d/ + U+FFFF.
      const FoldBucket = `${BASE_PATH}/s3/fold-list`
      const keys = [
        ...Array.from(
          { length: 110 },
          (_, i) => `fold-list/d/${String(i).padStart(3, '0')}`,
        ),
        'fold-list/e.txt',
      ]
      for (let i = 0; i < keys.length; i += 10) {
        await Promise.all(
          keys.slice(i, i + 10).map((Key) =>
            s3Client.send(
              new PutObjectCommand({ Bucket, Key, Body: Buffer.from('x') }),
            ),
          ),
        )
      }

      const page1 = await s3Client.send(
        new ListObjectsV2Command({
          Bucket: FoldBucket,
          Delimiter: '/',
          MaxKeys: 1,
        }),
      )
      expect(page1.CommonPrefixes?.map((p) => p.Prefix)).toEqual(['d/'])
      expect(page1.IsTruncated).toBe(true)

      const page2 = await s3Client.send(
        new ListObjectsV2Command({
          Bucket: FoldBucket,
          Delimiter: '/',
          MaxKeys: 1,
          ContinuationToken: page1.NextContinuationToken,
        }),
      )
      expect(page2.CommonPrefixes ?? []).toEqual([])
      expect(page2.Contents?.map((c) => c.Key)).toEqual(['e.txt'])
      expect(page2.IsTruncated).toBe(false)
    }, 120_000)

    it('ListObjectsV2 pages in byte order, returning a folder once', async () => {
      const OrderBucket = `${BASE_PATH}/s3/order-list`
      for (const Key of [
        'order-list/photos/a.jpg',
        'order-list/photos.zip',
        'order-list/photos/z.jpg',
      ]) {
        await s3Client.send(
          new PutObjectCommand({ Bucket, Key, Body: Buffer.from('x') }),
        )
      }

      const entries: string[] = []
      let ContinuationToken: string | undefined
      do {
        const page = await s3Client.send(
          new ListObjectsV2Command({
            Bucket: OrderBucket,
            Delimiter: '/',
            MaxKeys: 1,
            ContinuationToken,
          }),
        )
        entries.push(
          ...(page.Contents ?? []).map((c) => c.Key!),
          ...(page.CommonPrefixes ?? []).map((p) => p.Prefix!),
        )
        ContinuationToken = page.IsTruncated
          ? page.NextContinuationToken
          : undefined
      } while (ContinuationToken && entries.length < 5)
      expect(entries).toEqual(['photos.zip', 'photos/'])
    })

    it.each(LISTINGS)(
      '$op without encoding-type answers 400 for a prefix XML cannot carry',
      async ({ query }) => {
        const res = await list(`${query}&max-keys=0&prefix=%01`)
        expect(res.status).toBe(400)
        expect(await res.text()).toContain(
          '<ArgumentName>encoding-type</ArgumentName>',
        )
      },
    )

    it.each(LISTINGS)(
      '$op with encoding-type=url echoes that prefix encoded',
      async ({ query }) => {
        const res = await list(
          `${query}&max-keys=0&prefix=%01&encoding-type=url`,
        )
        expect(res.status).toBe(200)
        expect(await res.text()).toContain('<Prefix>%01</Prefix>')
      },
    )

    it('ListObjectVersions with encoding-type=url echoes the key-marker encoded', async () => {
      const res = await list('versions&key-marker=d%2F%01&encoding-type=url')
      expect(res.status).toBe(200)
      const body = await res.text()
      expect(body).toContain('<KeyMarker>d%2F%01</KeyMarker>')
      expect(body).toContain('<Key>e.txt</Key>')
    })

    it('ListObjectVersions without encoding-type answers 400 for that key-marker', async () => {
      const res = await list('versions&key-marker=d%2F%01')
      expect(res.status).toBe(400)
      expect(await res.text()).toContain(
        '<ArgumentName>encoding-type</ArgumentName>',
      )
    })
  })

  describe('Multipart upload of a key holding an XML-illegal character', () => {
    const MpuKey = `mpu-ctl\x19key-${Date.now()}.bin`
    const EchoedKey = MpuKey.replace('\x19', '�')
    const mpuUrl = `${BASE_PATH}/s3/default/${encodeURIComponent(MpuKey)}`
    const headers = { Authorization: PROBE_AUTH }

    it('creates and completes, echoing the key with U+FFFD and storing it unchanged', async () => {
      const created = await fetch(`${mpuUrl}?uploads`, {
        method: 'POST',
        headers,
      })
      expect(created.status).toBe(200)
      const createdBody = await created.text()
      expect(createdBody).toContain(`<Key>${EchoedKey}</Key>`)
      const uploadId = /<UploadId>([^<]+)<\/UploadId>/.exec(createdBody)![1]

      const part = await fetch(`${mpuUrl}?partNumber=1&uploadId=${uploadId}`, {
        method: 'PUT',
        headers,
        body: 'part-one',
      })
      expect(part.status).toBe(200)

      const completed = await fetch(`${mpuUrl}?uploadId=${uploadId}`, {
        method: 'POST',
        headers,
        body: `<CompleteMultipartUpload><Part><PartNumber>1</PartNumber><ETag>${part.headers.get('etag')}</ETag></Part></CompleteMultipartUpload>`,
      })
      expect(completed.status).toBe(200)
      const completedBody = await completed.text()
      expect(completedBody).toContain(`<Key>${EchoedKey}</Key>`)
      expect(completedBody).toContain(`<Location>${mpuUrl}</Location>`)

      const stored = await s3Client.send(
        new GetObjectCommand({ Bucket, Key: MpuKey }),
      )
      expect(await stored.Body!.transformToString()).toBe('part-one')
    })
  })

  describe('A bucket name holding an XML-illegal character', () => {
    const probe = (method: string, path: string) =>
      fetch(`${BASE_PATH}/s3${path}`, {
        method,
        headers: { Authorization: PROBE_AUTH },
        body: method === 'PUT' ? 'x' : undefined,
      })

    it.each([
      { op: 'PutObject', method: 'PUT', path: '/bad%19bucket/file.txt' },
      {
        op: 'CreateMultipartUpload',
        method: 'POST',
        path: '/bad%19bucket/file.txt?uploads',
      },
      { op: 'GetObject', method: 'GET', path: '/bad%19bucket/file.txt' },
      {
        op: 'ListObjectsV2',
        method: 'GET',
        path: '/bad%19bucket?list-type=2&encoding-type=url',
      },
      {
        op: 'ListObjectVersions',
        method: 'GET',
        path: '/bad%19bucket?versions&encoding-type=url',
      },
    ])('$op answers 400 InvalidBucketName', async ({ method, path }) => {
      const res = await probe(method, path)
      expect(res.status).toBe(400)
      expect(await res.text()).toContain('<Code>InvalidBucketName</Code>')
    })

    it('creates no such bucket, so ListBuckets still answers', async () => {
      const result = await s3Client.send(new ListBucketsCommand({}))
      const names = result.Buckets!.map((b) => b.Name)
      expect(names).toContain('default')
      expect(names).not.toContain('bad\x19bucket')
    })

    it('still stores a slash-less path holding one as a key in the default bucket', async () => {
      const put = await probe('PUT', '/bucketless-ctl%19key')
      expect(put.status).toBe(200)
      const head = await probe('HEAD', '/default/bucketless-ctl%19key')
      expect(head.status).toBe(200)
    })
  })

  // Postgres cannot store NUL in text, so no bucket, key or upload id holds one.
  describe('NUL in a request', () => {
    const COMPLETE_BODY =
      '<CompleteMultipartUpload><Part><PartNumber>1</PartNumber><ETag>"0"</ETag></Part></CompleteMultipartUpload>'

    it.each<{
      op: string
      method: string
      path: string
      headers?: Record<string, string>
      body?: string
      status: number
      code: string
      argument?: string
    }>([
      {
        op: 'GetObject of such a key',
        method: 'GET',
        path: '/default/nul%00key',
        status: 400,
        code: 'InvalidURI',
      },
      {
        op: 'PutObject of such a key',
        method: 'PUT',
        path: '/default/nul%00key',
        body: 'x',
        status: 400,
        code: 'InvalidURI',
      },
      {
        op: 'DeleteObject of such a key',
        method: 'DELETE',
        path: '/default/nul%00key',
        status: 400,
        code: 'InvalidURI',
      },
      {
        op: 'CreateMultipartUpload of such a key',
        method: 'POST',
        path: '/default/nul%00key?uploads',
        status: 400,
        code: 'InvalidURI',
      },
      {
        op: 'GetObjectRetention of such a key',
        method: 'GET',
        path: '/default/nul%00key?retention',
        status: 400,
        code: 'InvalidURI',
      },
      {
        op: 'ListObjectsV2 of such a bucket',
        method: 'GET',
        path: '/nul%00bucket?list-type=2',
        status: 400,
        code: 'InvalidURI',
      },
      {
        op: 'ListObjectsV2 with such a prefix',
        method: 'GET',
        path: '/default?list-type=2&prefix=a%00b',
        status: 400,
        code: 'InvalidArgument',
        argument: 'prefix',
      },
      {
        op: 'ListObjectsV2 with such a prefix and encoding-type=url',
        method: 'GET',
        path: '/default?list-type=2&prefix=a%00b&encoding-type=url',
        status: 400,
        code: 'InvalidArgument',
        argument: 'prefix',
      },
      {
        op: 'ListObjectsV2 with a continuation token naming such a key',
        method: 'GET',
        path: '/default?list-type=2&continuation-token=AA',
        status: 400,
        code: 'InvalidArgument',
        argument: 'continuation-token',
      },
      {
        op: 'ListObjectVersions with such a prefix',
        method: 'GET',
        path: '/default?versions&prefix=a%00b&encoding-type=url',
        status: 400,
        code: 'InvalidArgument',
        argument: 'prefix',
      },
      {
        op: 'ListObjectVersions with such a key-marker',
        method: 'GET',
        path: '/default?versions&key-marker=a%00b&encoding-type=url',
        status: 400,
        code: 'InvalidArgument',
        argument: 'key-marker',
      },
      {
        op: 'CopyObject from such a key',
        method: 'PUT',
        path: '/default/copy-nul-dst.txt',
        headers: { 'x-amz-copy-source': '/default/nul%00key' },
        status: 400,
        code: 'InvalidArgument',
        argument: 'x-amz-copy-source',
      },
      {
        op: 'UploadPart with such an upload id',
        method: 'PUT',
        path: '/default/part-nul.bin?uploadId=%00&partNumber=1',
        body: 'x',
        status: 404,
        code: 'NoSuchUpload',
      },
      {
        op: 'UploadPart with such an upload id sent twice',
        method: 'PUT',
        path: '/default/part-nul.bin?uploadId=%00&uploadId=%00&partNumber=1',
        body: 'x',
        status: 404,
        code: 'NoSuchUpload',
      },
      {
        op: 'CompleteMultipartUpload with such an upload id',
        method: 'POST',
        path: '/default/part-nul.bin?uploadId=%00',
        body: COMPLETE_BODY,
        status: 404,
        code: 'NoSuchUpload',
      },
      {
        op: 'AbortMultipartUpload with such an upload id',
        method: 'DELETE',
        path: '/default/part-nul.bin?uploadId=%00',
        status: 404,
        code: 'NoSuchUpload',
      },
    ])(
      '$op answers $status $code',
      async ({ method, path, headers, body, status, code, argument }) => {
        const res = await fetch(`${BASE_PATH}/s3${path}`, {
          method,
          headers: { Authorization: PROBE_AUTH, ...headers },
          body,
        })
        expect(res.status).toBe(status)
        const text = await res.text()
        expect(text).toContain(`<Code>${code}</Code>`)
        if (argument) {
          expect(text).toContain(`<ArgumentName>${argument}</ArgumentName>`)
        }
      },
    )

    it('HeadObject of such a key answers 400', async () => {
      const res = await fetch(`${BASE_PATH}/s3/default/nul%00key`, {
        method: 'HEAD',
        headers: { Authorization: PROBE_AUTH },
      })
      expect(res.status).toBe(400)
    })
  })

  it('UploadPart with a repeated uploadId answers 404 NoSuchUpload, echoing neither', async () => {
    const res = await fetch(
      `${BASE_PATH}/s3/default/part-twice.bin?uploadId=a&uploadId=b&partNumber=1`,
      { method: 'PUT', headers: { Authorization: PROBE_AUTH }, body: 'x' },
    )
    expect(res.status).toBe(404)
    const body = await res.text()
    expect(body).toContain('<Code>NoSuchUpload</Code>')
    expect(body).not.toContain('<UploadId>')
  })

  // These remain unimplemented and must return 501, never reach a write handler.
  describe('Unsupported operations return 501 NotImplemented', () => {
    it('ListParts is rejected (must not finalise the upload)', async () => {
      // A real, in-progress upload so a misroute would actually complete it.
      const created = await s3Client.send(
        new CreateMultipartUploadCommand({ Bucket, Key: 'listparts-probe.bin' }),
      )
      await expect(
        s3Client.send(
          new ListPartsCommand({
            Bucket,
            Key: 'listparts-probe.bin',
            UploadId: created.UploadId!,
          }),
        ),
      ).rejects.toMatchObject({ $metadata: { httpStatusCode: 501 } })
    })

    it('ListMultipartUploads is rejected', async () => {
      await expect(
        s3Client.send(new ListMultipartUploadsCommand({ Bucket })),
      ).rejects.toMatchObject({ $metadata: { httpStatusCode: 501 } })
    })

    // UploadPartCopy (a multipart part sourced from another object, used by
    // rclone's server-side copy of very large files) must 501, NOT be misrouted
    // to UploadPart — which would read an empty body and corrupt the object.
    it('UploadPartCopy is rejected with 501 (not misrouted to UploadPart)', async () => {
      const created = await s3Client.send(
        new CreateMultipartUploadCommand({ Bucket, Key: 'uploadpartcopy.bin' }),
      )
      await expect(
        s3Client.send(
          new UploadPartCopyCommand({
            Bucket,
            Key: 'uploadpartcopy.bin',
            UploadId: created.UploadId!,
            PartNumber: 1,
            CopySource: `${Key}`,
          }),
        ),
      ).rejects.toMatchObject({ $metadata: { httpStatusCode: 501 } })
    })
  })

  describe('Metadata handled correctly', () => {
    const ThirdKey = 'test3.txt'

    it('should be able to upload an object with compression and encryption', async () => {
      const command = new PutObjectCommand({
        Bucket,
        Key: ThirdKey,
        Body,
        Metadata: {
          compression: 'ZLIB',
          encryption: 'AES_256_GCM',
        },
      })

      const result = await s3Client.send(command)
      expect(result.ETag).toMatch(MD5_ETAG_RE)
    })

    it('should return MD5 ETag and CID header on HeadObject', async () => {
      const command = new HeadObjectCommand({
        Bucket,
        Key: ThirdKey,
      })

      const result = await s3Client.send(command)

      expect(result.Metadata?.compression).toBe('ZLIB')
      expect(result.Metadata?.encryption).toBe('AES_256_GCM')
      // ETag must be a quoted MD5, not a CID
      expect(result.ETag).toMatch(MD5_ETAG_RE)
      // CID must be present in the custom header
      expect(result.Metadata?.cid).toBeDefined()
    })

    // HeadObject must return 200 with the headers GET would send. A prior
    // 204 stripped Content-Length/Content-Type; Last-Modified was never set.
    it('should return ContentLength, ContentType and LastModified on HeadObject', async () => {
      // `Key`/`Body` is a plain (uncompressed, unencrypted) object.
      const result = await s3Client.send(new HeadObjectCommand({ Bucket, Key }))

      expect(result.ContentLength).toBe(Body.length)
      expect(result.LastModified).toBeInstanceOf(Date)
      expect(result.ContentType).toBeTruthy()
    })
  })

  // Raw HTTP requests that mimic the AWS CLI / botocore, which (unlike the JS
  // SDK used above) does NOT send the `x-id` query param for GetObject/
  // PutObject and sends object bodies with no Content-Type header. These guard
  // two regressions:
  //   1. getS3Method must fall back to the HTTP method (GET->GetObject,
  //      PUT->PutObject) when `x-id` is absent — otherwise dispatch returns
  //      "Method not found".
  //   2. The request body must be read as raw bytes regardless of Content-Type;
  //      a missing Content-Type previously left req.body as {} and broke
  //      uploads deep in the IPLD chunker.
  describe('Raw HTTP requests (AWS CLI style: no x-id, no Content-Type)', () => {
    const S3_BASE = `${BASE_PATH}/s3`
    // handleS3Auth only needs an Authorization header containing
    // `Credential=<alphanumeric>/`; AuthManager is mocked to return `user`.
    const AUTH =
      'AWS4-HMAC-SHA256 Credential=clitestkey/20200101/us-east-1/s3/aws4_request, SignedHeaders=host, Signature=deadbeef'

    // Passing a Uint8Array/Buffer body to fetch leaves Content-Type unset,
    // reproducing the AWS CLI's behaviour. No `x-id` query param is added.
    const rawS3 = (method: string, path: string, body?: Uint8Array) =>
      fetch(`${S3_BASE}${path}`, {
        method,
        headers: { Authorization: AUTH },
        // Cast: TS 5.7 types Buffer/Uint8Array as Uint8Array<ArrayBufferLike>,
        // which doesn't structurally match the DOM BodyInit union. A binary
        // body still sends with no Content-Type, which is the point here.
        body: body as unknown as BodyInit | undefined,
      })

    const CliBody = Buffer.from('hello from the aws cli')

    it('PutObject without x-id/Content-Type stores the object', async () => {
      const res = await rawS3('PUT', '/cli-test/hello.txt', CliBody)
      expect(res.status).toBe(200)
      expect(res.headers.get('etag')).toMatch(MD5_ETAG_RE)
    }, 15_000)

    it('GetObject without x-id returns the exact bytes', async () => {
      const res = await rawS3('GET', '/cli-test/hello.txt')
      expect(res.status).toBe(200)
      const got = Buffer.from(await res.arrayBuffer())
      expect(got).toEqual(CliBody)
    }, 15_000)

    it('ignores a forged internal content-encoding stash header', async () => {
      // The server stashes a real Content-Encoding on a request-scoped side
      // channel (not on req.headers), so no header is a trusted internal channel.
      // A client sending this made-up header directly must be ignored — it is
      // just an unknown header, never persisted or re-emitted as the object's
      // Content-Encoding (which would advertise an encoding untied to the bytes).
      const key = '/cli-test/forged-encoding.txt'
      const put = await fetch(`${S3_BASE}${key}`, {
        method: 'PUT',
        headers: {
          Authorization: AUTH,
          'x-autonomys-stashed-content-encoding': 'gzip',
        },
        body: Buffer.from('plain bytes') as unknown as BodyInit,
      })
      expect(put.status).toBe(200)

      const get = await fetch(`${S3_BASE}${key}`, {
        method: 'GET',
        headers: { Authorization: AUTH },
      })
      expect(get.status).toBe(200)
      expect(get.headers.get('content-encoding')).toBeNull()
      expect(Buffer.from(await get.arrayBuffer())).toEqual(
        Buffer.from('plain bytes'),
      )
    }, 15_000)

    it('multipart upload via raw requests round-trips (the original 500)', async () => {
      const key = '/cli-test/mpu.bin'
      const part1 = Buffer.from('AAAAAAAAAAAAAAAA')
      const part2 = Buffer.from('BBBBBBBBBBBBBBBB')

      const create = await rawS3('POST', `${key}?uploads`)
      expect(create.status).toBe(200)
      const uploadId = (await create.text()).match(
        /<UploadId>([^<]+)<\/UploadId>/,
      )?.[1]
      expect(uploadId).toBeDefined()

      // Parts must be uploaded sequentially (the chunker enforces ordering).
      const up1 = await rawS3(
        'PUT',
        `${key}?partNumber=1&uploadId=${uploadId}`,
        part1,
      )
      expect(up1.status).toBe(200)
      const etag1 = up1.headers.get('etag')!
      expect(etag1).toMatch(MD5_ETAG_RE)

      const up2 = await rawS3(
        'PUT',
        `${key}?partNumber=2&uploadId=${uploadId}`,
        part2,
      )
      expect(up2.status).toBe(200)
      const etag2 = up2.headers.get('etag')!

      // The part list in the body is used only to compute the composite ETag.
      const completeBody = Buffer.from(
        '<CompleteMultipartUpload>' +
          `<Part><ETag>${etag1}</ETag><PartNumber>1</PartNumber></Part>` +
          `<Part><ETag>${etag2}</ETag><PartNumber>2</PartNumber></Part>` +
          '</CompleteMultipartUpload>',
      )
      const complete = await rawS3(
        'POST',
        `${key}?uploadId=${uploadId}`,
        completeBody,
      )
      expect(complete.status).toBe(200)
      expect(complete.headers.get('etag')).toMatch(MULTIPART_ETAG_RE)

      const get = await rawS3('GET', key)
      expect(get.status).toBe(200)
      const got = Buffer.from(await get.arrayBuffer())
      expect(got).toEqual(Buffer.concat([part1, part2]))
    }, 30_000)
  })

  // The S3 namespace is scoped per user: (owner, bucket, key). Two users can
  // each own the same (bucket, key) with no contention — the first-writer-wins
  // squatting / 403 behaviour of a global namespace is gone — and neither can
  // see or affect the other's key.
  describe('Per-user namespace isolation', () => {
    // The suite's `s3Client` authenticates as `user`; clientB uses a second key
    // that resolves to a second user.
    const userBKey = 'b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0'
    let userB: typeof user
    let clientB: S3Client
    const IsoKey = 'iso-test/shared.txt'

    beforeAll(async () => {
      userB = createMockUser()
      await AccountsUseCases.getOrCreateAccount(userB)
      // Resolve the API key to distinct principals so A and B are separate.
      // handleAuth calls getUserFromAccessToken(provider, accessToken); the
      // access token is the SigV4 access-key id, so key off the second arg.
      jest
        .spyOn(AuthManager, 'getUserFromAccessToken')
        .mockImplementation((_provider, accessToken) =>
          Promise.resolve(accessToken === userBKey ? userB : user),
        )
      clientB = new S3Client({
        region: 'us-east-1',
        endpoint: `${BASE_PATH}/s3`,
        credentials: { accessKeyId: userBKey, secretAccessKey: '' },
        bucketEndpoint: true,
      })
    })

    afterAll(() => {
      // Restore the single-user mock for any later suites.
      jest.spyOn(AuthManager, 'getUserFromAccessToken').mockResolvedValue(user)
    })

    it('two users can own the same (bucket, key) independently', async () => {
      await s3Client.send(
        new PutObjectCommand({ Bucket, Key: IsoKey, Body: Buffer.from('A owns this') }),
      )
      await clientB.send(
        new PutObjectCommand({ Bucket, Key: IsoKey, Body: Buffer.from('B owns a different thing') }),
      )

      const aGet = await s3Client.send(
        new GetObjectCommand({ Bucket, Key: IsoKey }),
      )
      const bGet = await clientB.send(
        new GetObjectCommand({ Bucket, Key: IsoKey }),
      )
      expect(Buffer.from(await aGet.Body!.transformToByteArray()).toString()).toBe(
        'A owns this',
      )
      expect(Buffer.from(await bGet.Body!.transformToByteArray()).toString()).toBe(
        'B owns a different thing',
      )
    })

    it('one user deleting their key does not affect the other', async () => {
      await s3Client.send(new DeleteObjectCommand({ Bucket, Key: IsoKey }))

      // A's key is gone…
      await expect(
        s3Client.send(new GetObjectCommand({ Bucket, Key: IsoKey })),
      ).rejects.toMatchObject({ $metadata: { httpStatusCode: 404 } })
      // …but B's identically-named key is untouched.
      const bGet = await clientB.send(
        new GetObjectCommand({ Bucket, Key: IsoKey }),
      )
      expect(Buffer.from(await bGet.Body!.transformToByteArray()).toString()).toBe(
        'B owns a different thing',
      )
    })
  })

  // S3 reads of objects up to the anonymous download cap are free, like any
  // anonymous read. Larger objects are read as the caller and charged to their
  // download credits; the anonymous path used to refuse them with a 402, even to
  // their owner. The cap is lowered here so small fixtures sit either side of it.
  describe('Reads over the anonymous cap are charged to the caller', () => {
    const CAP = 1024
    const anonymousCap = config.params.maxAnonymousDownloadSize
    const fixtures = {
      small: { key: 'credits-test/small.bin', body: randomBytes(100) },
      atCap: { key: 'credits-test/at-cap.bin', body: randomBytes(CAP) },
      overCap: { key: 'credits-test/over-cap.bin', body: randomBytes(CAP + 1) },
      large: { key: 'credits-test/large.bin', body: randomBytes(64 * 1024) },
    }
    const cids = {} as Record<keyof typeof fixtures, string>
    // Two versions of one key, one either side of the cap.
    const VersionedKey = 'credits-test/versioned.bin'
    const LargeVersionBody = randomBytes(32 * 1024)
    const SmallVersionBody = randomBytes(200)
    let largeVersion: string
    let smallVersion: string

    let checkCredits: jest.SpiedFunction<
      typeof AccountsUseCases.getPendingCreditsByUserAndType
    >
    let charge: jest.SpiedFunction<typeof AccountsUseCases.registerInteraction>
    let buildStream: jest.SpiedFunction<typeof downloadService.download>

    const get = (
      Key: string,
      extra: { Range?: string; VersionId?: string } = {},
    ) => s3Client.send(new GetObjectCommand({ Bucket, Key, ...extra }))

    const expectCharged = (bytes: number, cid: string) => {
      expect(charge).toHaveBeenCalledTimes(1)
      expect(charge).toHaveBeenCalledWith(
        expect.objectContaining({ oauthUserId: user.oauthUserId }),
        InteractionType.Download,
        BigInt(bytes),
        cid,
      )
    }

    // Uploads are charged through registerInteraction too, so every fixture is
    // written before the spies exist.
    beforeAll(async () => {
      config.params.maxAnonymousDownloadSize = CAP
      for (const [name, { key, body }] of Object.entries(fixtures)) {
        const put = await s3Client.send(
          new PutObjectCommand({ Bucket, Key: key, Body: body }),
        )
        cids[name as keyof typeof fixtures] = put.VersionId!
      }
      const v1 = await s3Client.send(
        new PutObjectCommand({
          Bucket,
          Key: VersionedKey,
          Body: LargeVersionBody,
        }),
      )
      const v2 = await s3Client.send(
        new PutObjectCommand({
          Bucket,
          Key: VersionedKey,
          Body: SmallVersionBody,
        }),
      )
      largeVersion = v1.VersionId!
      smallVersion = v2.VersionId!
    }, 30_000)

    // Restored one by one: restoreAllMocks would also drop the suite's
    // AuthManager and Rabbit mocks.
    beforeEach(() => {
      checkCredits = jest.spyOn(
        AccountsUseCases,
        'getPendingCreditsByUserAndType',
      )
      charge = jest.spyOn(AccountsUseCases, 'registerInteraction')
      buildStream = jest.spyOn(downloadService, 'download')
    })

    afterEach(() => {
      checkCredits.mockRestore()
      charge.mockRestore()
      buildStream.mockRestore()
    })

    afterAll(() => {
      config.params.maxAnonymousDownloadSize = anonymousCap
    })

    it('serves an object under the cap without consulting credits, even with none left', async () => {
      checkCredits.mockResolvedValue(0)

      const result = await get(fixtures.small.key)

      expect(result.$metadata.httpStatusCode).toBe(200)
      expect(Buffer.from(await result.Body!.transformToByteArray())).toEqual(
        fixtures.small.body,
      )
      expect(checkCredits).not.toHaveBeenCalled()
      expect(charge).not.toHaveBeenCalled()
    }, 15_000)

    it('serves an object exactly at the cap for free', async () => {
      const result = await get(fixtures.atCap.key)

      expect(result.$metadata.httpStatusCode).toBe(200)
      expect(Buffer.from(await result.Body!.transformToByteArray())).toEqual(
        fixtures.atCap.body,
      )
      expect(charge).not.toHaveBeenCalled()
    }, 15_000)

    it('charges an object one byte over the cap', async () => {
      const result = await get(fixtures.overCap.key)

      expect(result.$metadata.httpStatusCode).toBe(200)
      expect(Buffer.from(await result.Body!.transformToByteArray())).toEqual(
        fixtures.overCap.body,
      )
      expectCharged(CAP + 1, cids.overCap)
    }, 15_000)

    it('serves a large object in full to its owner and charges its size', async () => {
      const result = await get(fixtures.large.key)

      expect(result.$metadata.httpStatusCode).toBe(200)
      expect(result.ContentLength).toBe(fixtures.large.body.length)
      expect(Buffer.from(await result.Body!.transformToByteArray())).toEqual(
        fixtures.large.body,
      )
      expectCharged(fixtures.large.body.length, cids.large)
    }, 15_000)

    it('charges a ranged read of a large object only for the range, even one under the cap', async () => {
      const result = await get(fixtures.large.key, { Range: 'bytes=1000-1999' })

      expect(result.$metadata.httpStatusCode).toBe(206)
      expect(result.ContentRange).toBe(
        `bytes 1000-1999/${fixtures.large.body.length}`,
      )
      expect(result.ContentLength).toBe(1000)
      expect(Buffer.from(await result.Body!.transformToByteArray())).toEqual(
        fixtures.large.body.subarray(1000, 2000),
      )
      expectCharged(1000, cids.large)
    }, 15_000)

    it('answers HeadObject on a large object without checking credits, charging, or building a stream', async () => {
      const head = await s3Client.send(
        new HeadObjectCommand({ Bucket, Key: fixtures.large.key }),
      )

      expect(head.$metadata.httpStatusCode).toBe(200)
      expect(head.ContentLength).toBe(fixtures.large.body.length)
      expect(checkCredits).not.toHaveBeenCalled()
      expect(charge).not.toHaveBeenCalled()
      expect(buildStream).not.toHaveBeenCalled()
    }, 15_000)

    it('answers a large read the caller cannot pay for with 402 PaymentRequired XML', async () => {
      checkCredits.mockResolvedValue(0)

      await expect(get(fixtures.large.key)).rejects.toMatchObject({
        $metadata: { httpStatusCode: 402 },
        Code: 'PaymentRequired',
        message: 'Insufficient credits to process download',
        $response: {
          headers: {
            'content-type': expect.stringContaining('application/xml'),
          },
        },
      })
      // Not retried, and refused before a stream was built or anything charged.
      expect(checkCredits).toHaveBeenCalledTimes(1)
      expect(buildStream).not.toHaveBeenCalled()
      expect(charge).not.toHaveBeenCalled()
    }, 15_000)

    it('charges a versioned read of a version over the cap', async () => {
      const result = await get(VersionedKey, { VersionId: largeVersion })

      expect(result.$metadata.httpStatusCode).toBe(200)
      expect(result.VersionId).toBe(largeVersion)
      expect(Buffer.from(await result.Body!.transformToByteArray())).toEqual(
        LargeVersionBody,
      )
      expectCharged(LargeVersionBody.length, largeVersion)
    }, 15_000)

    it('serves a versioned read of a version under the cap for free', async () => {
      const result = await get(VersionedKey, { VersionId: smallVersion })

      expect(result.$metadata.httpStatusCode).toBe(200)
      expect(result.VersionId).toBe(smallVersion)
      expect(Buffer.from(await result.Body!.transformToByteArray())).toEqual(
        SmallVersionBody,
      )
      expect(charge).not.toHaveBeenCalled()
    }, 15_000)
  })

  // Issue #815: an unresolvable chunk used to be discovered only after 200 +
  // headers had been sent, which the client reports as `INTERNAL_ERROR; received
  // from peer`: no status, no S3 error body, no way to tell "retry me" from
  // "permanently broken".
  describe('an object whose chunk cannot be resolved', () => {
    const UnresolvableKey = 'unresolvable-chunk.bin'

    it('answers 503 ServiceUnavailable with an S3 error body, not a stall', async () => {
      // Big enough to be chunked, so this exercises the batch resolution path.
      const body = randomBytes(256 * 1024)
      const put = await s3Client.send(
        new PutObjectCommand({ Bucket, Key: UnresolvableKey, Body: body }),
      )
      expect(put.ETag).toMatch(MD5_ETAG_RE)

      const head = await s3Client.send(
        new HeadObjectCommand({ Bucket, Key: UnresolvableKey }),
      )
      const objectCid = head.Metadata?.cid as string
      expect(objectCid).toBeDefined()

      const metadata = await ObjectUseCases.getMetadata(objectCid)
      if (metadata.isErr()) throw new Error('no metadata')
      const value = metadata.value
      if (value.type !== 'file') throw new Error('not a file')
      expect(value.chunks.length).toBeGreaterThan(1)

      // Make one chunk genuinely unresolvable. The migration has not run (the
      // task queue is mocked), so the blockstore is the only copy; dropping it
      // leaves the CID in neither table, which is what a real unservable object
      // looks like once the read race is closed.
      const doomed = value.chunks[value.chunks.length - 1].cid
      const db = await getDatabase()
      const deleted = await db.query(
        'DELETE FROM uploads.blockstore WHERE cid = $1',
        [doomed],
      )
      expect(deleted.rowCount).toBeGreaterThan(0)

      await expect(
        s3Client.send(new GetObjectCommand({ Bucket, Key: UnresolvableKey })),
      ).rejects.toMatchObject({
        // A parseable, retryable S3 error — the point of the fix. Not SlowDown:
        // that is a throttling signal and the AWS SDK's adaptive retry mode would
        // shrink its client-wide rate limiter over one unservable object.
        $metadata: { httpStatusCode: 503 },
        Code: 'ServiceUnavailable',
        message: 'The object is temporarily unavailable. Please retry.',
        $response: { headers: { 'retry-after': '1' } },
      })
    }, 30_000)
  })

  // #892: a caller's own reference for the customer an object is for, recorded
  // with the upload's interactions and never returned as object metadata.
  describe('customer reference (x-amz-meta-customer-reference)', () => {
    const referencesOf = async (cid: string) => {
      const db = await getDatabase()
      const result = await db.query<{ customer_reference: string | null }>(
        'SELECT customer_reference FROM interactions WHERE cid = $1',
        [cid],
      )
      return result.rows.map((r) => r.customer_reference)
    }

    const cidOf = async (Key: string) => {
      const head = await s3Client.send(new HeadObjectCommand({ Bucket, Key }))
      expect(head.Metadata).not.toHaveProperty('customer-reference')
      return head.Metadata!.cid
    }

    it('PutObject records it on the interaction', async () => {
      const Key = 'customer-reference/put.bin'
      await s3Client.send(
        new PutObjectCommand({
          Bucket,
          Key,
          Body: randomBytes(64),
          Metadata: { 'customer-reference': 'cust:put-1' },
        }),
      )
      expect(await referencesOf(await cidOf(Key))).toEqual(['cust:put-1'])
    })

    it('PutObject without one records NULL', async () => {
      const Key = 'customer-reference/none.bin'
      await s3Client.send(
        new PutObjectCommand({ Bucket, Key, Body: randomBytes(64) }),
      )
      expect(await referencesOf(await cidOf(Key))).toEqual([null])
    })

    it('a multipart upload records the one sent when it was created', async () => {
      const Key = 'customer-reference/multipart.bin'
      const { UploadId } = await s3Client.send(
        new CreateMultipartUploadCommand({
          Bucket,
          Key,
          Metadata: { 'customer-reference': 'cust-multipart' },
        }),
      )
      const { ETag } = await s3Client.send(
        new UploadPartCommand({
          Bucket,
          Key,
          UploadId,
          PartNumber: 1,
          Body: randomBytes(64),
        }),
      )
      await s3Client.send(
        new CompleteMultipartUploadCommand({
          Bucket,
          Key,
          UploadId,
          MultipartUpload: { Parts: [{ ETag, PartNumber: 1 }] },
        }),
      )
      expect(await referencesOf(await cidOf(Key))).toEqual(['cust-multipart'])
    })

    const invalid = {
      Bucket,
      Key: 'customer-reference/invalid.bin',
      Metadata: { 'customer-reference': 'not valid' },
    }
    const rejectedAsInvalid = {
      $metadata: { httpStatusCode: 400 },
      name: 'InvalidArgument',
    }

    it('PutObject answers 400 InvalidArgument for an invalid one', async () => {
      await expect(
        s3Client.send(
          new PutObjectCommand({ ...invalid, Body: randomBytes(64) }),
        ),
      ).rejects.toMatchObject(rejectedAsInvalid)
    })

    it('CreateMultipartUpload answers 400 InvalidArgument for an invalid one', async () => {
      await expect(
        s3Client.send(new CreateMultipartUploadCommand(invalid)),
      ).rejects.toMatchObject(rejectedAsInvalid)
    })
  })
})
