import {
  describe,
  it,
  expect,
  jest,
  beforeAll,
  afterAll,
  afterEach,
} from '@jest/globals'
import express from 'express'
import http, { IncomingHttpHeaders, Server } from 'http'
import { AddressInfo } from 'net'
import { randomBytes } from 'crypto'
import { PassThrough, Readable } from 'stream'
import { deflateSync } from 'zlib'
import { ok } from 'neverthrow'
import { DownloadMetadata } from '@autonomys/file-server'
import { objectController } from '../../../src/app/controllers/object.js'
import { ObjectUseCases } from '../../../src/core/index.js'
import { isValidZlibHeader } from '../../../src/shared/utils/downloadStream.js'

interface RawHttpResponse {
  status: number
  headers: IncomingHttpHeaders
  body: Buffer
}

const rawGet = (
  port: number,
  path: string,
  headers: Record<string, string> = {},
): Promise<RawHttpResponse> =>
  new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method: 'GET',
        headers,
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          }),
        )
        res.on('error', reject)
      },
    )
    req.on('error', reject)
    req.end()
  })

describe('GET /objects/:id/public decompression handling', () => {
  let server: Server
  let port: number

  beforeAll(async () => {
    const app = express()
    app.use('/objects', objectController)
    server = app.listen(0)
    await new Promise((resolve) => server.once('listening', resolve))
    port = (server.address() as AddressInfo).port
  })

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve))
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  const mockPublicDownload = (
    metadata: DownloadMetadata,
    startDownload: () => Promise<Readable>,
  ) => {
    jest
      .spyOn(ObjectUseCases, 'downloadPublishedObject')
      .mockResolvedValue(ok({ metadata, startDownload }))
  }

  const baseMetadata = (
    overrides: Partial<DownloadMetadata> = {},
  ): DownloadMetadata => ({
    type: 'file',
    name: 'photo.png',
    mimeType: 'image/png',
    size: BigInt(128),
    isCompressed: true,
    isEncrypted: false,
    ...overrides,
  })

  it('inflates compressed objects server-side for subresource requests (Sec-Fetch-Dest: image)', async () => {
    const plain = Buffer.from('PNG-binary-payload-for-img-tag')
    const compressed = deflateSync(plain)

    mockPublicDownload(
      baseMetadata({ size: BigInt(plain.length) }),
      async () => Readable.from([compressed]),
    )

    const res = await rawGet(port, '/objects/pub-img/public', {
      'sec-fetch-dest': 'image',
      'sec-fetch-mode': 'no-cors',
    })

    expect(res.status).toBe(200)
    expect(res.headers['content-type']).toBe('image/png')
    expect(res.headers['content-encoding']).toBeUndefined()
    expect(res.headers['content-security-policy']).toBe(
      'sandbox allow-downloads',
    )
    expect(res.body).toEqual(plain)
  })

  it('inflates compressed objects server-side for CORS fetch() requests', async () => {
    const plain = Buffer.from(JSON.stringify({ hello: 'autonomys' }))
    const compressed = deflateSync(plain)

    mockPublicDownload(
      baseMetadata({
        name: 'data.json',
        mimeType: 'application/json',
        size: BigInt(plain.length),
      }),
      async () => Readable.from([compressed]),
    )

    const res = await rawGet(port, '/objects/pub-json/public', {
      'sec-fetch-dest': 'empty',
      'sec-fetch-mode': 'cors',
    })

    expect(res.status).toBe(200)
    expect(res.headers['content-type']).toMatch(/^application\/json\b/)
    expect(res.headers['content-encoding']).toBeUndefined()
    expect(JSON.parse(res.body.toString('utf8'))).toEqual({
      hello: 'autonomys',
    })
  })

  it('preserves Content-Encoding: deflate and streams raw ZLIB bytes on document navigation', async () => {
    const plain = Buffer.from('<html><body>hello</body></html>')
    const compressed = deflateSync(plain)

    mockPublicDownload(
      baseMetadata({
        name: 'index.html',
        mimeType: 'text/html',
        size: BigInt(plain.length),
      }),
      async () => Readable.from([compressed]),
    )

    const res = await rawGet(port, '/objects/pub-doc/public', {
      'sec-fetch-dest': 'document',
      'sec-fetch-mode': 'navigate',
    })

    expect(res.status).toBe(200)
    expect(res.headers['content-encoding']).toBe('deflate')
    expect(res.body).toEqual(compressed)
  })

  it('does not inflate server-side when ignoreEncoding=true is passed', async () => {
    const plain = Buffer.from('caller-will-decompress-this')
    const compressed = deflateSync(plain)

    mockPublicDownload(
      baseMetadata({
        name: 'payload.bin',
        mimeType: 'application/octet-stream',
        size: BigInt(plain.length),
      }),
      async () => Readable.from([compressed]),
    )

    const res = await rawGet(
      port,
      '/objects/pub-raw/public?ignoreEncoding=true',
      {
        'sec-fetch-dest': 'empty',
        'sec-fetch-mode': 'cors',
      },
    )

    expect(res.status).toBe(200)
    expect(res.headers['content-encoding']).toBeUndefined()
    expect(res.body).toEqual(compressed)
  })

  it('falls back to raw bytes without crashing when metadata claims compression but data is not valid ZLIB', async () => {
    const rawUncompressed = Buffer.from('plain text misflagged as compressed')

    mockPublicDownload(
      baseMetadata({
        name: 'note.txt',
        mimeType: 'text/plain',
        size: BigInt(rawUncompressed.length),
      }),
      async () => Readable.from([rawUncompressed]),
    )

    const res = await rawGet(port, '/objects/pub-misflagged/public', {
      'sec-fetch-dest': 'empty',
      'sec-fetch-mode': 'cors',
    })

    expect(res.status).toBe(200)
    expect(res.headers['content-encoding']).toBeUndefined()
    expect(res.body).toEqual(rawUncompressed)
  })

  it('inflates valid ZLIB streams even when the first emitted chunk is a single byte', async () => {
    const plain = Buffer.from('split-first-byte-zlib-stream')
    const compressed = deflateSync(plain)

    mockPublicDownload(
      baseMetadata({
        name: 'split.txt',
        mimeType: 'text/plain',
        size: BigInt(plain.length),
      }),
      async () =>
        Readable.from([compressed.subarray(0, 1), compressed.subarray(1)]),
    )

    const res = await rawGet(port, '/objects/pub-split/public', {
      'sec-fetch-dest': 'empty',
      'sec-fetch-mode': 'cors',
    })

    expect(res.status).toBe(200)
    expect(res.body).toEqual(plain)
  })

  it('inflates a multi-chunk stream that is still open after the header peek', async () => {
    const plain = randomBytes(256 * 1024)
    const compressed = deflateSync(plain)

    mockPublicDownload(baseMetadata(), async () => {
      const source = new PassThrough()
      source.write(compressed.subarray(0, 1024))
      setImmediate(() => source.end(compressed.subarray(1024)))
      return source
    })

    const res = await rawGet(port, '/objects/pub-chunks/public', {
      'sec-fetch-dest': 'image',
      'sec-fetch-mode': 'no-cors',
    })

    expect(res.status).toBe(200)
    expect(res.body.equals(plain)).toBe(true)
  })

  it('streams uncompressed files unchanged', async () => {
    const plain = Buffer.from('uncompressed-file-contents')

    mockPublicDownload(
      baseMetadata({
        name: 'plain.txt',
        mimeType: 'text/plain',
        size: BigInt(plain.length),
        isCompressed: false,
      }),
      async () => Readable.from([plain]),
    )

    const res = await rawGet(port, '/objects/pub-plain/public', {
      'sec-fetch-dest': 'empty',
      'sec-fetch-mode': 'cors',
    })

    expect(res.status).toBe(200)
    expect(res.headers['content-encoding']).toBeUndefined()
    expect(res.headers['content-length']).toBe(String(plain.length))
    expect(res.body).toEqual(plain)
  })

  it('streams encrypted compressed files unchanged without inflating', async () => {
    const ciphertext = deflateSync(Buffer.from('ciphertext-looking-like-zlib'))

    mockPublicDownload(
      baseMetadata({
        name: 'secret.bin',
        mimeType: 'application/octet-stream',
        size: BigInt(ciphertext.length),
        isCompressed: true,
        isEncrypted: true,
      }),
      async () => Readable.from([ciphertext]),
    )

    const res = await rawGet(port, '/objects/pub-enc/public', {
      'sec-fetch-dest': 'empty',
      'sec-fetch-mode': 'cors',
    })

    expect(res.status).toBe(200)
    expect(res.headers['content-type']).toBe('application/octet-stream')
    expect(res.headers['content-encoding']).toBeUndefined()
    expect(res.body).toEqual(ciphertext)
  })

  it('returns 500 JSON when the stream errors before headers are sent during ZLIB header peek', async () => {
    mockPublicDownload(baseMetadata(), async () => {
      return new Readable({
        read() {
          this.destroy(new Error('upstream read failure'))
        },
      })
    })

    const res = await rawGet(port, '/objects/pub-err/public', {
      'sec-fetch-dest': 'empty',
      'sec-fetch-mode': 'cors',
    })

    expect(res.status).toBe(500)
    // The file's own representation headers must not label the JSON error.
    expect(res.headers['content-type']).toMatch(/^application\/json\b/)
    expect(res.headers['content-disposition']).toBeUndefined()
    expect(JSON.parse(res.body.toString('utf8'))).toEqual({
      error: 'Failed to stream data',
      details: 'upstream read failure',
    })
  })

  it('returns 500 JSON when the source stream failed before it was handed over', async () => {
    mockPublicDownload(baseMetadata(), async () => {
      const failed = new PassThrough()
      failed.on('error', () => {})
      failed.destroy(new Error('upstream gone'))
      // Let the error and close events fire before the controller listens.
      await new Promise((resolve) => setImmediate(resolve))
      return failed
    })

    const res = await rawGet(port, '/objects/pub-failed/public', {
      'sec-fetch-dest': 'image',
      'sec-fetch-mode': 'no-cors',
    })

    expect(res.status).toBe(500)
    expect(JSON.parse(res.body.toString('utf8'))).toEqual({
      error: 'Failed to stream data',
      details: 'upstream gone',
    })
  })

  it('destroys the source stream when the client left before streaming started', async () => {
    const compressed = deflateSync(randomBytes(256 * 1024))
    const source = new PassThrough()
    source.on('error', () => {})
    source.write(compressed.subarray(0, 1024))
    source.write(compressed.subarray(1024))

    let markStarted!: () => void
    const started = new Promise<void>((resolve) => (markStarted = resolve))
    let release!: () => void
    const released = new Promise<void>((resolve) => (release = resolve))
    mockPublicDownload(baseMetadata(), async () => {
      markStarted()
      await released
      return source
    })

    const serverSocketClosed = new Promise<void>((resolve) =>
      server.once('connection', (socket) =>
        socket.once('close', () => resolve()),
      ),
    )
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: '/objects/pub-abort/public',
      headers: { 'sec-fetch-dest': 'image', 'sec-fetch-mode': 'no-cors' },
      agent: false,
    })
    req.on('error', () => {})
    req.end()

    await started
    req.destroy()
    await serverSocketClosed
    release()

    const closed = await new Promise<boolean>((resolve) => {
      source.once('close', () => resolve(true))
      setTimeout(() => resolve(source.destroyed), 2000)
    })
    expect(closed).toBe(true)
  })

  it('serves misflagged text raw when its first bytes only resemble a ZLIB header', async () => {
    // "80" passes the method and checksum tests but sets FDICT.
    const csv = Buffer.from('80,12,3\n')

    mockPublicDownload(
      baseMetadata({
        name: 'numbers.csv',
        mimeType: 'text/csv',
        size: BigInt(csv.length),
      }),
      async () => Readable.from([csv]),
    )

    const res = await rawGet(port, '/objects/pub-csv/public', {
      'sec-fetch-dest': 'empty',
      'sec-fetch-mode': 'cors',
    })

    expect(res.status).toBe(200)
    expect(res.body).toEqual(csv)
  })

  it('snapshots peeked bytes so reusing a pooled Buffer does not corrupt decompression', async () => {
    const plain = Buffer.from('pooled-buffer-integrity-check-payload')
    const compressed = deflateSync(plain)

    mockPublicDownload(
      baseMetadata({
        name: 'pooled.txt',
        mimeType: 'text/plain',
        size: BigInt(compressed.length),
      }),
      async () => {
        const pooled = Buffer.alloc(compressed.length)
        let step = 0
        return new Readable({
          read() {
            if (step === 0) {
              step = 1
              compressed.copy(pooled)
              this.push(pooled)
              // Simulate a pooled buffer being overwritten on the next tick
              // after the consumer receives the 'data' event (before inflation).
              process.nextTick(() => pooled.fill(0))
            } else {
              this.push(null)
            }
          },
        })
      },
    )

    const res = await rawGet(port, '/objects/pub-pooled/public', {
      'sec-fetch-dest': 'empty',
      'sec-fetch-mode': 'cors',
    })

    expect(res.status).toBe(200)
    expect(res.body).toEqual(plain)
  })

  it('validates RFC 1950 ZLIB headers accurately', () => {
    expect(isValidZlibHeader(Buffer.from([0x78, 0x9c]))).toBe(true)
    expect(isValidZlibHeader(Buffer.from([0x78, 0x01]))).toBe(true)
    expect(isValidZlibHeader(Buffer.from([0x78, 0xda]))).toBe(true)
    expect(isValidZlibHeader(Buffer.from([0x78]))).toBe(false)
    expect(isValidZlibHeader(Buffer.from('Hello'))).toBe(false)
    // Pass the method and checksum tests, but set FDICT or CINFO > 7.
    expect(isValidZlibHeader(Buffer.from('80'))).toBe(false)
    expect(isValidZlibHeader(Buffer.from('(4'))).toBe(false)
    expect(isValidZlibHeader(Buffer.from([0x78, 0xbb]))).toBe(false)
    expect(isValidZlibHeader(Buffer.from([0x88, 0x1c]))).toBe(false)
  })
})
