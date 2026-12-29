import { FileUploadOptions } from '@autonomys/auto-dag-data'
import { Executor, getDatabase } from '../../drivers/pg.js'
import { FolderTreeFolder, UploadStatus, UploadType } from '@auto-drive/models'

export type UploadEntry = {
  id: string
  type: UploadType
  status: UploadStatus
  name: string
  file_tree: FolderTreeFolder | null
  mime_type: string | null
  root_upload_id: string
  relative_id: string | null
  oauth_provider: string
  oauth_user_id: string
  upload_options: FileUploadOptions | null
  customer_reference: string | null
  // Set by markUploadCharged, in the transaction that charges the upload.
  charged_at: Date | null
  // Always selected (every read is SELECT *) but previously untyped. Every status
  // transition that anything waits on sets it explicitly — updateUploadEntry,
  // claimUploadForCompletion, releaseUploadCompletionClaim,
  // markMigrationRecoveryAttempt — since the set_timestamp trigger is AFTER
  // UPDATE and therefore a no-op. The one exception is
  // updateUploadStatusByRootUploadId (parking as FAILED), which leaves it stale;
  // that is harmless because nothing selects FAILED rows by age.
  //
  // Do NOT compute an age from this in JS. The column is `timestamp` with no time
  // zone, so node-postgres parses it in the process's zone while Postgres wrote
  // it in the session's — see getUploadAgeMs, which is what every age comparison
  // goes through.
  updated_at: Date
}

export const createUploadEntry = async (
  id: string,
  type: UploadType,
  status: UploadStatus,
  name: string,
  file_tree: FolderTreeFolder | null,
  mime_type: string | null,
  root_upload_id: string | null,
  relative_id: string | null,
  oauth_provider: string,
  oauth_user_id: string,
  upload_options: FileUploadOptions | null,
  customer_reference: string | null = null,
  executor?: Executor,
): Promise<UploadEntry> => {
  const db = executor ?? (await getDatabase())

  const result = await db.query(
    'INSERT INTO uploads.uploads (id, type, status, name, file_tree, mime_type, root_upload_id, relative_id, oauth_provider, oauth_user_id, upload_options, customer_reference) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING *',
    [
      id,
      type,
      status,
      name,
      file_tree,
      mime_type,
      root_upload_id,
      relative_id,
      oauth_provider,
      oauth_user_id,
      upload_options,
      customer_reference,
    ],
  )

  return result.rows[0]
}

export const getUploadEntryById = async (
  id: string,
  executor?: Executor,
): Promise<UploadEntry | null> => {
  const db = executor ?? (await getDatabase())

  const result = await db.query('SELECT * FROM uploads.uploads WHERE id = $1', [
    id,
  ])

  return result.rows.at(0) ?? null
}

// Sets updated_at explicitly on every edit. The set_timestamp trigger on
// uploads.uploads is declared AFTER UPDATE, so its NEW.updated_at assignment is
// a no-op and the column is otherwise never refreshed. Migration recovery
// depends on this: completeUpload flips a root upload to MIGRATING through this
// function, so updated_at then marks when the upload *entered* MIGRATING —
// which getStuckRootMigrations uses as the staleness anchor. Without this, the
// column would keep the row's created_at and recovery could re-enqueue while
// the original migration is still running.
export const updateUploadEntry = async (
  upload: UploadEntry,
  executor?: Executor,
): Promise<UploadEntry> => {
  const db = executor ?? (await getDatabase())

  const result = await db.query(
    'UPDATE uploads.uploads SET status = $2, file_tree = $3, mime_type = $4, root_upload_id = $5, relative_id = $6, upload_options = $7, updated_at = NOW() WHERE id = $1 RETURNING *',
    [
      upload.id,
      upload.status,
      upload.file_tree,
      upload.mime_type,
      upload.root_upload_id,
      upload.relative_id,
      upload.upload_options,
    ],
  )

  return result.rows[0]
}

