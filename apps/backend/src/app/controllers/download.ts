import { Router } from 'express'
import { Readable, pipeline } from 'stream'
import { createInflate } from 'zlib'
import { asyncSafeHandler } from '../../shared/utils/express.js'
import {
  AsyncDownloadsUseCases,
  DownloadUseCase,
} from '../../core/downloads/index.js'
import {
  allowPartnerEndUsers,
  handleAuth,
  handleOptionalAuth,
  requireApiKeyScope,
} from '../../infrastructure/services/auth/express.js'
import { ApiKeyScope } from '@auto-drive/models'
import { createLogger } from '../../infrastructure/drivers/logger.js'
import { downloadService } from '../../infrastructure/services/download/index.js'
import {
  handleDownloadResponseHeaders,
  resolveByteRange,
  sendRangeNotSatisfiable,
} from '@autonomys/file-server'
import { handleError, ChunkNotFoundError, HttpError } from '../../errors/index.js'
import {
  handleInternalError,
  handleInternalErrorResult,
} from '../../shared/utils/neverthrow.js'
import { TimeoutError } from '../../shared/utils/timeout.js'
import {
  applyUserContentHeaders,
  isServiceWorkerScriptRequest,
  sendServiceWorkerKillSwitch,
} from '../../shared/utils/userContent.js'
import { OwnershipUseCases } from '../../core/objects/ownership.js'

const logger = createLogger('http:controllers:download')

const downloadController = Router()
downloadController.use(requireApiKeyScope(ApiKeyScope.Files))

// Partner end users, removed or not, download the objects they own and manage
// their own async downloads, and nothing else here.
const allowEndUsers = allowPartnerEndUsers({ removed: true })

downloadController.get(
  '/:cid/status',
  asyncSafeHandler(async (req, res) => {
    const { cid } = req.params
    const checkStatusResult = await handleInternalError(
      downloadService.status(cid),
      'Failed to get download status',
    )

    if (checkStatusResult.isErr()) {
      handleError(checkStatusResult.error, res)
      return
    }
    res.json({ status: checkStatusResult.value })
  }),
)

downloadController.post(
  '/async/:cid',
  allowEndUsers,
  asyncSafeHandler(async (req, res) => {
    const { cid } = req.params
    const user = await handleAuth(req, res)
    if (!user) {
      return
    }
    const owned = await OwnershipUseCases.authorizePartnerEndUser(user, cid)
    if (owned.isErr()) {
      handleError(owned.error, res)
      return
    }

    const createDownloadResult = await handleInternalErrorResult(
      AsyncDownloadsUseCases.createDownload(user, cid),
      'Failed to create download',
    )
    if (createDownloadResult.isErr()) {
      handleError(createDownloadResult.error, res)
      return
    }

    res.json(createDownloadResult.value)
  }),
)

// Only the user who created an async download may see or dismiss it.
downloadController.post(
  '/async/:downloadId/dismiss',
  allowEndUsers,
  asyncSafeHandler(async (req, res) => {
    const { downloadId } = req.params
    const user = await handleAuth(req, res)
    if (!user) {
      return
    }

    const dismissalResult = await handleInternalErrorResult(
      AsyncDownloadsUseCases.dismissDownload(user, downloadId),
      'Failed to dismiss download',
    )
    if (dismissalResult.isErr()) {
      handleError(dismissalResult.error, res)
      return
    }

    res.json(dismissalResult.value)
  }),
)

