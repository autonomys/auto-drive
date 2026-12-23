import { Executor, getDatabase } from '../../drivers/pg.js'
import { InteractionSource, InteractionType } from '@auto-drive/models'

type DBInteraction = {
  id: string
  account_id: string
  type: InteractionType
  size: string
  source: InteractionSource
  cid: string | null
  api_key_id: string | null
  customer_reference: string | null
  created_at: string | Date
}

type Interaction = Omit<DBInteraction, 'size' | 'created_at'> & {
  size: number
  createdAt: Date
  accountId: string
  cid: string | null
}

const mapRows = (rows: DBInteraction[]): Interaction[] => {
  return rows.map((e) => ({
    ...e,
    size: Number(e.size),
    createdAt: new Date(e.created_at),
    accountId: e.account_id,
    cid: e.cid ?? null,
  }))
}

const createInteraction = async (
  id: string,
  accountId: string,
  type: InteractionType,
  size: bigint,
  source: InteractionSource,
  cid?: string,
  apiKeyId?: string,
  customerReference: string | null = null,
  executor?: Executor,
): Promise<Interaction> => {
  const db = executor ?? (await getDatabase())

  const interaction = await db.query<DBInteraction>(
    'INSERT INTO interactions (id, account_id, type, size, source, cid, api_key_id, customer_reference) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *',
    [
      id,
      accountId,
      type,
      size.toString(),
      source,
      cid ?? null,
      apiKeyId ?? null,
      customerReference,
    ],
  )

  return mapRows(interaction.rows)[0]
}

const createCreditConsumption = async (
  interactionId: string,
  consumption: { purchasedCreditId: string; bytes: bigint }[],
  executor: Executor,
): Promise<void> => {
  if (consumption.length === 0) return

  await executor.query(
    `INSERT INTO interaction_credit_consumption (interaction_id, purchased_credit_id, bytes)
     SELECT $1, * FROM UNNEST($2::uuid[], $3::int8[])`,
    [
      interactionId,
      consumption.map((c) => c.purchasedCreditId),
      consumption.map((c) => c.bytes.toString()),
    ],
  )
}

const getInteractionsByAccountIdAndTypeInTimeRange = async (
  accountId: string,
  type: InteractionType,
  start: Date,
  source?: InteractionSource,
  executor?: Executor,
): Promise<Interaction[]> => {
  const db = executor ?? (await getDatabase())

  const interactions = await db.query<DBInteraction>(
    `SELECT * FROM interactions
     WHERE account_id = $1
       AND type = $2
       AND created_at >= $3
       ${source ? 'AND source = $4' : ''}`,
    source
      ? [accountId, type, start.toISOString(), source]
      : [accountId, type, start.toISOString()],
  )

  return mapRows(interactions.rows)
}

// Every byte uploaded under the account with this customer reference, from
// every source.
const getUploadedBytesByCustomerReference = async (
  accountId: string,
  customerReference: string,
  executor?: Executor,
): Promise<bigint> => {
  const db = executor ?? (await getDatabase())
  const result = await db.query<{ bytes: string }>(
    `SELECT COALESCE(SUM(size), 0)::text AS bytes FROM interactions
     WHERE account_id = $1 AND customer_reference = $2 AND type = $3`,
    [accountId, customerReference, InteractionType.Upload],
  )
  return BigInt(result.rows[0].bytes)
}

// getUploadedBytesByCustomerReference for several references. Leaves out those
// with no uploads.
const getUploadedBytesByCustomerReferences = async (
  accountId: string,
  customerReferences: string[],
): Promise<Map<string, bigint>> => {
  const db = await getDatabase()
  const result = await db.query<{ customer_reference: string; bytes: string }>(
    `SELECT customer_reference, SUM(size)::text AS bytes FROM interactions
     WHERE account_id = $1 AND customer_reference = ANY($2) AND type = $3
     GROUP BY customer_reference`,
    [accountId, customerReferences, InteractionType.Upload],
  )
  return new Map(
    result.rows.map((row) => [row.customer_reference, BigInt(row.bytes)]),
  )
}