/**
 * Atomically claims a PENDING upload for completion, returning false if someone
 * else holds the claim.
 *
 * A plain read-then-act guard in completeUpload is not enough: two overlapping
 * calls for the same upload (a client timeout retry while the first is still in
 * flight) would both read PENDING and both run the completion processing, which
 * re-charges upload credits (and, before blockstore_root_node_unique_idx, also
 * duplicated the root blockstore node). A single conditional UPDATE makes the
 * transition a compare-and-swap, so exactly one caller can win regardless of how
 * many API processes are running.
 *
 * A claim older than staleClaimMs is re-claimable so a process that died
 * mid-completion does not strand the upload: COMPLETING is not selected by
 * getStuckRootMigrations (correctly — there is no root node to migrate yet), so
 * without this the row would never become completable again.
 */
export const claimUploadForCompletion = async (
  id: string,
  staleClaimMs: number,
): Promise<boolean> => {
  const db = await getDatabase()

  const result = await db.query(
    `UPDATE uploads.uploads
     SET status = $2, updated_at = NOW()
     WHERE id = $1
       AND (
         status = $3
         OR (status = $2 AND updated_at < NOW() - ($4::bigint * INTERVAL '1 millisecond'))
       )
     RETURNING id`,
    [id, UploadStatus.COMPLETING, UploadStatus.PENDING, staleClaimMs],
  )

  return result.rowCount === 1
}

/**
 * How long ago an upload's updated_at was stamped, in milliseconds, computed by
 * Postgres.
 *
 * The subtraction has to happen in SQL. uploads.uploads.updated_at is `timestamp`
 * with no time zone and every writer sets it with NOW(), so the stored value is
 * the DB session's local wall clock; node-postgres then parses that string in the
 * *process's* zone. `Date.now() - new Date(upload.updated_at).getTime()` is
 * therefore only right while the two zones agree, and nothing pins TZ in the
 * pool, the compose files or the Dockerfile — one DB string parses to 12:00:00Z,
 * 11:00:00Z or 19:00:00Z under UTC, Europe/London and America/Los_Angeles.
 *
 * The consequences are not symmetric but both are bad. Under a positive offset
 * every age reads too old, so a claim taken seconds ago looks stale and
 * abortUpload would tear down a LIVE completion — precisely what it promises not
 * to do. Under a negative offset nothing is ever stale, so a stranded COMPLETING
 * row stays un-abortable and a migration re-drive never fires.
 *
 * Subtracting inside a single session cancels the zone out, which is what
 * getStuckRootMigrations and claimUploadForCompletion already get for free by
 * comparing in SQL. Returns null when the row does not exist.
 */
export const getUploadAgeMs = async (id: string): Promise<number | null> => {
  const db = await getDatabase()

  const result = await db.query<{ age_ms: string }>(
    `SELECT EXTRACT(EPOCH FROM (NOW() - updated_at)) * 1000 AS age_ms
     FROM uploads.uploads
     WHERE id = $1`,
    [id],
  )

  const ageMs = result.rows.at(0)?.age_ms
  return ageMs === undefined ? null : Number(ageMs)
}

// Releases a completion claim so the client can retry. Only ever moves a row we
// still hold (COMPLETING) back to PENDING — never touches an upload that has
// already reached MIGRATING or a terminal state.
export const releaseUploadCompletionClaim = async (
  id: string,
): Promise<void> => {
  const db = await getDatabase()

  await db.query(
    'UPDATE uploads.uploads SET status = $2, updated_at = NOW() WHERE id = $1 AND status = $3',
    [id, UploadStatus.PENDING, UploadStatus.COMPLETING],
  )
}

/**
 * Marks the upload charged, in `client`'s transaction, which must be the one
 * that charges it. False if it was charged already: a completion retried after
 * its charge committed, or a second completion under a stale claim. The row
 * lock makes a concurrent call wait for the first to commit or roll back.
 */
