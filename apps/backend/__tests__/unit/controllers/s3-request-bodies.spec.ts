import {
  describe,
  it,
  expect,
  jest,
  beforeAll,
  afterAll,
  beforeEach,
  afterEach,
} from '@jest/globals'
import { request, Server } from 'http'
import { AddressInfo } from 'net'
import { deflateSync, gzipSync } from 'zlib'
import { ok } from 'neverthrow'
import { createDownloadApp } from '../../../src/app/apis/downloadApp.js'
import { S3UseCases } from '../../../src/core/s3/index.js'
import { AuthManager } from '../../../src/infrastructure/services/auth/index.js'
import { createMockUser } from '../../utils/mocks.js'

const MIB = 1024 * 1024
const ETAG = '"0cc175b9c0f1b6a831c399e269772661"'
const PART_LIST = `<CompleteMultipartUpload><Part><PartNumber>1</PartNumber><ETag>${ETAG}</ETag></Part></CompleteMultipartUpload>`

const REQUESTS = {
  PutObject: ['PUT', '/bucket/key'],
  UploadPart: ['PUT', '/bucket/key?uploadId=upload-1&partNumber=1'],
  CopyObject: ['PUT', '/bucket/key'],
  CreateMultipartUpload: ['POST', '/bucket/key?uploads'],
  CompleteMultipartUpload: ['POST', '/bucket/key?uploadId=upload-1'],
  GetObject: ['GET', '/bucket/key'],
  DeleteObject: ['DELETE', '/bucket/key'],
  // Answered 501.
  PostObject: ['POST', '/bucket/key'],
}

