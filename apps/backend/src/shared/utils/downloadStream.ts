import { Request, Response } from 'express'
import { Readable, pipeline } from 'stream'
import { createInflate } from 'zlib'
import { Logger } from '../../infrastructure/drivers/logger.js'

// Validate ZLIB header (RFC 1950): CMF byte has method=8 (deflate)
// in low nibble, and (CMF * 256 + FLG) must be divisible by 31.
export const isValidZlibHeader = (chunk: Buffer): boolean =>
  chunk.length >= 2 &&
  (chunk[0] & 0x0f) === 8 &&
  (chunk[0] * 256 + chunk[1]) % 31 === 0

const readPrefix = (sourceStream: Readable, minBytes = 2): Promise<Buffer> =>
  new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = []
    let totalBytes = 0

    const cleanup = () => {
      sourceStream.removeListener('data', onData)
      sourceStream.removeListener('error', onError)
      sourceStream.removeListener('end', onEnd)
    }

    const onData = (chunk: Buffer | Uint8Array) => {
      // Always snapshot the chunk so a stream that reuses a pooled Buffer
      // cannot overwrite the peeked bytes before ZLIB validation/inflation.
      const buf = Buffer.from(chunk)
      chunks.push(buf)
      totalBytes += buf.length
      if (totalBytes >= minBytes) {
        sourceStream.pause()
        cleanup()
        resolve(chunks.length === 1 ? chunks[0] : Buffer.concat(chunks))
      }
    }

    const onError = (err: Error) => {
      cleanup()
      reject(err)
    }

    const onEnd = () => {
      cleanup()
      resolve(
        chunks.length === 0
          ? Buffer.alloc(0)
          : chunks.length === 1
            ? chunks[0]
            : Buffer.concat(chunks),
      )
    }

    sourceStream.on('data', onData)
    sourceStream.on('error', onError)
    sourceStream.on('end', onEnd)
    sourceStream.resume()
  })

const prependChunk = async function* (first: Buffer, rest: Readable) {
  if (first.length > 0) yield first
  yield* rest
}

const handlePipelineError = (
  res: Response,
  logger: Logger,
  logMessage: string,
  context: string,
) => {
  return (err: Error | null) => {
    if (!err) return
    logger.error(logMessage, context, err)
    if (!res.headersSent) {
      res.status(500).json({
        error: 'Failed to stream data',
        details: err.message,
      })
    } else {
      res.destroy()
    }
  }
}

export interface StreamDownloadOptions {
  shouldDecompressBody: boolean
  context: string
  logger: Logger
}

/**
 * Streams a download body to an Express response, honoring `shouldDecompressBody`
 * (unless the caller passed `?ignoreEncoding=true`). Before committing to zlib
 * inflation, peeks at the first bytes to verify an RFC 1950 ZLIB header so
 * misflagged uncompressed objects fall back safely to streaming raw bytes.
 */
export const streamDownloadResponse = async (
  req: Request,
  res: Response,
  sourceStream: Readable,
  { shouldDecompressBody, context, logger }: StreamDownloadOptions,
): Promise<void> => {
  // When ignoreEncoding=true is passed, the SDK is telling us it will handle
  // decompression itself. We should NOT decompress server-side in this case.
  // The library sets shouldDecompressBody=true when ignoreEncoding=true,
  // so we override it here.
  const callerHandlesDecompression = req.query.ignoreEncoding === 'true'
  const actuallyDecompress =
    shouldDecompressBody && !callerHandlesDecompression

  if (!actuallyDecompress) {
    pipeline(
      sourceStream,
      res,
      handlePipelineError(res, logger, 'Error streaming data for %s', context),
    )
    return
  }

  // Some files have metadata claiming ZLIB compression while the stored
  // data is actually uncompressed (upload-side metadata mismatch).
  // Validate the ZLIB header on the leading bytes BEFORE committing to
  // the decompression pipeline to avoid a crash mid-stream.
  const firstChunk = await readPrefix(sourceStream, 2)
  const combinedStream = Readable.from(prependChunk(firstChunk, sourceStream))

  if (isValidZlibHeader(firstChunk)) {
    pipeline(
      combinedStream,
      createInflate(),
      res,
      handlePipelineError(
        res,
        logger,
        'Error streaming/decompressing data for %s',
        context,
      ),
    )
    return
  }

  if (firstChunk.length > 0) {
    logger.warn(
      'Invalid ZLIB header for %s — metadata claims compression ' +
        'but stored data is not compressed. Serving raw data.',
      context,
    )
  }

  pipeline(
    combinedStream,
    res,
    handlePipelineError(
      res,
      logger,
      'Error streaming raw fallback data for %s',
      context,
    ),
  )
}