export const markUploadCharged = async (
  id: string,
  client: Executor,
): Promise<boolean> => {
  const result = await client.query(
    `UPDATE uploads.uploads SET charged_at = NOW()
     WHERE id = $1 AND charged_at IS NULL
     RETURNING id`,
    [id],
  )
  return result.rowCount === 1
}

export const updateUploadStatusByRootUploadId = async (
  root_upload_id: string,
  status: UploadStatus,
): Promise<void> => {
  const db = await getDatabase()

  await db.query(
    'UPDATE uploads.uploads SET status = $2 WHERE root_upload_id = $1',
    [root_upload_id, status],
  )
}

export const deleteUploadEntry = async (id: string): Promise<void> => {
  const db = await getDatabase()

  await db.query('DELETE FROM uploads.uploads WHERE id = $1', [id])
}

export const getUploadEntriesByrootId = async (
  root_upload_id: string,
): Promise<UploadEntry[]> => {
  const db = await getDatabase()

  const result = await db.query(
    'SELECT * FROM uploads.uploads WHERE root_upload_id = $1',
    [root_upload_id],
  )

  return result.rows
}

const getUploadEntriesByRelativeId = async (
  root_upload_id: string,
  relative_id: string,
): Promise<UploadEntry | null> => {
  const db = await getDatabase()

  // md5(relative_id) for the index: see getFileInFolder.
  const result = await db.query(
    `SELECT * FROM uploads.uploads
      WHERE root_upload_id = $2 AND md5(relative_id) = md5($1)
        AND relative_id = $1
      LIMIT 1`,
    [relative_id, root_upload_id],
  )

  return result.rows.at(0) ?? null
}

// The file of a folder upload with this relative ID: the oldest, should an
// older process have created more than one. Matched on md5(relative_id) too,
// which is what uploads_root_upload_id_relative_id_md5_idx indexes, as a
// relative ID can be too long for an index entry.
const getFileInFolder = async (
  root_upload_id: string,
  relative_id: string,
  executor?: Executor,
): Promise<UploadEntry | null> => {
  const db = executor ?? (await getDatabase())

  const result = await db.query(
    `SELECT * FROM uploads.uploads
      WHERE root_upload_id = $1 AND md5(relative_id) = md5($2)
        AND relative_id = $2 AND type = $3
      ORDER BY created_at, id
      LIMIT 1`,
    [root_upload_id, relative_id, UploadType.FILE],
  )

  return result.rows.at(0) ?? null
}

// Reads and locks an upload's row until `client`'s transaction ends.
const lockUploadEntry = async (
  id: string,
  client: Executor,
): Promise<UploadEntry | null> => {
  const result = await client.query(
    'SELECT * FROM uploads.uploads WHERE id = $1 FOR NO KEY UPDATE',
    [id],
  )

  return result.rows.at(0) ?? null
}

// When the upload was created. created_at is `timestamp`, written in the
// session's time zone, so Postgres converts it rather than node-postgres, which
// would read it in the process's.
const getUploadCreatedAt = async (id: string): Promise<Date | null> => {
  const db = await getDatabase()

  const result = await db.query<{ created_at: Date }>(
    'SELECT created_at::timestamptz AS created_at FROM uploads.uploads WHERE id = $1',
    [id],
  )

  return result.rows.at(0)?.created_at ?? null
}

const getUploadsByRoot = async (uploadId: string): Promise<UploadEntry[]> => {
  const db = await getDatabase()

  const result = await db.query(
    'SELECT * FROM uploads.uploads WHERE root_upload_id = $1',
    [uploadId],
  )

  return result.rows
}

const getUploadsByStatus = async (
  status: UploadStatus,
  limit: number = 100,
): Promise<UploadEntry[]> => {
  const db = await getDatabase()

  const result = await db.query(
    'SELECT * FROM uploads.uploads WHERE id = root_upload_id AND status = $1 LIMIT $2',
    [status, limit],
  )

  return result.rows
}

