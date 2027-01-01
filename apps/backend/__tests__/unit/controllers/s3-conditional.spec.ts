import { describe, it, expect, jest, beforeAll, afterAll, beforeEach, afterEach } from '@jest/globals'
import { request, Server } from 'http'
import { AddressInfo } from 'net'
import { ok } from 'neverthrow'
import { createDownloadApp } from '../../../src/app/apis/downloadApp.js'
import {
  ownershipRepository,
  s3ObjectMappingsRepository,
} from '../../../src/infrastructure/repositories/index.js'
import { S3UseCases } from '../../../src/core/s3/index.js'
import { UploadsUseCases } from '../../../src/core/uploads/uploads.js'
import { AuthManager } from '../../../src/infrastructure/services/auth/index.js'
import { createMockUser } from '../../utils/mocks.js'

/* eslint-disable @typescript-eslint/no-explicit-any */

// Real handlers and real S3 use cases; only repositories and the upload pipeline
// are stubbed, so the preconditions are decided by production code.
describe('S3 conditional request headers', () => {
  let server: Server

  const send = (
    method: string,
    path: string,
    headers: Record<string, string>,
    body?: string,
  ) =>
    new Promise<{ status?: number; headers: Record<string, unknown>; text: string }>(
      (resolve, reject) => {
        const { port } = server.address() as AddressInfo
        const req = request(
          {
            host: '127.0.0.1',
            port,
            method,
            path,
            headers: {
              Authorization:
                'AWS4-HMAC-SHA256 Credential=testkey/20200101/us-east-1/s3/aws4_request, SignedHeaders=host, Signature=0',
              ...(body === undefined
                ? {}
                : { 'Content-Length': String(Buffer.byteLength(body)) }),
              ...headers,
            },
          },
          (res) => {
            const chunks: Buffer[] = []
            res.on('data', (chunk: Buffer) => chunks.push(chunk))
            res.on('end', () =>
              resolve({
                status: res.statusCode,
                headers: res.headers,
                text: Buffer.concat(chunks).toString(),
              }),
            )
          },
        )
        req.on('error', reject)
        req.end(body)
      },
    )

  const put = (headers: Record<string, string>, body = 'hello') =>
    send('PUT', '/s3/my-bucket/file.txt', headers, body)

  const existingRow = {
    bucket: 'my-bucket',
    key: 'file.txt',
    cid: 'cid-existing',
    md5: '11111111111111111111111111111111',
    mtime: null,
    metadata: null,
    ownerOauthProvider: 'google',
    ownerOauthUserId: 'user-1',
    createdAt: new Date('2026-01-01T00:00:00Z'),
    updatedAt: new Date('2026-01-01T00:00:00Z'),
  }

  beforeAll(async () => {
    server = createDownloadApp().listen(0, '127.0.0.1')
    await new Promise((resolve) => server.once('listening', resolve))
  })

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve))
  })

  beforeEach(() => {
    jest.restoreAllMocks()
    jest.spyOn(AuthManager, 'getUserFromAccessToken').mockResolvedValue(createMockUser())
    jest
      .spyOn(s3ObjectMappingsRepository, 'withContentLock')
      .mockImplementation(((
        _p: string,
        _u: string,
        _c: string,
        _m: string,
        fn: any,
      ) => fn({})) as any)
    jest.spyOn(s3ObjectMappingsRepository, 'createMapping').mockResolvedValue({
      bucket: 'my-bucket',
      key: 'file.txt',
      cid: 'cid-new',
      md5: '22222222222222222222222222222222',
    } as any)
    jest.spyOn(s3ObjectMappingsRepository, 'findVersionByCid').mockResolvedValue(null)
    jest.spyOn(ownershipRepository, 'restoreIfDeleted').mockResolvedValue(false)
    jest
      .spyOn(UploadsUseCases, 'createFileUpload')
      .mockResolvedValue({ id: 'upload-1' } as any)
    jest.spyOn(UploadsUseCases, 'uploadChunk').mockResolvedValue(ok({}) as any)
    jest.spyOn(UploadsUseCases, 'completeUpload').mockResolvedValue('cid-new')
    jest.spyOn(UploadsUseCases, 'abortUpload').mockResolvedValue(undefined as any)
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  it('refuses If-None-Match: * for a key that already exists, before uploading', async () => {
    jest.spyOn(s3ObjectMappingsRepository, 'findByKey').mockResolvedValue(existingRow as any)
    const uploadSpy = jest.spyOn(UploadsUseCases, 'createFileUpload')
    const mappingSpy = jest.spyOn(s3ObjectMappingsRepository, 'createMapping')

    const response = await put({ 'If-None-Match': '*' })

    expect(response.status).toBe(412)
    expect(response.text).toContain('PreconditionFailed')
    expect(uploadSpy).not.toHaveBeenCalled()
    expect(mappingSpy).not.toHaveBeenCalled()
  })

  it('creates the key when If-None-Match: * names one that does not exist', async () => {
    jest.spyOn(s3ObjectMappingsRepository, 'findByKey').mockResolvedValue(null as any)
    const mappingSpy = jest.spyOn(s3ObjectMappingsRepository, 'createMapping')

    const response = await put({ 'If-None-Match': '*' })

    expect(response.status).toBe(200)
    // The precondition travels to the statement that writes, which decides again.
    const call = mappingSpy.mock.calls[0] as unknown[]
    expect(call[call.length - 1]).toEqual(
      expect.objectContaining({ ifNoneMatch: '*' }),
    )
  })

  it('refuses a stale If-Match', async () => {
    jest.spyOn(s3ObjectMappingsRepository, 'findByKey').mockResolvedValue(existingRow as any)

    const response = await put({
      'If-Match': '"00000000000000000000000000000000"',
    })

    expect(response.status).toBe(412)
  })

  it('accepts a matching If-Match', async () => {
    jest.spyOn(s3ObjectMappingsRepository, 'findByKey').mockResolvedValue(existingRow as any)

    const response = await put({
      'If-Match': '"11111111111111111111111111111111"',
    })

    expect(response.status).toBe(200)
  })

  it('answers 412 when the mapping write rejects the precondition, and aborts the upload', async () => {
    // The early check passes (no row yet) and the row appears before the write:
    // the statement's own predicate is what has to catch this.
    jest.spyOn(s3ObjectMappingsRepository, 'findByKey').mockResolvedValue(null)
    jest.spyOn(s3ObjectMappingsRepository, 'createMapping').mockResolvedValue(null as any)
    const abortSpy = jest.spyOn(UploadsUseCases, 'abortUpload')

    const response = await put({ 'If-None-Match': '*' })

    expect(response.status).toBe(412)
    // The bytes that were uploaded must not be left behind with no key.
    expect(abortSpy).toHaveBeenCalledWith(expect.anything(), 'upload-1')
  })

  it('answers 304 to a GET whose If-None-Match matches the current ETag', async () => {
    jest.spyOn(S3UseCases, 'getObject').mockResolvedValue(
      ok({
        metadata: { size: 5n },
        startDownload: async () => {
          throw new Error('the body must not be requested for a 304')
        },
        byteRange: undefined,
        cid: 'cid-existing',
        etag: '"11111111111111111111111111111111"',
        lastModified: new Date('2026-01-01T00:00:00Z'),
        mtime: null,
        objectMetadata: null,
      }) as any,
    )

    const response = await send('GET', '/s3/my-bucket/file.txt', {
      'If-None-Match': '"11111111111111111111111111111111"',
    })

    expect(response.status).toBe(304)
    expect(response.headers['etag']).toBe('"11111111111111111111111111111111"')
  })

  it('answers 304 to a GET whose If-Modified-Since is not older than the object', async () => {
    jest.spyOn(S3UseCases, 'getObject').mockResolvedValue(
      ok({
        metadata: { size: 5n },
        startDownload: async () => {
          throw new Error('the body must not be requested for a 304')
        },
        byteRange: undefined,
        cid: 'cid-existing',
        etag: '"11111111111111111111111111111111"',
        lastModified: new Date('2026-01-01T00:00:00Z'),
        mtime: null,
        objectMetadata: null,
      }) as any,
    )

    const response = await send('GET', '/s3/my-bucket/file.txt', {
      'If-Modified-Since': new Date('2026-01-02T00:00:00Z').toUTCString(),
    })

    expect(response.status).toBe(304)
  })
})
