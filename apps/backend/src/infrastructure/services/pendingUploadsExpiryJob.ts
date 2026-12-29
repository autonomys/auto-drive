import { config } from '../../config.js'
import { createLogger } from '../drivers/logger.js'
import { UploadsUseCases } from '../../core/uploads/uploads.js'
import { safeCallback } from '../../shared/utils/safe.js'

const logger = createLogger('PendingUploadsExpiryJob')

// Small batches so no single sweep holds database locks for long.
const BATCH_SIZE = 100

// Deletes pending file and folder uploads that have had no activity for
// config.uploads.pendingExpiryMs. Afterwards, GET /uploads/:uploadId and the
// other upload routes answer 404, telling the client to start a new upload.
const runExpiry = async (): Promise<number> => {
  let deleted = 0
  try {
    for (;;) {
      const batch = await UploadsUseCases.expirePendingUploads(BATCH_SIZE)
      deleted += batch
      if (batch < BATCH_SIZE) {
        break
      }
    }
  } catch (error) {
    logger.error('Failed to expire pending uploads', error)
  }
  if (deleted > 0) {
    logger.info('Expired pending uploads', { deleted })
  }
  return deleted
}

let expiryInterval: NodeJS.Timeout | null = null

const start = (): void => {
  logger.info('Starting pending uploads expiry job', {
    intervalMs: config.uploads.pendingExpiryIntervalMs,
    expiryMs: config.uploads.pendingExpiryMs,
  })
  // Once immediately so a worker restarted more often than the interval
  // still expires abandoned uploads.
  safeCallback(runExpiry)()
  expiryInterval = setInterval(
    safeCallback(runExpiry),
    config.uploads.pendingExpiryIntervalMs,
  )
}

const stop = (): void => {
  logger.info('Stopping pending uploads expiry job')
  if (expiryInterval) {
    clearInterval(expiryInterval)
    expiryInterval = null
  }
}

export const pendingUploadsExpiryJob = {
  start,
  stop,
  _runExpiry: runExpiry,
}