const getStatusByCID = async (cid: string): Promise<UploadStatus | null> => {
  const db = await getDatabase()
  const result = await db.query<{
    status: UploadStatus
  }>(
    'SELECT status FROM uploads.uploads LEFT JOIN uploads.blockstore ON uploads.uploads.id = uploads.blockstore.upload_id WHERE uploads.blockstore.cid = $1',
    [cid],
  )

  return result.rows.at(0)?.status ?? null
}

// Returns the IDs of the rows it deleted.
const deleteEntriesByRootUploadId = async (
  rootUploadId: string,
  executor?: Executor,
): Promise<string[]> => {
  const db = executor ?? (await getDatabase())

  const result = await db.query<{ id: string }>(
    'DELETE FROM uploads.uploads WHERE root_upload_id = $1 RETURNING id',
    [rootUploadId],
  )
  return result.rows.map((r) => r.id)
}

// Root uploads that have been MIGRATING longer than the staleness window.
// updated_at is set explicitly when the upload enters MIGRATING (completeUpload
// -> updateUploadEntry) and again on each recovery attempt
// (markMigrationRecoveryAttempt); the AFTER-UPDATE set_timestamp trigger cannot
// maintain the column, so those explicit writes are what make it track time in
// MIGRATING. The window therefore excludes migrations still legitimately in
// flight and rate-limits re-drives of genuinely stuck ones.
const getStuckRootMigrations = async (
  stalenessMs: number,
  limit: number,
): Promise<string[]> => {
  const db = await getDatabase()

  const result = await db.query<{ id: string }>(
    `SELECT id FROM uploads.uploads
      WHERE status = $1
        AND id = root_upload_id
        AND updated_at < NOW() - (INTERVAL '1 millisecond' * $2)
      ORDER BY updated_at ASC
      LIMIT $3`,
    [UploadStatus.MIGRATING, stalenessMs, limit],
  )

  return result.rows.map((row) => row.id)
}

// Stamp updated_at so the given root uploads drop out of
// getStuckRootMigrations for a full staleness window after a recovery attempt.
const markMigrationRecoveryAttempt = async (ids: string[]): Promise<void> => {
  if (ids.length === 0) return
  const db = await getDatabase()

  await db.query(
    `UPDATE uploads.uploads SET updated_at = NOW()
      WHERE id = ANY($1) AND id = root_upload_id AND status = $2`,
    [ids, UploadStatus.MIGRATING],
  )
}

// Transaction-scoped advisory lock serialising concurrent root upload creation
// for the same user so the per-user pending upload limit cannot be raced.
const lockUserPendingUploads = async (
  oauthProvider: string,
  oauthUserId: string,
  executor: Executor,
): Promise<void> => {
  await executor.query(
    'SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))',
    [oauthProvider, oauthUserId],
  )
}

// Counts root uploads (standalone files and folder uploads; files inside a
// folder share the folder's root_upload_id) currently pending for a user.
const countPendingRootUploadsByUser = async (
  oauthProvider: string,
  oauthUserId: string,
  executor?: Executor,
): Promise<number> => {
  const db = executor ?? (await getDatabase())

  const result = await db.query<{ count: number }>(
    `SELECT COUNT(*)::int AS count
       FROM uploads.uploads
      WHERE oauth_provider = $1
        AND oauth_user_id = $2
        AND id = root_upload_id
        AND status = $3`,
    [oauthProvider, oauthUserId, UploadStatus.PENDING],
  )

  return result.rows[0]?.count ?? 0
}

