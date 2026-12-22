import { describe, it, expect } from '@jest/globals'
import {
  checkFolderTreeSize,
  MAX_FOLDER_DEPTH,
} from '../../../src/core/uploads/folderTree.js'
import { BadRequestError } from '../../../src/errors/index.js'

const folder = (children: unknown[] = []) => ({
  name: 'f',
  type: 'folder',
  id: 'f',
  children,
})
const file = { name: 'f', type: 'file', id: 'f' }

// A folder whose deepest entry is `levels` levels below it.
const nested = (levels: number) => {
  let tree = folder()
  for (let i = 0; i < levels; i++) {
    tree = folder([tree])
  }
  return tree
}

const errorFor = (
  tree: unknown,
  maxEntries: number,
  maxSubFolders = maxEntries,
) => {
  const result = checkFolderTreeSize(tree, { maxEntries, maxSubFolders })
  return result.isErr() ? result.error : null
}

describe('checkFolderTreeSize', () => {
  it.each([
    ['flat', (n: number) => folder(Array(n).fill(file))],
    [
      'nested',
      (n: number) =>
        folder([folder(Array(n - 3).fill(file)), folder([folder()])]),
    ],
    ['invalid', (n: number) => folder(Array(n).fill(0))],
  ])('counts every entry of a %s list, the folder excluded', (_, treeOf) => {
    expect(errorFor(treeOf(1000), 1000)).toBeNull()
    expect(errorFor(treeOf(1001), 1000)).toEqual(
      new BadRequestError(
        'Folder has too many files and sub-folders: the limit is 1000',
      ),
    )
  })

  it.each([
    ['flat', (n: number) => folder([...Array(n).fill(folder()), file])],
    [
      'nested',
      (n: number) =>
        folder([folder(Array(n - 2).fill(folder([file]))), folder()]),
    ],
    [
      'invalid',
      (n: number) => folder([...Array(n).fill({ type: 'folder' }), 0, null]),
    ],
  ])('counts every sub-folder of a %s list, files excluded', (_, treeOf) => {
    expect(errorFor(treeOf(100), 1000, 100)).toBeNull()
    expect(errorFor(treeOf(101), 1000, 100)).toEqual(
      new BadRequestError('Folder has too many sub-folders: the limit is 100'),
    )
  })

  it('limits the depth', () => {
    expect(errorFor(nested(MAX_FOLDER_DEPTH), 1000)).toBeNull()
    expect(errorFor(nested(MAX_FOLDER_DEPTH + 1), 1000)).toEqual(
      new BadRequestError('Folder is nested too deep: the limit is 50 levels'),
    )
    expect(errorFor(nested(1_000_000), 10_000_000)).toBeInstanceOf(
      BadRequestError,
    )
  })

  it.each([undefined, null, 5, 'text', [], { children: 'text' }, file])(
    'leaves %j to the schema',
    (tree) => {
      expect(errorFor(tree, 1)).toBeNull()
    },
  )
})
