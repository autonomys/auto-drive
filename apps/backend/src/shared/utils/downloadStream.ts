import { Request, Response } from 'express'
import { Readable, finished, pipeline } from 'stream'
import { createInflate } from 'zlib'
import { Logger } from '../../infrastructure/drivers/logger.js'

// Validate ZLIB header (RFC 1950): CMF byte has method=8 (deflate) in the low
// nibble and a window size (CINFO) of at most 7 in the high nibble, FLG asks
// for no preset dictionary (FDICT, which inflate here cannot supply), and
// (CMF * 256 + FLG) must be divisible by 31.
export const isValidZlibHeader = (chunk: Buffer): boolean =>
  chunk.length >= 2 &&
  (chunk[0] & 0x0f) === 8 &&
  chunk[0] >> 4 <= 7 &&
  (chunk[1] & 0x20) === 0 &&
  (chunk[0] * 256 + chunk[1]) % 31 === 0

const readPrefix = (sourceStream: Readable, minBytes = 2): Promise<Buffer> =>
  new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = []
    let totalBytes = 0

    const settle = (err?: Error | null) => {
      sourceStream.removeListener('data', onData)
      stopWatching()
      if (err) reject(err)
      else resolve(chunks.length === 1 ? chunks[0] : Buffer.concat(chunks))
    }

    const onData = (chunk: Buffer | Uint8Array) => {
      // Always snapshot the chunk so a stream that reuses a pooled Buffer
      // cannot overwrite the peeked bytes before ZLIB validation/inflation.
      const buf = Buffer.from(chunk)
      chunks.push(buf)
      totalBytes += buf.length
      if (totalBytes >= minBytes) {
        sourceStream.pause()
        settle()
      }
    }

    // Settles on end, error or close, and also when the stream failed or
    // closed before this was called, which a plain 'error' listener misses.
    const stopWatching = finished(sourceStream, settle)
    sourceStream.on('data', onData)
    sourceStream.resume()
  })

// pipeline has already destroyed every stream, the response included, when
// this runs, so nothing more can be sent. A client that went away is routine.
const logPipelineError = (
  logger: Logger,
  logMessage: string,
  context: string,
) => {
  return (err: NodeJS.ErrnoException | null) => {
    if (!err) return
    if (err.code === 'ERR_STREAM_PREMATURE_CLOSE') {
      logger.debug(logMessage, context, err)
      return
    }
    logger.error(logMessage, context, err)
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
      logPipelineError(logger, 'Error streaming data for %s', context),
    )
    return
  }

  // Some files have metadata claiming ZLIB compression while the stored
  // data is actually uncompressed (upload-side metadata mismatch).
  // Validate the ZLIB header on the leading bytes BEFORE committing to
  // the decompression pipeline to avoid a crash mid-stream.
  let firstChunk: Buffer
  try {
    firstChunk = await readPrefix(sourceStream, 2)
  } catch (error) {
    // The caller answers with JSON, which must not carry the file's headers.
    res.removeHeader('Content-Type')
    res.removeHeader('Content-Disposition')
    res.removeHeader('Accept-Ranges')
    throw error
  }

  const isZlib = isValidZlibHeader(firstChunk)
  if (!isZlib && firstChunk.length > 0) {
    logger.warn(
      'Invalid ZLIB header for %s — metadata claims compression ' +
        'but stored data is not compressed. Serving raw data.',
      context,
    )
  }

  // Put the peeked bytes back and pipe the source itself, so that pipeline
  // destroys it if the client is gone or anything else fails. If the peek
  // read the whole body, the source has ended and cannot take them back.
  let body = sourceStream
  if (sourceStream.readableEnded) {
    body = Readable.from([firstChunk])
  } else {
    sourceStream.unshift(firstChunk)
  }

  if (isZlib) {
    pipeline(
      body,
      createInflate(),
      res,
      logPipelineError(
        logger,
        'Error streaming/decompressing data for %s',
        context,
      ),
    )
    return
  }

  pipeline(
    body,
    res,
    logPipelineError(
      logger,
      'Error streaming raw fallback data for %s',
      context,
    ),
  )
}
