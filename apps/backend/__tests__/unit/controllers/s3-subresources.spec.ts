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
import { Request } from 'express'
import { Server } from 'http'
import { AddressInfo } from 'net'
import { createDownloadApp } from '../../../src/app/apis/downloadApp.js'
import { getS3Method } from '../../../src/app/controllers/s3/http.js'
import { S3UseCases } from '../../../src/core/s3/index.js'
import { AuthManager } from '../../../src/infrastructure/services/auth/index.js'
import { createMockUser } from '../../utils/mocks.js'

// Written out rather than imported, so a key dropped from the source fails here.
const SUBRESOURCES = [
  'abac',
  'accelerate',
  'acl',
  'analytics',
  'annotation',
  'attributes',
  'cors',
  'default-storage-class',
  'delete',
  'encryption',
  'intelligent-tiering',
  'inventory',
  'legal-hold',
  'lifecycle',
  'location',
  'logging',
  'metadataAnnotationTable',
  'metadataConfiguration',
  'metadataInventoryTable',
  'metadataJournalTable',
  'metadataTable',
  'metrics',
  'notification',
  'object-lock',
  'ownershipControls',
  'part',
  'policy',
  'policyStatus',
  'publicAccessBlock',
  'renameObject',
  'replication',
  'requestPayment',
  'restore',
  'retention',
  'select',
  'session',
  'tagging',
  'torrent',
  'uploads',
  'versioning',
  'versions',
  'website',
]

const SUPPORTED: Record<string, string[]> = {
  GET: ['legal-hold', 'object-lock', 'retention', 'versioning', 'versions'],
  POST: ['uploads'],
}

describe('S3 subresources without an implementation', () => {
  let server: Server
  let useCases: jest.SpiedFunction<() => unknown>[]

  const send = (method: string, path: string, headers = {}) =>
    fetch(
      `http://127.0.0.1:${(server.address() as AddressInfo).port}/s3${path}`,
      {
        method,
        headers: {
          Authorization:
            'AWS4-HMAC-SHA256 Credential=testkey/20200101/us-east-1/s3/aws4_request, SignedHeaders=host, Signature=0',
          ...headers,
        },
        ...(method === 'PUT' && { body: '<Tagging/>' }),
      },
    )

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
    const target = S3UseCases as unknown as Record<string, () => unknown>
    useCases = Object.keys(target).map((name) =>
      jest.spyOn(target, name).mockImplementation(() => {
        throw new Error(`${name} was called`)
      }),
    )
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  const expectRefused = async (
    method: string,
    path: string,
    headers?: Record<string, string>,
  ) => {
    const response = await send(method, path, headers)
    expect(`${method} ${path} ${response.status}`).toBe(`${method} ${path} 501`)
    const body = await response.text()
    if (method !== 'HEAD') {
      expect(body).toContain('<Code>NotImplemented</Code>')
    }
    useCases.forEach((useCase) => expect(useCase).not.toHaveBeenCalled())
  }

  it.each(['GET', 'HEAD', 'PUT', 'POST', 'DELETE'])(
    'answers 501 to %s on an object and on a bucket, reaching no use case',
    async (method) => {
      for (const subresource of SUBRESOURCES) {
        if (SUPPORTED[method]?.includes(subresource)) continue
        await expectRefused(method, `/bucket/key?${subresource}`)
        await expectRefused(method, `/bucket?${subresource}`)
      }
    },
  )

  it('answers 501 when other parameters or a copy source come with it', async () => {
    await expectRefused('DELETE', '/bucket/key?tagging&versionId=v1')
    await expectRefused('GET', '/bucket/key?acl&versionId=v1')
    await expectRefused('PUT', '/bucket/key?tagging=&x-id=PutObjectTagging')
    await expectRefused('PUT', '/bucket?metrics&id=config-1')
    await expectRefused('PUT', '/bucket/key?acl', {
      'x-amz-copy-source': '/bucket/other',
    })
  })

  it('answers 501 when parameters of a supported operation come with it', async () => {
    const part = 'uploadId=upload-1&partNumber=1'
    await expectRefused('PUT', `/bucket/key?tagging&${part}`)
    await expectRefused('PUT', `/bucket/key?retention&${part}`)
    await expectRefused('DELETE', '/bucket/key?tagging&uploadId=upload-1')
    await expectRefused('POST', '/bucket/key?uploads&acl')
    await expectRefused('POST', '/bucket/key?uploadId=upload-1&acl')
    await expectRefused('GET', '/bucket?list-type=2&acl')
    await expectRefused('GET', '/bucket?versions&acl')
  })

  it('answers 501 at the endpoint root instead of listing buckets', async () => {
    await expectRefused('GET', '/?uploads')
    await expectRefused('GET', '/?location')
    await expectRefused('GET', '/?versioning')
    await expectRefused('PUT', '/?tagging')
  })

  it.each(['/', '/?acl', '/?uploads', '/bucket?acl', '/bucket/key?acl'])(
    'answers 403 to an unsigned GET %s',
    async (path) => {
      const response = await send('GET', path, { Authorization: '' })
      expect(response.status).toBe(403)
      expect(await response.text()).toContain('<Code>AccessDenied</Code>')
    },
  )
})

describe('getS3Method on requests that name no subresource', () => {
  const method = (verb: string, query: string) =>
    getS3Method({
      method: verb,
      query: Object.fromEntries(new URLSearchParams(query)),
      headers: {},
    } as unknown as Request)

  it.each([
    ['GET', 'versionId=v1', 'GetObject'],
    ['GET', 'partNumber=1', 'GetObject'],
    ['GET', 'response-content-type=text/plain&response-expires=0', 'GetObject'],
    ['GET', 'x-id=GetObject', 'GetObject'],
    [
      'GET',
      'X-Amz-Algorithm=a&X-Amz-Credential=c&X-Amz-Signature=s',
      'GetObject',
    ],
    [
      'GET',
      'list-type=2&prefix=acl&delimiter=/&fetch-owner=true',
      'ListObjectsV2',
    ],
    ['GET', 'versions&prefix=tagging&key-marker=k', 'ListObjectVersions'],
    ['HEAD', 'versionId=v1&partNumber=1', 'HeadObject'],
    ['PUT', 'x-id=PutObject', 'PutObject'],
    ['PUT', 'uploadId=u&partNumber=1&x-id=UploadPart', 'UploadPart'],
    ['DELETE', 'x-id=DeleteObject', 'DeleteObject'],
    ['DELETE', 'versionId=v1', 'DeleteObjectVersion'],
    // S3 matches subresources by their exact case.
    ['GET', 'ACL', 'GetObject'],
    ['GET', 'unknown=1', 'GetObject'],
    ['PUT', 'unknown=1', 'PutObject'],
    ['DELETE', 'unknown=1', 'DeleteObject'],
  ])('%s ?%s is %s', (verb, query, operation) => {
    expect(method(verb, query)).toBe(operation)
  })
})