downloadController.get(
  '/:cid',
  allowEndUsers,
  asyncSafeHandler(async (req, res) => {
    if (isServiceWorkerScriptRequest(req)) {
      sendServiceWorkerKillSwitch(res)
      return
    }
    try {
      const { cid } = req.params
      const { blockObjectsWithTags } = req.query

      const blockingTags = blockObjectsWithTags
        ?.toString()
        .split(',')
        .filter((e) => e.trim())

      const optionalAuthResult = await handleOptionalAuth(req, res)
      if (!optionalAuthResult) {
        return
      }

      logger.info('Attempting to retrieve data for metadataCid: %s', cid)

      const user =
        typeof optionalAuthResult === 'boolean' ? null : optionalAuthResult
      if (user) {
        const owned = await OwnershipUseCases.authorizePartnerEndUser(user, cid)
        if (owned.isErr()) {
          handleError(owned.error, res)
          return
        }
      }

      // First, get the metadata that the requested byte range is resolved against
      const metadataResultPromise = !user
        ? DownloadUseCase.downloadObjectByAnonymous(cid, { blockingTags })
        : DownloadUseCase.downloadObjectByUser(user, cid, { blockingTags })

      const metadataResult = await handleInternalErrorResult(
        metadataResultPromise,
        'Failed to download object',
      )
      if (metadataResult.isErr()) {
        handleError(metadataResult.error, res)
        return
      }

      const { metadata } = metadataResult.value

      // Resolved before the body is fetched, so a range past the end of the
      // file is answered with 416. A compressed file is always served whole.
      const range = resolveByteRange(req, metadata)
      if (range.kind === 'unsatisfiable') {
        sendRangeNotSatisfiable(res, metadata.size!)
        return
      }

      const downloadOptions = {
        blockingTags,
        byteRange: range.kind === 'partial' ? range.byteRange : undefined,
      }

      const downloadResultPromise = !user
        ? DownloadUseCase.downloadObjectByAnonymous(cid, downloadOptions)
        : DownloadUseCase.downloadObjectByUser(user, cid, downloadOptions)

      const downloadResult = await handleInternalErrorResult(
        downloadResultPromise,
        'Failed to download object',
      )
      if (downloadResult.isErr()) {
        handleError(downloadResult.error, res)
        return
      }

      const { byteRange: resultingByteRange, startDownload } =
        downloadResult.value

      // Resolve the stream before staging any response header. The chunk
      // resolution behind it can fail, and once headers are staged and the body
      // has started the only way to signal that is a stream reset the client
      // cannot interpret (issue #815).
      const sourceStream = await startDownload()

      const { shouldDecompressBody } = handleDownloadResponseHeaders(
        req,
        res,
        metadata,
        {
          byteRange: resultingByteRange,
        },
      )
      applyUserContentHeaders(req, res)

      // When ignoreEncoding=true is passed, the SDK is telling us it will handle
      // decompression itself. We should NOT decompress server-side in this case.
      // The library incorrectly sets shouldDecompressBody=true when ignoreEncoding=true,
      // so we override it here.
      const callerHandlesDecompression = req.query.ignoreEncoding === 'true'
      const actuallyDecompress = shouldDecompressBody && !callerHandlesDecompression

      if (actuallyDecompress) {
        // Decompress zlib/deflate compressed content.
        // Some files have metadata claiming ZLIB compression while the stored
        // data is actually uncompressed (upload-side metadata mismatch).
        // We validate the ZLIB header on the first chunk BEFORE committing to
        // the decompression pipeline to avoid a crash mid-stream.
        const firstChunk = await new Promise<Buffer>((resolve, reject) => {
          const onData = (chunk: Buffer) => {
            sourceStream.pause()
            sourceStream.removeListener('data', onData)
            sourceStream.removeListener('error', onError)
            sourceStream.removeListener('end', onEnd)
            resolve(Buffer.from(chunk))
          }
          const onError = (err: Error) => {
            sourceStream.removeListener('data', onData)
            sourceStream.removeListener('end', onEnd)
            reject(err)
          }
          const onEnd = () => {
            sourceStream.removeListener('data', onData)
            sourceStream.removeListener('error', onError)
            resolve(Buffer.alloc(0))
          }
          sourceStream.on('data', onData)
          sourceStream.on('error', onError)
          sourceStream.on('end', onEnd)
          sourceStream.resume()
        })

        // Validate ZLIB header (RFC 1950): CMF byte has method=8 (deflate)
        // in low nibble, and (CMF * 256 + FLG) must be divisible by 31.
        const isValidZlib =
          firstChunk.length >= 2 &&
          (firstChunk[0] & 0x0f) === 8 &&
          (firstChunk[0] * 256 + firstChunk[1]) % 31 === 0

        // Reassemble the stream: yield the first chunk we already read,
        // then yield the remaining chunks from the source. Readable.from()
        // handles backpressure correctly via the async generator protocol.
        const prependChunk = async function* (
          first: Buffer,
          rest: typeof sourceStream,
        ) {
          if (first.length > 0) yield first
          yield* rest
        }

        const combinedStream = Readable.from(
          prependChunk(firstChunk, sourceStream),
        )

        if (isValidZlib) {
          pipeline(
            combinedStream,
            createInflate(),
            res,
            (err: Error | null) => {
              if (err) {
                logger.error(
                  'Error streaming/decompressing data for cid=%s',
                  cid,
                  err,
                )
                if (!res.headersSent) {
                  res.status(500).json({
                    error: 'Failed to stream data',
                    details: err.message,
                  })
                } else {
                  res.destroy()
                }
              }
            },
          )
        } else {
          logger.warn(
            'Invalid ZLIB header for cid=%s — metadata claims compression ' +
              'but stored data is not compressed. Serving raw data.',
            cid,
          )
          pipeline(combinedStream, res, (err: Error | null) => {
            if (err) {
              logger.error(
                'Error streaming raw fallback data for cid=%s',
                cid,
                err,
              )
              if (!res.headersSent) {
                res.status(500).json({
                  error: 'Failed to stream data',
                  details: err.message,
                })
              } else {
                res.destroy()
              }
            }
          })
        }
      } else {
        pipeline(sourceStream, res, (err: Error | null) => {
          if (err) {
            logger.error('Error streaming data for cid=%s', cid, err)
            if (!res.headersSent) {
              res.status(500).json({
                error: 'Failed to stream data',
                details: err.message,
              })
            } else {
              res.destroy()
            }
          }
        })
      }
    } catch (error: unknown) {
      // Raised by the eager first-batch resolution above, before any header was
      // staged, so a real status is still possible.
      if (error instanceof ChunkNotFoundError && !res.headersSent) {
        logger.warn(
          'Object is momentarily unresolvable (cid=%s, chunkCid=%s)',
          req.params.cid,
          error.cid,
        )
      }
      if (error instanceof HttpError && !res.headersSent) {
        handleError(error, res)
        return
      }
      if (error instanceof TimeoutError) {
        logger.warn('Gateway timeout while retrieving cid=%s: %s', req.params.cid, error.message)
        if (!res.headersSent) {
          res.status(504).json({
            error: 'File temporarily unavailable',
            details: 'The storage gateway did not respond in time. The file may be archived and temporarily unreachable. Please try again later.',
          })
        }
        return
      }
      logger.error('Error retrieving data', error)
      if (!res.headersSent) {
        res.status(500).json({
          error: 'Failed to retrieve data',
          details: error instanceof Error ? error.message : 'Unknown error',
        })
      }
    }
  }),
)

downloadController.get(
  '/async/@me',
  allowEndUsers,
  asyncSafeHandler(async (req, res) => {
    const user = await handleAuth(req, res)
    if (!user) {
      return
    }

    const asyncDownloads = await handleInternalError(
      AsyncDownloadsUseCases.getDownloadsByUser(user),
      'Failed to get downloads by user',
    )
    if (asyncDownloads.isErr()) {
      handleError(asyncDownloads.error, res)
      return
    }

    res.json(asyncDownloads.value)
  }),
)

downloadController.get(
  '/async/:downloadId',
  allowEndUsers,
  asyncSafeHandler(async (req, res) => {
    const { downloadId } = req.params
    const user = await handleAuth(req, res)
    if (!user) {
      return
    }

    const getDownloadResult = await handleInternalErrorResult(
      AsyncDownloadsUseCases.getDownloadById(user, downloadId),
      'Failed to get download by id',
    )
    if (getDownloadResult.isErr()) {
      handleError(getDownloadResult.error, res)
      return
    }

    res.json(getDownloadResult.value)
  }),
)

export { downloadController }