describe('S3 request bodies', () => {
  let server: Server

  // Not fetch, which allows no body on a GET.
  const send = (
    operation: keyof typeof REQUESTS,
    body: Buffer,
    headers: Record<string, string> = {},
  ) =>
    new Promise<{ status?: number; contentType?: string; text: string }>(
      (resolve, reject) => {
        const [method, path] = REQUESTS[operation]
        const { port } = server.address() as AddressInfo
        const req = request(
          {
            host: '127.0.0.1',
            port,
            method,
            path: `/s3${path}`,
            headers: {
              Authorization:
                'AWS4-HMAC-SHA256 Credential=testkey/20200101/us-east-1/s3/aws4_request, SignedHeaders=host, Signature=0',
              'Content-Length': String(body.length),
              ...headers,
            },
          },
          (res) => {
            const chunks: Buffer[] = []
            res.on('data', (chunk) => chunks.push(chunk))
            res.on('end', () =>
              resolve({
                status: res.statusCode,
                contentType: res.headers['content-type'],
                text: Buffer.concat(chunks).toString(),
              }),
            )
          },
        )
        req.on('error', reject)
        req.end(body)
      },
    )

  const partListOfSize = (bytes: number) =>
    Buffer.from(PART_LIST.padEnd(bytes, ' '))

  let putObject: jest.SpiedFunction<typeof S3UseCases.putObject>
  let uploadPart: jest.SpiedFunction<typeof S3UseCases.uploadPart>
  let completeUpload: jest.SpiedFunction<
    typeof S3UseCases.completeMultipartUpload
  >
  let deleteObject: jest.SpiedFunction<typeof S3UseCases.deleteObject>

  beforeAll(async () => {
    server = createDownloadApp().listen(0, '127.0.0.1')
    await new Promise((resolve) => server.once('listening', resolve))
  })

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve))
  })

  beforeEach(() => {
    jest
      .spyOn(AuthManager, 'getUserFromAccessToken')
      .mockResolvedValue(createMockUser())
    putObject = jest
      .spyOn(S3UseCases, 'putObject')
      .mockResolvedValue(ok({ ETag: ETAG, Cid: 'cid' }))
    uploadPart = jest
      .spyOn(S3UseCases, 'uploadPart')
      .mockResolvedValue(ok({ ETag: ETAG }))
    completeUpload = jest
      .spyOn(S3UseCases, 'completeMultipartUpload')
      .mockResolvedValue(
        ok({ Bucket: 'bucket', Key: 'key', ETag: ETAG, Cid: 'cid' }),
      )
    deleteObject = jest
      .spyOn(S3UseCases, 'deleteObject')
      .mockResolvedValue(ok({ deleteMarker: true, versionId: 'version' }))
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  describe('size', () => {
    it('reads a part list of exactly 4 MiB', async () => {
      const response = await send(
        'CompleteMultipartUpload',
        partListOfSize(4 * MIB),
      )
      expect(response.status).toBe(200)
      expect(completeUpload.mock.calls[0][1].Parts).toEqual([
        { PartNumber: 1, ETag: ETAG },
      ])
    })

    it.each([
      'CompleteMultipartUpload',
      'GetObject',
      'DeleteObject',
      'PostObject',
    ] as const)('answers 413 to %s over 4 MiB', async (operation) => {
      const response = await send(operation, partListOfSize(4 * MIB + 1))
      expect(response.status).toBe(413)
      expect(response.contentType).toContain('application/xml')
      expect(response.text).toContain('<Code>EntityTooLarge</Code>')
      expect(completeUpload).not.toHaveBeenCalled()
      expect(deleteObject).not.toHaveBeenCalled()
    })

    it('still answers 501 to an unsupported operation with an ordinary body', async () => {
      const response = await send('PostObject', Buffer.from('x'))
      expect(response.status).toBe(501)
      expect(response.text).toContain('<Code>NotImplemented</Code>')
    })

    it('reads 200 MiB for PutObject and UploadPart, and no more', async () => {
      const body = Buffer.alloc(200 * MIB)
      expect((await send('PutObject', body)).status).toBe(200)
      expect(putObject.mock.calls[0][1].Body).toHaveLength(200 * MIB)
      putObject.mockClear()
      expect((await send('UploadPart', body)).status).toBe(200)
      expect(uploadPart.mock.calls[0][1].Body).toHaveLength(200 * MIB)
      uploadPart.mockClear()

      const over = Buffer.alloc(200 * MIB + 1)
      expect((await send('PutObject', over)).status).toBe(413)
      expect((await send('UploadPart', over)).status).toBe(413)
      expect(putObject).not.toHaveBeenCalled()
      expect(uploadPart).not.toHaveBeenCalled()
    }, 30_000)
  })

  describe.each([
    ['gzip', gzipSync],
    ['deflate', deflateSync],
  ])('Content-Encoding: %s', (encoding, compress) => {
    const encoded = compress(PART_LIST)
    const headers = { 'Content-Encoding': encoding }

    it.each(['CompleteMultipartUpload', 'DeleteObject'] as const)(
      'is refused on %s',
      async (operation) => {
        const response = await send(operation, encoded, headers)
        expect(response.status).toBe(501)
        expect(response.contentType).toContain('application/xml')
        expect(response.text).toContain('<Code>NotImplemented</Code>')
        expect(completeUpload).not.toHaveBeenCalled()
        expect(deleteObject).not.toHaveBeenCalled()
      },
    )

    it('is stored with the bytes as sent by PutObject and UploadPart', async () => {
      expect((await send('PutObject', encoded, headers)).status).toBe(200)
      const put = putObject.mock.calls[0][1]
      expect(encoded.equals(put.Body)).toBe(true)
      expect(put.Metadata).toMatchObject({ contentEncoding: encoding })

      expect((await send('UploadPart', encoded, headers)).status).toBe(200)
      expect(encoded.equals(uploadPart.mock.calls[0][1].Body)).toBe(true)
    })

    it('is kept as metadata by CreateMultipartUpload and CopyObject', async () => {
      const create = jest
        .spyOn(S3UseCases, 'createMultipartUpload')
        .mockResolvedValue(
          ok({ UploadId: 'upload-1', Bucket: 'bucket', Key: 'key' }),
        )
      const copy = jest
        .spyOn(S3UseCases, 'copyObject')
        .mockResolvedValue(
          ok({ ETag: ETAG, LastModified: new Date(), Cid: 'cid' }),
        )
      const empty = Buffer.alloc(0)

      const created = await send('CreateMultipartUpload', empty, headers)
      expect(created.status).toBe(200)
      expect(create.mock.calls[0][1].Metadata).toMatchObject({
        contentEncoding: encoding,
      })

      const copied = await send('CopyObject', empty, {
        ...headers,
        'x-amz-copy-source': '/bucket/source',
        'x-amz-metadata-directive': 'REPLACE',
      })
      expect(copied.status).toBe(200)
      expect(copy.mock.calls[0][1].Metadata).toMatchObject({
        contentEncoding: encoding,
      })
    })
  })

  it.each(['PutObject', 'UploadPart', 'CompleteMultipartUpload'] as const)(
    'refuses aws-chunked framing on %s',
    async (operation) => {
      const response = await send(operation, Buffer.from(PART_LIST), {
        'Content-Encoding': 'aws-chunked',
      })
      expect(response.status).toBe(501)
      expect(response.text).toContain('<Code>NotImplemented</Code>')
      expect(putObject).not.toHaveBeenCalled()
      expect(uploadPart).not.toHaveBeenCalled()
      expect(completeUpload).not.toHaveBeenCalled()
    },
  )
})