// Root pending uploads with no activity (creation, status update, or received
// file part across the root and all its children) for longer than expiryMs,
// excluding any upload whose root is not PENDING or that has a child currently
// COMPLETING. A completed file inside a still-pending folder stays MIGRATING
// until the folder itself completes, so MIGRATING children do not block an
// abandoned folder from expiring once their activity ages past expiryMs.
// All age comparisons happen in SQL so DB/process timezone skew cannot affect
// the cutoff (see getUploadAgeMs).
const getExpiredPendingRootUploadIds = async (
  expiryMs: number,
  limit: number,
): Promise<string[]> => {
  const db = await getDatabase()

  const result = await db.query<{ id: string }>(
    `SELECT u.id
       FROM uploads.uploads u
      WHERE u.id = u.root_upload_id
        AND u.status = $1
        AND GREATEST(u.created_at, u.updated_at) < NOW() - ($2::bigint * INTERVAL '1 millisecond')
        AND NOT EXISTS (
          SELECT 1
            FROM uploads.uploads c
           WHERE c.root_upload_id = u.id
             AND (
               c.status = $3
               OR GREATEST(c.created_at, c.updated_at) >= NOW() - ($2::bigint * INTERVAL '1 millisecond')
             )
        )
        AND NOT EXISTS (
          SELECT 1
            FROM uploads.uploads c
            JOIN uploads.file_parts fp ON fp.upload_id = c.id
           WHERE c.root_upload_id = u.id
             AND fp.created_at >= NOW() - ($2::bigint * INTERVAL '1 millisecond')
        )
      ORDER BY u.updated_at ASC
      LIMIT $4`,
    [UploadStatus.PENDING, expiryMs, UploadStatus.COMPLETING, limit],
  )

  return result.rows.map((row) => row.id)
}

// Locks the entire upload tree (root and all children) with FOR UPDATE before
// re-checking expiry and deleting. FOR UPDATE blocks concurrent file_parts
// inserts (which take FOR KEY SHARE on uploads.uploads), createFileInFolder
// (which locks the folder root), and claimUploadForCompletion on both root and
// children. Returns the deleted upload IDs, or [] if a concurrent request
// changed state or added activity since selection.
const deleteExpiredPendingRootUpload = async (
  rootUploadId: string,
  expiryMs: number,
  executor: Executor,
): Promise<string[]> => {
  const lockedTree = await executor.query<{ id: string }>(
    `SELECT id
       FROM uploads.uploads
      WHERE root_upload_id = $1
      ORDER BY id
        FOR UPDATE`,
    [rootUploadId],
  )

  if (lockedTree.rowCount === 0) {
    return []
  }

  const eligible = await executor.query<{ id: string }>(
    `SELECT u.id
       FROM uploads.uploads u
      WHERE u.id = $1
        AND u.id = u.root_upload_id
        AND u.status = $2
        AND GREATEST(u.created_at, u.updated_at) < NOW() - ($3::bigint * INTERVAL '1 millisecond')
        AND NOT EXISTS (
          SELECT 1
            FROM uploads.uploads c
           WHERE c.root_upload_id = u.id
             AND (
               c.status = $4
               OR GREATEST(c.created_at, c.updated_at) >= NOW() - ($3::bigint * INTERVAL '1 millisecond')
             )
        )
        AND NOT EXISTS (
          SELECT 1
            FROM uploads.uploads c
            JOIN uploads.file_parts fp ON fp.upload_id = c.id
           WHERE c.root_upload_id = u.id
             AND fp.created_at >= NOW() - ($3::bigint * INTERVAL '1 millisecond')
        )`,
    [rootUploadId, UploadStatus.PENDING, expiryMs, UploadStatus.COMPLETING],
  )

  if (eligible.rowCount !== 1) {
    return []
  }

  return deleteEntriesByRootUploadId(rootUploadId, executor)
}

export const uploadsRepository = {
  createUploadEntry,
  getUploadEntryById,
  updateUploadEntry,
  deleteUploadEntry,
  getUploadsByRoot,
  getUploadEntriesByRelativeId,
  getFileInFolder,
  lockUploadEntry,
  getUploadCreatedAt,
  getUploadsByStatus,
  getStatusByCID,
  claimUploadForCompletion,
  releaseUploadCompletionClaim,
  markUploadCharged,
  getUploadAgeMs,
  updateUploadStatusByRootUploadId,
  deleteEntriesByRootUploadId,
  getStuckRootMigrations,
  markMigrationRecoveryAttempt,
  lockUserPendingUploads,
  countPendingRootUploadsByUser,
  getExpiredPendingRootUploadIds,
  deleteExpiredPendingRootUpload,
}