// Every byte uploaded under the account in the last 24 hours, from every
// source. created_at is a timestamp without time zone set from the database's
// clock, so it is compared with LOCALTIMESTAMP.
const getUploadedBytesInLast24Hours = async (
  accountId: string,
  executor?: Executor,
): Promise<bigint> => {
  const db = executor ?? (await getDatabase())
  const result = await db.query<{ bytes: string }>(
    `SELECT COALESCE(SUM(size), 0)::text AS bytes FROM interactions
     WHERE type = $1 AND account_id = $2
       AND created_at > LOCALTIMESTAMP - interval '24 hours'`,
    [InteractionType.Upload, accountId],
  )
  return BigInt(result.rows[0].bytes)
}

// Every byte a partner end user downloaded free, under the account with this
// customer reference, in the last 24 hours. See getUploadedBytesInLast24Hours
// for the clock.
const getFreeDownloadedBytesInLast24Hours = async (
  accountId: string,
  customerReference: string,
  executor?: Executor,
): Promise<bigint> => {
  const db = executor ?? (await getDatabase())
  const result = await db.query<{ bytes: string }>(
    `SELECT COALESCE(SUM(size), 0)::text AS bytes FROM interactions
     WHERE account_id = $1 AND customer_reference = $2 AND type = $3
       AND source = $4 AND created_at > LOCALTIMESTAMP - interval '24 hours'`,
    [
      accountId,
      customerReference,
      InteractionType.Download,
      InteractionSource.EndUserFree,
    ],
  )
  return BigInt(result.rows[0].bytes)
}

/**
 * Seconds until enough of what getFreeDownloadedBytesInLast24Hours counts has
 * left the 24 hours that at most `allowedBytes` remain, for a caller that
 * found more than that. Null if nothing is in the 24 hours. Downloads recorded
 * at the same moment leave together.
 */
const getSecondsUntilFreeDownloadsFit = async (
  accountId: string,
  customerReference: string,
  allowedBytes: bigint,
  executor?: Executor,
): Promise<number | null> => {
  const db = executor ?? (await getDatabase())
  const result = await db.query<{ seconds: number }>(
    `SELECT GREATEST(1, CEIL(EXTRACT(EPOCH FROM
              created_at + interval '24 hours' - LOCALTIMESTAMP)))::int AS seconds
     FROM (SELECT created_at,
                  SUM(size) OVER () - SUM(size) OVER (ORDER BY created_at)
                    AS left_after
           FROM interactions
           WHERE account_id = $1 AND customer_reference = $2 AND type = $3
             AND source = $4
             AND created_at > LOCALTIMESTAMP - interval '24 hours') w
     WHERE left_after <= $5
     ORDER BY created_at LIMIT 1`,
    [
      accountId,
      customerReference,
      InteractionType.Download,
      InteractionSource.EndUserFree,
      allowedBytes.toString(),
    ],
  )
  return result.rows[0]?.seconds ?? null
}

/**
 * Makes the downloads recorded under this customer reference wait for one
 * another until `client`'s transaction ends, so each is checked against the
 * ones before it.
 */
const lockCustomerReferenceDownloads = async (
  accountId: string,
  customerReference: string,
  client: Executor,
): Promise<void> => {
  await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
    `customer-reference-downloads:${accountId}:${customerReference}`,
  ])
}

export const interactionsRepository = {
  createInteraction,
  createCreditConsumption,
  getInteractionsByAccountIdAndTypeInTimeRange,
  getUploadedBytesByCustomerReference,
  getUploadedBytesByCustomerReferences,
  getUploadedBytesInLast24Hours,
  getFreeDownloadedBytesInLast24Hours,
  getSecondsUntilFreeDownloadsFit,
  lockCustomerReferenceDownloads,
}
