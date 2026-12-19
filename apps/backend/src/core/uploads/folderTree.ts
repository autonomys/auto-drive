import { err, ok, Result } from 'neverthrow'
import { BadRequestError } from '../../errors/index.js'

// The schema and the code that completes a folder recurse into every level, and
// a few thousand levels overflow the stack.
export const MAX_FOLDER_DEPTH = 50

const childrenOf = (entry: unknown): unknown[] => {
  const children = (entry as { children?: unknown } | null | undefined)
    ?.children
  return Array.isArray(children) ? children : []
}

const isFolder = (entry: unknown): boolean =>
  (entry as { type?: unknown } | null | undefined)?.type === 'folder'

/**
 * Refuses a folder tree with too many entries or sub-folders, valid or not, or
 * nested too deep. Run it before FolderTreeFolderSchema, which reports every
 * invalid entry and recurses into every level.
 */
export const checkFolderTreeSize = (
  fileTree: unknown,
  { maxEntries, maxSubFolders }: { maxEntries: number; maxSubFolders: number },
): Result<void, BadRequestError> => {
  let entries = 0
  let subFolders = 0
  let level = childrenOf(fileTree)
  for (let depth = 1; level.length > 0; depth++) {
    entries += level.length
    if (entries > maxEntries) {
      return err(
        new BadRequestError(
          `Folder has too many files and sub-folders: the limit is ${maxEntries}`,
        ),
      )
    }
    subFolders += level.filter(isFolder).length
    if (subFolders > maxSubFolders) {
      return err(
        new BadRequestError(
          `Folder has too many sub-folders: the limit is ${maxSubFolders}`,
        ),
      )
    }
    if (depth > MAX_FOLDER_DEPTH) {
      return err(
        new BadRequestError(
          `Folder is nested too deep: the limit is ${MAX_FOLDER_DEPTH} levels`,
        ),
      )
    }
    level = level.flatMap(childrenOf)
  }
  return ok()
}
