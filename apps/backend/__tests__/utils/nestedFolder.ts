import {
  FolderTree,
  FolderTreeFolder,
  UserWithOrganization,
} from '@auto-drive/models'
import { UploadsUseCases } from '../../src/core/uploads/uploads.js'

export type FolderEntry =
  | { name: string; content: Buffer | string }
  | { name: string; children: FolderEntry[] }

/** Uploads a folder with files and sub-folders, nested as in `children`. */
export const uploadNestedFolder = async (
  user: UserWithOrganization,
  name: string,
  children: FolderEntry[],
): Promise<string> => {
  const files: { id: string; name: string; content: Buffer }[] = []
  let nextId = 0
  const toTree = (entry: FolderEntry): FolderTree => {
    const id = String(nextId++)
    if ('children' in entry) {
      return {
        type: 'folder',
        name: entry.name,
        id,
        children: entry.children.map(toTree),
      }
    }
    files.push({ id, name: entry.name, content: Buffer.from(entry.content) })
    return { type: 'file', name: entry.name, id }
  }

  const folder = await UploadsUseCases.createFolderUpload(
    user,
    name,
    toTree({ name, children }) as FolderTreeFolder,
    null,
  )
  for (const file of files) {
    const upload = await UploadsUseCases.createFileInFolder(
      user,
      folder.id,
      file.id,
      file.name,
      'application/octet-stream',
    )
    if (file.content.length > 0) {
      await UploadsUseCases.uploadChunk(user, upload.id, 0, file.content)
    }
    await UploadsUseCases.completeUpload(user, upload.id)
  }
  return UploadsUseCases.completeUpload(user, folder.id)
}
