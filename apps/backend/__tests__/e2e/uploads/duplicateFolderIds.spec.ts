import { createRequire } from 'module'
import path from 'path'
import { jest } from '@jest/globals'
import { asyncIterableToPromiseOfArray } from '@autonomys/asynchronous'
import {
  cidToString,
  processFileToIPLDFormat,
  processFolderToIPLDFormat,
} from '@autonomys/auto-dag-data'
import {
  FolderTree,
  FolderTreeFolder,
  UserWithOrganization,
} from '@auto-drive/models'
import { MemoryBlockstore } from 'blockstore-core'
import { CID } from 'multiformats'
import { ok } from 'neverthrow'
import PizZip from 'pizzip'
import { DownloadUseCase } from '../../../src/core/downloads/index.js'
import { ObjectUseCases } from '../../../src/core/index.js'
import { UploadsUseCases } from '../../../src/core/uploads/uploads.js'
import { nodesRepository } from '../../../src/infrastructure/repositories/index.js'
import { dbMigration } from '../../utils/dbMigrate.js'
import {
  createMockUser,
  mockRabbitPublish,
  unmockMethods,
} from '../../utils/mocks.js'

// The SDK doesn't export the function it builds a folder upload's tree with.
const sdk = path.dirname(
  createRequire(import.meta.url).resolve('@autonomys/auto-drive'),
)
const { constructFromFileSystemEntries } = (await import(
  path.join(sdk, 'api/models/folderTree.js')
)) as { constructFromFileSystemEntries: (paths: string[]) => FolderTree }

const treeOf = (paths: string[]) =>
  constructFromFileSystemEntries(paths) as FolderTreeFolder

const withUtilsId = (tree: FolderTreeFolder, id: string): FolderTreeFolder => ({
  ...tree,
  id: tree.name === 'utils' ? id : tree.id,
  children: tree.children.map((child) =>
    child.type === 'folder' ? withUtilsId(child, id) : child,
  ),
})

// The content of each file is its own path.
const buildDag = async (tree: FolderTreeFolder) => {
  const blockstore = new MemoryBlockstore()
  const files: Record<string, string> = {}
  const build = async (
    node: FolderTree,
    parent: string,
  ): Promise<{ cid: CID; size: bigint }> => {
    const nodePath = path.posix.join(parent, node.name)
    if (node.type === 'file') {
      const content = Buffer.from(node.id)
      const size = BigInt(content.length)
      const cid = await processFileToIPLDFormat(
        blockstore,
        [content],
        size,
        node.name,
      )
      files[nodePath] = cidToString(cid)
      return { cid, size }
    }
    const children = []
    for (const child of node.children) {
      children.push(await build(child, nodePath))
    }
    const size = children.reduce((acc, child) => acc + child.size, BigInt(0))
    const cid = await processFolderToIPLDFormat(
      blockstore,
      children.map((child) => child.cid),
      node.name,
      size,
    )
    return { cid, size }
  }

  const { cid } = await build(tree, '')
  const nodes: string[] = []
  for await (const pair of blockstore.getAll()) {
    nodes.push(cidToString(pair.cid))
  }
  return { cid: cidToString(cid), nodes: nodes.sort(), files }
}

const listFiles = async (
  cid: string,
  parent = '',
): Promise<Record<string, string>> => {
  const metadata = (await ObjectUseCases.getMetadata(cid))._unsafeUnwrap()
  const metadataPath = path.posix.join(parent, metadata.name!)
  if (metadata.type === 'file') {
    return { [metadataPath]: cid }
  }
  const children = await Promise.all(
    metadata.children.map((child) => listFiles(child.cid, metadataPath)),
  )
  return Object.assign({}, ...children)
}

describe('Folder uploads with duplicate folder ids', () => {
  let user: UserWithOrganization

  beforeAll(async () => {
    await dbMigration.up()
  })

  afterAll(async () => {
    await dbMigration.down()
  })

  beforeEach(() => {
    user = createMockUser()
    mockRabbitPublish()
    jest.spyOn(ObjectUseCases, 'authorizeDownload').mockResolvedValue(ok())
  })

  afterEach(() => {
    unmockMethods()
  })

  const uploadFolder = async (tree: FolderTreeFolder, paths: string[]) => {
    const { id } = await UploadsUseCases.createFolderUpload(
      user,
      tree.name,
      tree,
      null,
    )
    for (const filePath of paths) {
      const file = await UploadsUseCases.createFileInFolder(
        user,
        id,
        filePath,
        path.basename(filePath),
        null,
      )
      await UploadsUseCases.uploadChunk(user, file.id, 0, Buffer.from(filePath))
      await UploadsUseCases.completeUpload(user, file.id)
    }
    const cid = await UploadsUseCases.completeUpload(user, id)
    await UploadsUseCases.processMigration(id)
    return cid
  }

  const downloadZip = async (cid: string) => {
    const download = (
      await DownloadUseCase.downloadObjectByUser(user, cid)
    )._unsafeUnwrap()
    const zip = new PizZip(
      Buffer.concat(
        await asyncIterableToPromiseOfArray(await download.startDownload()),
      ),
    )
    return Object.fromEntries(
      Object.values(zip.files)
        .filter((file) => !file.dir)
        .map((file) => [file.name, file.asText()]),
    )
  }

  const noSharedIds = ['repo/a/one.txt', 'repo/b/two.txt']
  const twoPackages = [
    'repo/packages/foo/src/utils/a.ts',
    'repo/packages/bar/src/utils/b.ts',
  ]
  const fourPackages = [
    ...twoPackages,
    'repo/packages/baz/src/utils/a.ts',
    'repo/packages/baz/src/utils/c.ts',
    'repo/packages/qux/src/utils/d.ts',
  ]
  const nestedSameName = ['repo/x/x/x/a.ts']
  const fileNamedLikeFolder = ['repo/utils', 'repo/x/repo/utils/a.ts']

  it.each<[string, string[], FolderTreeFolder]>([
    ['no shared ids', noSharedIds, treeOf(noSharedIds)],
    ['two folders with one id, from the SDK', twoPackages, treeOf(twoPackages)],
    [
      'a folder with the id of its parent, from the SDK',
      nestedSameName,
      treeOf(nestedSameName),
    ],
    [
      'four folders with one id',
      fourPackages,
      withUtilsId(treeOf(fourPackages), 'src/utils'),
    ],
    [
      'a folder with the id of a file',
      fileNamedLikeFolder,
      withUtilsId(treeOf(fileNamedLikeFolder), 'repo/utils'),
    ],
  ])('keeps every file: %s', async (_, paths, tree) => {
    const expected = await buildDag(tree)
    expect(Object.keys(expected.files).sort()).toEqual([...paths].sort())

    const cid = await uploadFolder(tree, paths)

    expect(cid).toBe(expected.cid)
    const nodes = await nodesRepository.getNodesByRootCid(cid)
    expect([...new Set(nodes.map((node) => node.cid))].sort()).toEqual(
      expected.nodes,
    )
    expect(await listFiles(cid)).toEqual(expected.files)
    expect(await downloadZip(cid)).toEqual(
      Object.fromEntries(paths.map((filePath) => [filePath, filePath])),
    )
  })
})
