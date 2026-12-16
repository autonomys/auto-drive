import { config } from '../../config.js'
import { createLogger } from '../drivers/logger.js'
import { completedUploadsRepository } from '../repositories/uploads/completedUploads.js'
import { safeCallback } from '../../shared/utils/safe.js'

const logger = createLogger('CompletedUploadsPruneJob')

// Small batches, so no single delete holds its locks for long.
const BATCH_SIZE = 1000

// Deletes the completion records older than the retention period. After that,
// GET /uploads/:uploadId and a repeated completion answer 404 for the upload.
const runPrune = async (): Promise<number> => {
  let deleted = 0
  try {
    for (;;) {
      const batch = await completedUploadsRepository.deleteCompletedBefore(
        config.uploads.completedRetentionMs,
        BATCH_SIZE,
      )
      deleted += batch
      if (batch < BATCH_SIZE) {
        break
      }
    }
  } catch (error) {
    logger.error('Failed to prune completed uploads', error)
  }
  if (deleted > 0) {
    logger.info('Pruned completed uploads', { deleted })
  }
  return deleted
}

let pruneInterval: NodeJS.Timeout | null = null

const start = (): void => {
  logger.info('Starting completed uploads prune job', {
    intervalMs: config.uploads.completedPruneIntervalMs,
    retentionMs: config.uploads.completedRetentionMs,
  })
  // Once now as well, so a worker restarted more often than the interval
  // still prunes.
  safeCallback(runPrune)()
  pruneInterval = setInterval(
    safeCallback(runPrune),
    config.uploads.completedPruneIntervalMs,
  )
}

const stop = (): void => {
  logger.info('Stopping completed uploads prune job')
  if (pruneInterval) {
    clearInterval(pruneInterval)
    pruneInterval = null
  }
}

export const completedUploadsPruneJob = {
  start,
  stop,
  _runPrune: runPrune,
}
