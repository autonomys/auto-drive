import { PassThrough, Readable, addAbortSignal } from 'stream'
import { finished } from 'stream/promises'
import { OffchainFolderMetadata } from '@autonomys/auto-dag-data'
import { handleReadableError } from '../../../shared/utils/index.js'
import { createLogger } from '../../../infrastructure/drivers/logger.js'
import { ObjectFetcher } from './fetchers.js'
import { ObjectUseCases } from '../object.js'
import { downloadService } from '../../../infrastructure/services/download/index.js'
import { ZipFile } from 'yazl'

const logger = createLogger('useCases:objects:files:nodeComposer')

type FolderChild = OffchainFolderMetadata['children'][number]

interface FolderContents {
  folders: Set<string>
  files: Map<string, FolderChild>
}

export const composeNodesDataAsFileReadable = async ({
  fetcher,
  chunks,
  concurrentChunks = 100,
}: {
  fetcher: ObjectFetcher
  chunks: string[]
  concurrentChunks: number
}): Promise<Readable> => {
  logger.debug('retrieveAndReassembleFile called (firstChunkCid=%s)', chunks[0])
  if (chunks.length === 1) {
    return Readable.from(await fetcher.fetchNode(chunks[0]))
  }

  // Resolve the first batch eagerly, BEFORE the Readable is handed back.
  //
  // Callers pipe this straight into the response, which commits 200 + headers on
  // the first write. After that a failure can only reset the stream, which the
  // client sees as `INTERNAL_ERROR; received from peer`, with no status and no
  // S3 error body (issue #815). Resolving the first batch here means an object
  // that cannot be served at all fails while the caller can still turn it into
  // a real HTTP status.
  //
  // It bounds the exposure rather than removing it: chunks beyond the first
  // batch are still fetched mid-stream. What made those fail was the read/commit
  // straddle in the chunk lookup, and that is closed at the source in
  // nodesRepository.resolveEncodedNodes; what remains is a node genuinely absent
  // from both tables, which no amount of pre-checking can serve. Validating every
  // CID up front was the alternative — rejected because it is not a fix either
  // (validation is one more set of statements at one more time, so a CID checked
  // at t0 can still be gone at t2) and a 1 GiB object carries ~16k chunk CIDs to
  // check on every uncached download.
  const firstBatch = await fetcher.fetchNodes(
    chunks.slice(0, concurrentChunks),
  )

  let currentIndex = 0
  let pending: Buffer[] = firstBatch
  const readable = new Readable({
    async read() {
      if (currentIndex >= chunks.length) {
        this.push(null)
        return
      }

      try {
        if (pending.length === 0) {
          pending = await fetcher.fetchNodes(
            chunks.slice(currentIndex, currentIndex + concurrentChunks),
          )
        }

        while (pending.length > 0) {
          const data = pending.shift()!
          currentIndex++
          if (!this.push(data)) {
            return
          }
        }
      } catch (err) {
        this.destroy(err instanceof Error ? err : new Error(String(err)))
      }
    },
  })

  // Ensure any emitted errors are observed by a listener to avoid unhandled error
  handleReadableError(
    readable,
    'composeNodesDataAsFileReadable error (firstChunkCid=%s)',
    chunks[0],
  )

  return readable
}

// yazl refuses drive letters, absolute paths and '..'. A folder on macOS can be
// called 'A:B', which looks like a drive letter, and SDK 1.8.0 and older call the
// root folder '..' when they upload '../photos'.
const toZipPath = (path: string): string => {
  const relativePath =
    path
      .split(/[\\/]/)
      .filter(Boolean)
      .map((segment) => (segment === '.' || segment === '..' ? '_' : segment))
      .join('/') || '_'
  return /^[a-z]:/i.test(relativePath) ? `./${relativePath}` : relativePath
}

/**
 * Every sub-folder and file below a folder, by path in its zip. The last of two
 * files with the same path wins.
 */
export const getFolderContents = async (
  cid: string,
  parentPath = '',
  contents: FolderContents = { folders: new Set(), files: new Map() },
): Promise<FolderContents> => {
  const getMetadataResult = await ObjectUseCases.getMetadata(cid)
  if (getMetadataResult.isErr()) {
    throw new Error(`Metadata with CID ${cid} not found`)
  }
  const metadata = getMetadataResult.value

  if (!metadata.name) {
    throw new Error(`Metadata with CID ${cid} has no name`)
  }

  if (metadata.type !== 'folder') {
    throw new Error(`Metadata with CID ${cid} is not a folder`)
  }

  const path = `${parentPath}${metadata.name}/`
  contents.folders.add(toZipPath(path))
  for (const child of metadata.children) {
    if (child.type === 'folder') {
      await getFolderContents(child.cid, path, contents)
    } else {
      contents.files.set(toZipPath(`${path}${child.name}`), child)
    }
  }

  return contents
}

/**
 * Streams a folder as an uncompressed zip, reading one file at a time. Resolves
 * once the first file can be read, so that a folder that cannot be served fails
 * while the caller can still answer with a status.
 */
export const retrieveAndReassembleFolderAsZip = async (
  cid: string,
): Promise<Readable> => {
  logger.debug('retrieveAndReassembleFolderAsZip called (cid=%s)', cid)
  const { folders, files } = await getFolderContents(cid)
  const isEmpty = (file: FolderChild) => BigInt(file.totalSize) === 0n
  // Empty files go last, because reading one proves nothing about the others.
  const orderedFiles = [...files].sort(
    ([, a], [, b]) => Number(isEmpty(a)) - Number(isEmpty(b)),
  )

  const zip = new ZipFile()
  const output = zip.outputStream as PassThrough
  handleReadableError(output, 'Zip stream error for folder cid %s', cid)
  const outputClosed = new AbortController()
  output.once('close', () => outputClosed.abort())
  zip.on('error', (error) => output.destroy(error))

  const writeZip = async (onFirstFile: () => void) => {
    folders.forEach((path) => zip.addEmptyDirectory(path))
    for (const [path, { cid: fileCid, totalSize }] of orderedFiles) {
      const file = addAbortSignal(
        outputClosed.signal,
        await downloadService.download(fileCid),
      )
      onFirstFile()
      zip.addReadStream(file, path, {
        compress: false,
        size: Number(totalSize),
      })
      await finished(file)
    }
    onFirstFile()
    zip.end()
  }

  await new Promise<void>((resolve, reject) => {
    writeZip(resolve).catch((error) => {
      output.destroy(error)
      reject(error)
    })
  })

  return output
}
