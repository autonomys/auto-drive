import { Executor, getDatabase } from '../../drivers/pg.js'

interface FilePart {
  upload_id: string
  part_index: number
  data: Buffer
  created_at: Date
  updated_at: Date
}

// Stores a part unless one is already stored at its index, and returns null
// then: a stored part is never replaced (see uploadChunk).
const addChunk = async (
  part: FilePart,
  executor?: Executor,
): Promise<FilePart | null> => {
  const db = executor ?? (await getDatabase())

  return db
    .query<FilePart>(
      `INSERT INTO uploads.file_parts (upload_id, part_index, data)
       VALUES ($1, $2, $3)
       ON CONFLICT (upload_id, part_index) DO NOTHING
       RETURNING *`,
      [part.upload_id, part.part_index, part.data],
    )
    .then((result) => result.rows.at(0) ?? null)
}

const getChunksByUploadId = async (uploadId: string): Promise<FilePart[]> => {
  const db = await getDatabase()

  return db
    .query<FilePart>('SELECT * FROM uploads.file_parts WHERE upload_id = $1', [
      uploadId,
    ])
    .then((result) => result.rows)
}

const getChunkByUploadIdAndPartIndex = async (
  uploadId: string,
  partIndex: number,
  executor?: Executor,
): Promise<FilePart | null> => {
  const db = executor ?? (await getDatabase())

  return db
    .query<FilePart>(
      'SELECT * FROM uploads.file_parts WHERE upload_id = $1 AND part_index = $2',
      [uploadId, partIndex],
    )
    .then((result) => result.rows[0])
}

// Returns part_index values above `index`, without selecting the data column
// (which can be multi-GB per part).
const getPartIndicesGreaterThan = async (
  uploadId: string,
  index: number,
  executor?: Executor,
): Promise<number[]> => {
  const db = executor ?? (await getDatabase())

  return db
    .query<{ part_index: number }>(
      `SELECT part_index FROM uploads.file_parts
       WHERE upload_id = $1 AND part_index > $2
       ORDER BY part_index`,
      [uploadId, index],
    )
    .then((result) => result.rows.map((r) => r.part_index))
}

const getUploadFilePartsSize = async (
  uploadId: string,
  executor?: Executor,
): Promise<bigint | null> => {
  const db = executor ?? (await getDatabase())

  return db
    .query<{
      total_size: string
    }>(
      'SELECT SUM(LENGTH(data)) AS total_size FROM uploads.file_parts WHERE upload_id = $1',
      [uploadId],
    )
    .then((result) => BigInt(result.rows.at(0)?.total_size ?? '0').valueOf())
}

// The indexes of an upload's stored parts, in order, and their total size, in
// one statement, so a part stored meanwhile counts in both or in neither.
const getReceivedParts = async (
  uploadId: string,
): Promise<{ indices: number[]; bytes: number }> => {
  const db = await getDatabase()

  const result = await db.query<{ indices: number[]; bytes: string }>(
    `SELECT COALESCE(array_agg(part_index ORDER BY part_index), '{}') AS indices,
            COALESCE(SUM(LENGTH(data)), 0) AS bytes
       FROM uploads.file_parts WHERE upload_id = $1`,
    [uploadId],
  )
  const { indices, bytes } = result.rows[0]
  return { indices, bytes: Number(bytes) }
}

const deleteChunksByUploadId = async (uploadId: string): Promise<void> => {
  const db = await getDatabase()

  await db.query('DELETE FROM uploads.file_parts WHERE upload_id = $1', [
    uploadId,
  ])
}

export const filePartsRepository = {
  addChunk,
  getChunksByUploadId,
  getChunkByUploadIdAndPartIndex,
  getPartIndicesGreaterThan,
  getUploadFilePartsSize,
  getReceivedParts,
  deleteChunksByUploadId,
}
