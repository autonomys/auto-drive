import { jest } from '@jest/globals'
import { PassThrough, Readable } from 'stream'
import { ok } from 'neverthrow'
import PizZip from 'pizzip'
import { ZipFile } from 'yazl'
import { ObjectUseCases } from '../../../src/core/objects/object.js'
import { retrieveAndReassembleFolderAsZip } from '../../../src/core/objects/files/nodeComposer.js'
import { downloadService } from '../../../src/infrastructure/services/download/index.js'

type Entry = [name: string, content: string | Entry[]]

const readAll = async (stream: Readable) =>
  Buffer.concat(await stream.toArray())

const unzip = (zip: Buffer) =>
  Object.fromEntries(
    Object.values(new PizZip(zip).files).map((file) => [
      file.name,
      file.dir ? null : Buffer.from(file.asUint8Array()).toString(),
    ]),
  )

describe('folder zip', () => {
  afterEach(() => jest.restoreAllMocks())

  // A file's CID is its content, and a folder's CID is its position.
  const mockFolder = (name: string, children: Entry[]) => {
    const folders = new Map<string, unknown>()
    const addFolder = (name: string, children: Entry[]): string => {
      const cid = `folder-${folders.size}`
      folders.set(cid, null)
      const metadata = {
        type: 'folder',
        name,
        children: children.map(([name, content]) =>
          typeof content === 'string'
            ? { type: 'file', name, cid: content, totalSize: content.length }
            : { type: 'folder', name, cid: addFolder(name, content) },
        ),
      }
      folders.set(cid, metadata)
      return cid
    }
    const cid = addFolder(name, children)
    jest
      .spyOn(ObjectUseCases, 'getMetadata')
      .mockImplementation(async (cid) => ok(folders.get(cid) as never))
    const download = jest
      .spyOn(downloadService, 'download')
      .mockImplementation(async (cid) => Readable.from([Buffer.from(cid)]))
    return { cid, download }
  }

  it('keeps every name, folder and byte, and is built once', async () => {
    const { cid } = mockFolder('album', [
      ['empty.txt', ''],
      ['übersicht 東京 🎵.txt', 'unicode'],
      ['vide', []],
      [
        'a',
        [
          ['readme.md', '# a'],
          ['b', [['deep.txt', 'deep']]],
        ],
      ],
    ])
    const end = jest.spyOn(ZipFile.prototype, 'end')

    const zip = await readAll(await retrieveAndReassembleFolderAsZip(cid))

    expect(unzip(zip)).toEqual({
      'album/': null,
      'album/empty.txt': '',
      'album/übersicht 東京 🎵.txt': 'unicode',
      'album/vide/': null,
      'album/a/': null,
      'album/a/readme.md': '# a',
      'album/a/b/': null,
      'album/a/b/deep.txt': 'deep',
    })
    expect(end).toHaveBeenCalledTimes(1)
  })

  it('keeps the last of two files with the same name and merges folders', async () => {
    const { cid, download } = mockFolder('album', [
      ['x.txt', 'first'],
      ['x.txt', 'last'],
      ['sub', [['1.txt', 'one']]],
      ['sub', [['2.txt', 'two']]],
    ])

    const zip = await readAll(await retrieveAndReassembleFolderAsZip(cid))

    expect(unzip(zip)).toEqual({
      'album/': null,
      'album/x.txt': 'last',
      'album/sub/': null,
      'album/sub/1.txt': 'one',
      'album/sub/2.txt': 'two',
    })
    expect(download).not.toHaveBeenCalledWith('first')
  })

  it.each([
    ['A:B', 'x.txt', './A:B/x.txt'],
    ['C:\\photos', 'x.txt', './C:/photos/x.txt'],
    ['/album', 'x.txt', 'album/x.txt'],
    ['album', '../../x.txt', 'album/_/_/x.txt'],
    ['..', 'x.txt', '_/x.txt'],
    ['.', 'x.txt', '_/x.txt'],
    ['album', '..', 'album/_'],
    ['album', 'sub/x.txt', 'album/sub/x.txt'],
  ])('can zip a folder %s with a file %s', async (folder, file, path) => {
    const { cid } = mockFolder(folder, [[file, 'content']])

    const zip = await readAll(await retrieveAndReassembleFolderAsZip(cid))

    expect(unzip(zip)).toMatchObject({ [path]: 'content' })
  })

  it('keeps a sub-folder named .. inside its folder', async () => {
    const { cid } = mockFolder('album', [['..', [['x.txt', 'content']]]])

    const zip = await readAll(await retrieveAndReassembleFolderAsZip(cid))

    expect(unzip(zip)).toEqual({
      'album/': null,
      'album/_/': null,
      'album/_/x.txt': 'content',
    })
  })

  it('reads one file at a time', async () => {
    const { cid, download } = mockFolder('album', [
      ['1', 'one'],
      ['2', 'two'],
      ['sub', [['3', 'three']]],
    ])
    let open = 0
    let mostOpen = 0
    download.mockImplementation(async (cid) => {
      mostOpen = Math.max(mostOpen, ++open)
      const file = Readable.from([Buffer.from(cid)])
      file.once('close', () => open--)
      return file
    })

    await readAll(await retrieveAndReassembleFolderAsZip(cid))

    expect(download).toHaveBeenCalledTimes(3)
    expect(mostOpen).toBe(1)
    expect(open).toBe(0)
  })

  it('fails before it returns a stream when the first file cannot be read', async () => {
    const error = new Error('missing')
    const { cid, download } = mockFolder('album', [
      ['empty.txt', ''],
      ['1', 'one'],
      ['2', 'two'],
    ])
    download.mockImplementation(async (cid) => {
      if (cid === 'one') throw error
      return Readable.from([Buffer.from(cid)])
    })

    await expect(retrieveAndReassembleFolderAsZip(cid)).rejects.toBe(error)
    expect(download).toHaveBeenCalledTimes(1)
  })

  it.each(['opened', 'read'])(
    'fails the stream when a later file cannot be %s',
    async (step) => {
      const error = new Error('missing')
      const { cid, download } = mockFolder('album', [
        ['1', 'one'],
        ['2', 'two'],
        ['3', 'three'],
      ])
      download.mockImplementation(async (cid) => {
        if (cid !== 'two') return Readable.from([Buffer.from(cid)])
        if (step === 'opened') throw error
        return new Readable({
          read() {
            this.push('t')
            this.destroy(error)
          },
        })
      })

      const zip = await retrieveAndReassembleFolderAsZip(cid)

      await expect(readAll(zip)).rejects.toBe(error)
      expect(download).not.toHaveBeenCalledWith('three')
    },
  )

  it.each([
    ['a later file is cut short', 'two', 't'],
    ['the last file is cut short', 'three', 't'],
    ['a file is longer than its stored size', 'two', 'two and more'],
  ])('fails the stream when %s', async (_, wrongFile, content) => {
    const { cid, download } = mockFolder('album', [
      ['1', 'one'],
      ['2', 'two'],
      ['3', 'three'],
    ])
    download.mockImplementation(async (cid) =>
      Readable.from([Buffer.from(cid === wrongFile ? content : cid)]),
    )

    const zip = await retrieveAndReassembleFolderAsZip(cid)

    await expect(readAll(zip)).rejects.toThrow('unexpected number of bytes')
    // The next file may be open already, and is closed again.
    await new Promise((resolve) => setImmediate(resolve))
  })

  it('stops reading when the zip is destroyed', async () => {
    const { cid, download } = mockFolder('album', [
      ['1', 'one'],
      ['2', 'two'],
    ])
    const first = new PassThrough()
    download.mockResolvedValueOnce(first)

    const zip = await retrieveAndReassembleFolderAsZip(cid)
    first.write('o')
    zip.destroy()
    await new Promise((resolve) => setImmediate(resolve))

    expect(first.destroyed).toBe(true)
    expect(download).toHaveBeenCalledTimes(1)
  })

  it('closes a file that is opened after the zip was destroyed', async () => {
    const { cid, download } = mockFolder('album', [
      ['1', 'one'],
      ['2', 'two'],
      ['3', 'three'],
    ])
    const second = new PassThrough()
    let openSecond = () => {}
    download
      .mockResolvedValueOnce(Readable.from([Buffer.from('one')]))
      .mockReturnValueOnce(
        new Promise((resolve) => (openSecond = () => resolve(second))),
      )

    const zip = await retrieveAndReassembleFolderAsZip(cid)
    while (download.mock.calls.length < 2) {
      await new Promise((resolve) => setImmediate(resolve))
    }
    zip.destroy()
    openSecond()
    await new Promise((resolve) => setImmediate(resolve))

    expect(second.destroyed).toBe(true)
    expect(download).toHaveBeenCalledTimes(2)
  })
})
