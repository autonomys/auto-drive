import { UploadType } from '@auto-drive/models'
import { Executor, getDatabase } from '../../drivers/pg.js'

// An upload that reached migrating, kept after its uploads.uploads row is
// removed so its owner can still learn its CID. Pruned after
// config.uploads.completedRetentionMs by completedUploadsPruneJob.
export type CompletedUpload = {
  upload_id: string
  type: UploadType
  name: string
  oauth_provider: string
  oauth_user_id: string
  cid: string
  created_at: Date
  completed_at: Date
}

/**
 * Records that an upload completed with `cid`, copying what a status read needs
 * from its uploads.uploads row. A second call for the same upload changes
 * nothing. Does nothing if the row is gone.
 *
 * created_at is `timestamp` on uploads.uploads, written in the session's time
 * zone, and is read back in it here.
 */
const recordCompletion = async (
  uploadId: string,
  cid: string,
  executor?: Executor,
): Promise<void> => {
  const db = executor ?? (await getDatabase())

  await db.query(
    `INSERT INTO uploads.completed_uploads
       (upload_id, type, name, oauth_provider, oauth_user_id, cid, created_at)
     SELECT id, type, name, oauth_provider, oauth_user_id, $2,
            created_at::timestamptz
       FROM uploads.uploads WHERE id = $1
     ON CONFLICT (upload_id) DO NOTHING`,
    [uploadId, cid],
  )
}

const getCompletedUpload = async (
  uploadId: string,
): Promise<CompletedUpload | null> => {
  const db = await getDatabase()

  const result = await db.query<CompletedUpload>(
    'SELECT * FROM uploads.completed_uploads WHERE upload_id = $1',
    [uploadId],
  )

  return result.rows.at(0) ?? null
}

// Deletes the records of these uploads, if they have any.
const deleteCompletedUploads = async (
  uploadIds: string[],
  executor?: Executor,
): Promise<void> => {
  if (uploadIds.length === 0) {
    return
  }
  const db = executor ?? (await getDatabase())

  await db.query(
    'DELETE FROM uploads.completed_uploads WHERE upload_id = ANY($1::text[])',
    [uploadIds],
  )
}

/**
 * Deletes up to `limit` records completed more than `olderThanMs` ago, oldest
 * first, and returns how many it deleted.
 */
const deleteCompletedBefore = async (
  olderThanMs: number,
  limit: number,
): Promise<number> => {
  const db = await getDatabase()

  const result = await db.query(
    `DELETE FROM uploads.completed_uploads
      WHERE upload_id IN (
        SELECT upload_id FROM uploads.completed_uploads
         WHERE completed_at < now() - ($1::bigint * INTERVAL '1 millisecond')
         ORDER BY completed_at
         LIMIT $2)`,
    [olderThanMs, limit],
  )

  return result.rowCount ?? 0
}

export const completedUploadsRepository = {
  recordCompletion,
  getCompletedUpload,
  deleteCompletedUploads,
  deleteCompletedBefore,
}
