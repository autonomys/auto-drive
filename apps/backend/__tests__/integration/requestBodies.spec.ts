import { createServer } from 'net'
import { jest } from '@jest/globals'
import { Log } from 'debug-level'
import { config } from '../../src/config.js'
import {
  AuthLookupError,
  AuthManager,
} from '../../src/infrastructure/services/auth/index.js'
import { dbMigration } from '../utils/dbMigrate.js'
import { createMockUser } from '../utils/mocks.js'

describe('JSON and URL-encoded request bodies', () => {
  const user = createMockUser()
  const portDefault = config.express.port
  let frontend: string
  let download: string

  // The APIs bind config.express.port at import, and another suite in the same
  // run may already hold the default.
  const freePort = () =>
    new Promise<number>((resolve, reject) => {
      const probe = createServer()
      probe.once('error', reject)
      probe.listen(0, () => {
        const address = probe.address()
        if (address === null || typeof address === 'string') {
          reject(new Error('no port'))
          return
        }
        probe.close(() => resolve(address.port))
      })
    })

  const start = async (api: string) => {
    config.express.port = await freePort()
    const base = `http://localhost:${config.express.port}`
    await import(api)
    const deadline = Date.now() + 15_000
    for (;;) {
      try {
        if ((await fetch(`${base}/health`)).status === 204) {
          return base
        }
      } catch {
        // not listening yet
      }
      if (Date.now() > deadline) {
        throw new Error(`${api} did not start`)
      }
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
  }

  const post = (url: string, body: string, token = 'token') =>
    fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'X-Auth-Provider': user.oauthProvider,
        'Content-Type': 'application/json',
      },
      body,
    })

  // A JSON document of exactly `bytes` bytes.
  const jsonOfSize = (bytes: number) =>
    JSON.stringify({ x: 'x'.repeat(bytes - '{"x":""}'.length) })

  beforeAll(async () => {
    await dbMigration.up()
    frontend = await start('../../src/app/apis/frontend.js')
    download = await start('../../src/app/apis/download.js')
  }, 30_000)

  afterAll(async () => {
    config.express.port = portDefault
    await dbMigration.down()
  })

  beforeEach(() => {
    jest
      .spyOn(AuthManager, 'getUserFromAccessToken')
      .mockImplementation(async (_provider, token) => {
        if (token === 'rejected') {
          throw new AuthLookupError('rejected', true, 401)
        }
        return user
      })
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  // 100 KB is body-parser's default limit. A body at the limit reaches the
  // route: 401 for the rejected token, 400 for the missing filename.
  it.each([
    ['/organizations/partners', 'rejected', 401],
    ['/uploads/file', 'token', 400],
  ])(
    '%s answers 413 for a JSON body over 100 KB',
    async (path, token, statusAtLimit) => {
      const url = `${frontend}${path}`
      const limit = 100 * 1024
      const atLimit = await post(url, jsonOfSize(limit), token)
      expect(atLimit.status).toBe(statusAtLimit)
      expect((await post(url, jsonOfSize(limit + 1), token)).status).toBe(413)
    },
  )

  it.each([
    '/uploads/file',
    '/uploads/folder',
    '/uploads/folder/some-id/file',
    '/uploads/file/some-id/chunk',
  ])(
    '%s answers 401 to a rejected credential without reading the body',
    async (path) => {
      const response = await post(`${frontend}${path}`, '{not json', 'rejected')
      expect(response.status).toBe(401)
    },
  )

  it('/uploads/file/:uploadId/chunk answers a JSON body as a missing chunk', async () => {
    const response = await post(`${frontend}/uploads/file/some-id/chunk`, '{}')
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({
      error: 'Missing chunk: expected formData entry in field `file`',
    })
  })

  it('/downloads/async/:cid answers 401 to a rejected credential without reading the body', async () => {
    const response = await post(
      `${download}/downloads/async/some-cid`,
      '{not json',
      'rejected',
    )
    expect(response.status).toBe(401)
  })

  describe('POST /uploads/folder', () => {
    const MAX_ENTRIES = 20_000
    const MAX_SUB_FOLDERS = 2_000

    const postTree = (
      children: unknown[],
      fields: Record<string, unknown> = {},
    ) =>
      post(
        `${frontend}/uploads/folder`,
        JSON.stringify({
          fileTree: {
            name: 'project',
            type: 'folder',
            id: 'project',
            children,
          },
          uploadOptions: null,
          ...fields,
        }),
      )

    const errorOf = async (response: Response) => ({
      status: response.status,
      error: (await response.json()).error,
    })

    // The SDK sends one entry per file, with the file's path as its id
    // (constructFromFileSystemEntries in @autonomys/auto-drive), so the tree
    // grows by 34 bytes plus the name and path of each file.
    const files = (count: number, directory: string) =>
      Array.from({ length: count }, (_, i) => ({
        name: `file-${i}.js`,
        type: 'file',
        id: `${directory}/package-${i % 500}/dist/esm/file-${i}.js`,
      }))

    it.each([
      ['short', 'project/node_modules', 2_000_000],
      ['long', `project/${'a-long-directory-name/'.repeat(8)}`, 5_000_000],
    ])(
      'accepts a folder at the entry limit with %s paths, and refuses one entry more',
      async (_, directory, minBytes) => {
        const children = files(MAX_ENTRIES, directory)
        expect(JSON.stringify(children).length).toBeGreaterThan(minBytes)
        const accepted = await postTree(children)
        expect(accepted.status).toBe(200)
        expect((await accepted.json()).fileTree.children).toHaveLength(
          MAX_ENTRIES,
        )

        expect(
          await errorOf(await postTree(files(MAX_ENTRIES + 1, directory))),
        ).toEqual({
          status: 400,
          error: 'Folder has too many files and sub-folders: the limit is 20000',
        })
      },
    )

    it('counts the entries of sub-folders', async () => {
      const subFolders = (count: number) => [
        {
          name: 'a',
          type: 'folder',
          id: 'a',
          children: files(count - 2, 'a'),
        },
        { name: 'b', type: 'folder', id: 'b', children: [] },
      ]
      expect((await postTree(subFolders(MAX_ENTRIES))).status).toBe(200)
      expect((await postTree(subFolders(MAX_ENTRIES + 1))).status).toBe(400)
    })

    // Chains of 40 sub-folders, each inside the one before.
    const chains = (count: number) =>
      Array.from({ length: Math.ceil(count / 40) }, (_, chain) =>
        Array.from({ length: Math.min(40, count - chain * 40) }).reduce<
          unknown[]
        >(
          (children, _, i) => [
            { name: `d-${i}`, type: 'folder', id: `${chain}/${i}`, children },
          ],
          [],
        ),
      ).flat()

    const flat = (count: number) =>
      Array.from({ length: count }, (_, i) => ({
        name: `d-${i}`,
        type: 'folder',
        id: `project/d-${i}`,
        children: [],
      }))

    it.each([
      ['flat', flat],
      ['nested', chains],
    ])(
      'accepts a folder at the limit of %s sub-folders, and refuses one more',
      async (_, subFolders) => {
        const others = files(MAX_ENTRIES - MAX_SUB_FOLDERS - 1, 'project')
        expect(
          (await postTree([...subFolders(MAX_SUB_FOLDERS), ...others])).status,
        ).toBe(200)
        expect(
          await errorOf(
            await postTree([...subFolders(MAX_SUB_FOLDERS + 1), ...others]),
          ),
        ).toEqual({
          status: 400,
          error: 'Folder has too many sub-folders: the limit is 2000',
        })
      },
    )

    it('answers 413 for a body over 300 bytes per allowed entry', async () => {
      const response = await postTree(
        files(MAX_ENTRIES, `project/${'d'.repeat(300)}`),
      )
      expect(response.status).toBe(413)
    })

    // Built as text: JSON.stringify overflows the stack on the deepest.
    it.each([
      [50, 200],
      [51, 400],
      [5_000, 400],
      [100_000, 400],
    ])('answers a folder nested %i levels deep with %i', async (levels, status) => {
      const open = '{"name":"a","type":"folder","id":"a","children":['
      const response = await post(
        `${frontend}/uploads/folder`,
        `{"uploadOptions":null,"fileTree":${open.repeat(levels + 1)}${']}'.repeat(levels + 1)}}`,
      )
      expect(response.status).toBe(status)
      if (status === 400) {
        expect((await response.json()).error).toBe(
          'Folder is nested too deep: the limit is 50 levels',
        )
      }
    })

    describe('logs little of an invalid body', () => {
      const text = 'x'.repeat(5_000)
      const entry = { name: 'a', type: 'file', id: 'a' }

      it.each<[string, unknown[], Record<string, unknown>, string]>([
        [
          'hundreds of invalid entries',
          Array(300).fill(0),
          {},
          '"issueCount":300',
        ],
        [
          'an invalid value that is long',
          [],
          { fileTree: { ...entry, type: text, children: [] } },
          'expected \\"folder\\"',
        ],
        [
          'a long upload option',
          [entry],
          { uploadOptions: { compression: { algorithm: text } } },
          'Invalid enum value',
        ],
        [
          'a name that is too long',
          [{ ...entry, name: text }],
          {},
          '5000 > 255 bytes',
        ],
      ])('%s', async (_, children, fields, expected) => {
        const log = jest.spyOn(
          Log.prototype as unknown as { _log: () => string },
          '_log',
        )
        const response = await postTree(children, fields)
        const logged = log.mock.results.map(({ value }) => value).join('')

        expect(response.status).toBe(400)
        expect(logged).toContain(expected)
        expect(logged.length).toBeLessThan(2_000)
      })
    })
  })
})
