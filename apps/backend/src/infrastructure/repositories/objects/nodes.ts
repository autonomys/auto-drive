import { MetadataType } from '@autonomys/auto-dag-data'
import { getDatabase } from '../../drivers/pg.js'
import pgFormat from 'pg-format'
import z from 'zod'

export type Node = z.infer<typeof NodeSchema>

export type NodeBlockchainData = Omit<
  Node,
  'encoded_node' | 'root_cid' | 'head_cid' | 'type'
>

export const NodeSchema = z.object({
  cid: z.string(),
  root_cid: z.string(),
  head_cid: z.string(),
  type: z.string(),
  encoded_node: z.string(),
  piece_index: z.number().nullable(),
  piece_offset: z.number().nullable(),
  block_published_on: z.number().nullable(),
  tx_published_on: z.string().nullable(),
})

const saveNode = async (node: Node) => {
  const db = await getDatabase()

  return db.query({
    text: 'INSERT INTO nodes (cid, root_cid, head_cid, type, encoded_node) VALUES ($1, $2, $3, $4, $5);',
    values: [
      node.cid,
      node.root_cid,
      node.head_cid,
      node.type,
      node.encoded_node,
    ],
  })
}

const saveNodes = async (nodes: Node[]) => {
  // Writing nothing has to mean nothing. pg-format expands `VALUES %L` over an
  // empty array to the empty string, so the statement below would go to
  // Postgres as `INSERT INTO nodes (...) VALUES ` and raise `syntax error at
  // end of input` — an empty list is the one input that turns a no-op into a
  // hard failure. Callers reach this legitimately (a migration batch whose every
  // node was already written by an earlier batch), so absorb it here as well as
  // at the call site: nothing else in this file has an arity-dependent SQL
  // shape, and this is the layer that owns the shape.
  if (nodes.length === 0) return

  const db = await getDatabase()

  return db.query({
    text: pgFormat(
      'INSERT INTO nodes (cid, root_cid, head_cid, type, encoded_node, piece_index, piece_offset, block_published_on, tx_published_on) VALUES %L',
      nodes.map((node) => [
        node.cid,
        node.root_cid,
        node.head_cid,
        node.type,
        node.encoded_node,
        node.piece_index,
        node.piece_offset,
        node.block_published_on,
        node.tx_published_on,
      ]),
    ),
  })
}

/**
 * Inserts only the nodes whose (root_cid, head_cid, cid) the table does not
 * hold yet, and gives back their data to existing rows that have none. Rows
 * already there keep whatever publish and archive state they carry: only a
 * NULL encoded_node is written, so a concurrent publish confirmation on the
 * same row is not lost. The nodes of one call must be distinct: the check does
 * not see rows inserted by the same statement.
 */
const saveMissingNodes = async (
  nodes: Pick<
    Node,
    'cid' | 'root_cid' | 'head_cid' | 'type' | 'encoded_node'
  >[],
) => {
  if (nodes.length === 0) return

  const db = await getDatabase()

  // Parameters, not pg-format: it escapes the node data one character at a time,
  // which blocks the event loop for longer than the query takes.
  return db.query({
    text: `
      WITH v AS (
        SELECT *
        FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[])
          AS u(cid, root_cid, head_cid, type, encoded_node)
      ),
      restored AS (
        UPDATE nodes n
        SET encoded_node = v.encoded_node
        FROM v
        WHERE n.root_cid = v.root_cid
          AND n.cid = v.cid
          AND n.head_cid = v.head_cid
          AND n.encoded_node IS NULL
      )
      INSERT INTO nodes (cid, root_cid, head_cid, type, encoded_node)
      SELECT v.cid, v.root_cid, v.head_cid, v.type, v.encoded_node
      FROM v
      WHERE NOT EXISTS (
        SELECT 1 FROM nodes n
        WHERE n.root_cid = v.root_cid
          AND n.cid = v.cid
          AND n.head_cid = v.head_cid
      )`,
    values: [
      nodes.map((node) => node.cid),
      nodes.map((node) => node.root_cid),
      nodes.map((node) => node.head_cid),
      nodes.map((node) => node.type),
      nodes.map((node) => node.encoded_node),
    ],
  })
}

const getNode = async (cid: string) => {
  const db = await getDatabase()

  return db
    .query<Node>({
      text: 'SELECT * FROM nodes WHERE cid = $1',
      values: [cid],
    })
    .then((e) => (e.rows.length > 0 ? e.rows[0] : undefined))
}

/**
 * Read both tables in one statement so they share a READ COMMITTED snapshot.
 * Separate queries can miss nodes before migration commits and then miss the
 * blockstore after cleanup, even though a copy was present the whole time.
 */
const resolveEncodedNodes = async (
  cids: string[],
): Promise<Map<string, string>> => {
  if (cids.length === 0) return new Map()

  const db = await getDatabase()
  // Probe once per distinct CID. LIMIT avoids reading duplicate payloads and
  // COALESCE skips the blockstore when a non-archived nodes copy exists. No
  // payload sort is needed to establish precedence or collapse duplicates.
  const distinctCids = [...new Set(cids)]
  const result = await db.query<{ cid: string; encoded_node: string | null }>({
    text: `SELECT k.cid, COALESCE(
             (SELECT encoded_node FROM nodes
              WHERE nodes.cid = k.cid AND encoded_node IS NOT NULL LIMIT 1),
             (SELECT encode(data, 'base64') FROM uploads.blockstore
              WHERE blockstore.cid = k.cid LIMIT 1)
           ) AS encoded_node
           FROM unnest($1::text[]) AS k(cid)`,
    values: [distinctCids],
  })

  // Filter in application code: a SQL filter can evaluate the subqueries twice.
  const resolved = new Map<string, string>()
  for (const row of result.rows) {
    if (row.encoded_node !== null) resolved.set(row.cid, row.encoded_node)
  }
  return resolved
}

const getNodesByHeadCid = async (headCid: string) => {
  const db = await getDatabase()

  return db
    .query<Omit<Node, 'encoded_node'>>({
      text: 'SELECT cid, root_cid, head_cid, type, piece_index, piece_offset FROM nodes WHERE head_cid = $1',
      values: [headCid],
    })
    .then((e) => e.rows)
}

const getNodesByRootCid = async (rootCid: string) => {
  const db = await getDatabase()

  return db
    .query<Omit<Node, 'encoded_node'>>({
      text: 'SELECT cid, root_cid, head_cid, type, piece_index, piece_offset FROM nodes WHERE root_cid = $1',
      values: [rootCid],
    })
    .then((e) => e.rows)
}

const getNodeCount = async ({
  type,
  cid,
  headCid,
  rootCid,
}: {
  type?: MetadataType
  cid?: string
  headCid?: string
  rootCid?: string
}) => {
  const db = await getDatabase()

  let query =
    'SELECT count(block_published_on) as published_count, count(piece_index) as archived_count, count(*) as total_count, min(block_published_on) as min_published_block, max(block_published_on) as max_published_block FROM nodes'
  const params = []
  const conditions = []

  if (type) {
    conditions.push(`type = $${conditions.length + 1}`)
    params.push(type)
  }

  if (cid) {
    conditions.push(`cid = $${conditions.length + 1}`)
    params.push(cid)
  }

  if (headCid) {
    conditions.push(`head_cid = $${conditions.length + 1}`)
    params.push(headCid)
  }

  if (rootCid) {
    conditions.push(`root_cid = $${conditions.length + 1}`)
    params.push(rootCid)
  }

  if (conditions.length > 0) {
    query += ' WHERE ' + conditions.join(' AND ')
  }

  return db
    .query<{
      published_count: string
      archived_count: string
      total_count: string
      min_published_block: number | null
      max_published_block: number | null
    }>({
      text: query,
      values: params,
    })
    .then((e) => ({
      totalCount: Number(e.rows[0].total_count),
      publishedCount: Number(e.rows[0].published_count),
      archivedCount: Number(e.rows[0].archived_count),
      minPublishedBlock: e.rows[0].min_published_block,
      maxPublishedBlock: e.rows[0].max_published_block,
    }))
}

const getArchivingNodesCID = async () => {
  const db = await getDatabase()

  return db
    .query<{ cid: string }>({
      text: 'SELECT cid FROM nodes WHERE piece_index IS NULL and piece_offset IS NULL',
    })
    .then((e) => e.rows.map((e) => e.cid))
}

const setNodeArchivingData = async ({
  cid,
  pieceIndex,
  pieceOffset,
}: {
  cid: string
  pieceIndex: number
  pieceOffset: number
}) => {
  const db = await getDatabase()

  return db.query({
    text: 'UPDATE nodes SET piece_index = $1, piece_offset = $2 WHERE cid = $3 AND piece_index IS NULL AND piece_offset IS NULL',
    values: [pieceIndex, pieceOffset, cid],
  })
}

/**
 * Removes encoded_node data for all *published* nodes under a root_cid.
 *
 * Only nodes with `block_published_on IS NOT NULL` are stripped — their
 * data is already immutably on-chain and the local copy is no longer
 * needed.  Unpublished nodes retain their encoded_node so the publishing
 * recovery job can still re-enqueue them.
 */
const removeNodeDataByRootCid = async (rootCid: string) => {
  const db = await getDatabase()

  return db.query({
    text: `UPDATE nodes
           SET encoded_node = NULL
           WHERE root_cid = $1
             AND block_published_on IS NOT NULL`,
    values: [rootCid],
  })
}

const removeNodeByRootCid = async (rootCid: string) => {
  const db = await getDatabase()

  return db.query({
    text: 'DELETE FROM nodes WHERE root_cid = $1',
    values: [rootCid],
  })
}
const getNodesByCids = async (cids: string[]): Promise<Node[]> => {
  const db = await getDatabase()

  return db
    .query<Node>({
      text: 'SELECT * FROM nodes WHERE cid = ANY($1)',
      values: [cids],
    })
    .then((e) => e.rows)
}

const updateNodePublishedOn = async (
  cid: string,
  blockPublishedOn: number,
  txPublishedOn: string,
) => {
  const db = await getDatabase()

  return db.query({
    text: `UPDATE nodes
           SET block_published_on = $1,
               tx_published_on = $2
           WHERE cid = $3`,
    values: [blockPublishedOn, txPublishedOn, cid],
  })
}

const getUnreconciledNodes = async (limit: number) => {
  const db = await getDatabase()

  return db
    .query<Pick<Node, 'cid' | 'head_cid'>>({
      text: `
        SELECT n.cid, n.head_cid
        FROM nodes n
        JOIN metadata m ON n.head_cid = m.head_cid
        WHERE n.block_published_on IS NOT NULL
          AND n.piece_index IS NULL
          AND n.piece_offset IS NULL
        ORDER BY m.created_at DESC
        LIMIT $1
      `,
      values: [limit],
    })
    .then((e) => e.rows)
}

const getUnreconciledNodesCount = async () => {
  const db = await getDatabase()

  return db
    .query<{ count: string }>({
      text: `
        SELECT COUNT(*) as count
        FROM nodes n
        JOIN metadata m ON n.head_cid = m.head_cid
        WHERE n.block_published_on IS NOT NULL
          AND n.piece_index IS NULL
          AND n.piece_offset IS NULL
      `,
    })
    .then((e) => Number(e.rows[0].count))
}

const getLastArchivedPieceNode = async () => {
  const db = await getDatabase()

  return db
    .query<Node>({
      text: 'SELECT * FROM nodes WHERE piece_index IS NOT NULL AND piece_offset IS NOT NULL ORDER BY piece_index DESC LIMIT 1',
    })
    .then((e) => e.rows.at(0))
}

const getNodesCountWithoutDataByRootCid = async (rootCid: string) => {
  const db = await getDatabase()
  return db.query<{ count: number }>({
    text: 'SELECT COUNT(*) as count FROM nodes WHERE root_cid = $1 AND encoded_node IS NULL',
    values: [rootCid],
  })
}

const getNodeBlockchainData = async (
  cid: string,
): Promise<NodeBlockchainData | undefined> => {
  const db = await getDatabase()

  return db
    .query<NodeBlockchainData>({
      text: 'SELECT cid, block_published_on, tx_published_on, piece_index, piece_offset FROM nodes WHERE cid = $1 AND block_published_on IS NOT NULL',
      values: [cid],
    })
    .then((e) => e.rows.at(0))
}

const getNodesBlockchainDataBatch = async (
  cids: string[],
): Promise<NodeBlockchainData[]> => {
  if (cids.length === 0) return []

  const db = await getDatabase()

  return db
    .query<NodeBlockchainData>({
      text: 'SELECT DISTINCT ON (cid) cid, block_published_on, tx_published_on, piece_index, piece_offset FROM nodes WHERE cid = ANY($1) AND block_published_on IS NOT NULL ORDER BY cid, block_published_on DESC',
      values: [cids],
    })
    .then((e) => e.rows)
}

const updateNodeBlockchainData = async (
  rootCid: string,
  cid: string,
  blockchainData: NodeBlockchainData,
) => {
  const db = await getDatabase()
  return db.query({
    text: 'UPDATE nodes SET block_published_on = $1, tx_published_on = $2, piece_index = $3, piece_offset = $4 WHERE root_cid = $5 AND cid = $6',
    values: [
      blockchainData.block_published_on,
      blockchainData.tx_published_on,
      blockchainData.piece_index,
      blockchainData.piece_offset,
      rootCid,
      cid,
    ],
  })
}

const updateNodesBlockchainDataBatch = async (
  updates: Array<{
    rootCid: string
    cid: string
    blockchainData: NodeBlockchainData
  }>,
) => {
  if (updates.length === 0) return

  const db = await getDatabase()

  // Use a single query with VALUES to batch update
  // Group by (rootCid, cid) to avoid duplicates
  const uniqueUpdates = Array.from(
    new Map(updates.map((u) => [`${u.rootCid}:${u.cid}`, u])).values(),
  )

  const payload = uniqueUpdates.map((u) => ({
    block_published_on: u.blockchainData.block_published_on,
    tx_published_on: u.blockchainData.tx_published_on,
    piece_index: u.blockchainData.piece_index,
    piece_offset: u.blockchainData.piece_offset,
    root_cid: u.rootCid,
    cid: u.cid,
  }))

  return db.query({
    text: `
      UPDATE nodes AS n
      SET
        block_published_on = data.block_published_on,
        tx_published_on = data.tx_published_on,
        piece_index = data.piece_index,
        piece_offset = data.piece_offset
      FROM jsonb_to_recordset($1::jsonb) AS data(
        block_published_on INTEGER,
        tx_published_on TEXT,
        piece_index INTEGER,
        piece_offset INTEGER,
        root_cid TEXT,
        cid TEXT
      )
      WHERE n.root_cid = data.root_cid AND n.cid = data.cid
    `,
    values: [JSON.stringify(payload)],
  })
}

const hasEncodedNode = async (cid: string) => {
  const db = await getDatabase()
  return db
    .query<{ exists: boolean }>({
      text: 'SELECT EXISTS(SELECT 1 FROM nodes WHERE cid = $1 AND encoded_node IS NOT NULL)',
      values: [cid],
    })
    .then((e) => e.rows[0].exists)
}

/**
 * Given a set of head_cids, returns those where ALL nodes have
 * piece_index set (i.e. fully archived). Single query instead of N+1.
 */
const getFullyArchivedHeadCids = async (
  headCids: string[],
): Promise<string[]> => {
  if (headCids.length === 0) return []

  const db = await getDatabase()

  return db
    .query<{ head_cid: string }>({
      text: `
        SELECT head_cid
        FROM nodes
        WHERE head_cid = ANY($1)
        GROUP BY head_cid
        HAVING COUNT(*) = COUNT(piece_index)
      `,
      values: [headCids],
    })
    .then((e) => e.rows.map((r) => r.head_cid))
}

/**
 * Returns root_cids of objects stuck in publishing: they still have
 * publishable nodes (block_published_on IS NULL, encoded_node present) and
 * either
 * - some nodes are published, but the most recent published block is at
 *   least `stalenessThresholdBlocks` behind the chain head (approximated by
 *   the global MAX(block_published_on)), or
 * - no node is published at all (every transaction of the first batch
 *   failed), which the block filter cannot measure.
 *
 * Both cases also require the unpublished nodes to be untouched for
 * `retryCooldownMs`. Nodes are inserted at migration and stamped on every
 * recovery attempt (touchUnpublishedNodesByRootCid), so this is the age
 * filter for zero-published objects and a per-object retry interval for
 * both. Ordering by the same timestamp rotates through stuck objects
 * oldest-first, so a large backlog of one kind cannot starve the other.
 *
 * Roots that still have a blockstore row are excluded: their migration has
 * not completed (removeUploadArtifacts runs after the nodes are written), so
 * the node set may be partial until a migration re-drive adds the rest.
 *
 * Objects where every unpublished node has `encoded_node IS NULL`
 * (i.e. archived before publishing completed) are excluded — they
 * are un-publishable and would only cause repeated failures.
 */
const getStuckPublishingRootCids = async (
  limit: number,
  stalenessThresholdBlocks: number,
  retryCooldownMs: number,
): Promise<string[]> => {
  const db = await getDatabase()

  return db
    .query<{ root_cid: string }>({
      text: `
        SELECT root_cid
        FROM nodes
        GROUP BY root_cid
        HAVING COUNT(*) FILTER (
             WHERE block_published_on IS NULL AND encoded_node IS NOT NULL
           ) > 0
           AND (
             COUNT(block_published_on) = 0
             OR MAX(block_published_on) + $2 < (
               SELECT MAX(block_published_on) FROM nodes
             )
           )
           AND MAX(updated_at) FILTER (WHERE block_published_on IS NULL)
             < NOW() - $3 * INTERVAL '1 millisecond'
           AND NOT EXISTS (
             SELECT 1 FROM uploads.blockstore b WHERE b.cid = nodes.root_cid
           )
        ORDER BY MAX(updated_at) FILTER (WHERE block_published_on IS NULL)
        LIMIT $1
      `,
      values: [limit, stalenessThresholdBlocks, retryCooldownMs],
    })
    .then((e) => e.rows.map((r) => r.root_cid))
}

/**
 * Stamps updated_at = NOW() on all unpublished nodes for a root_cid.
 * Acts as a cooldown so re-enqueued objects are not re-selected immediately
 * on subsequent recovery cycles while their tasks are queued/in-flight.
 */
const touchUnpublishedNodesByRootCid = async (
  rootCid: string,
): Promise<void> => {
  const db = await getDatabase()

  await db.query({
    text: `
      UPDATE nodes
      SET updated_at = NOW()
      WHERE root_cid = $1
        AND block_published_on IS NULL
    `,
    values: [rootCid],
  })
}

/**
 * Returns CIDs of unpublished nodes for a given root_cid.
 * Only returns nodes that still have encoded_node data — nodes whose
 * data was removed (e.g. by archival) are un-publishable and excluded.
 */
const getUnpublishedNodeCidsByRootCid = async (
  rootCid: string,
): Promise<string[]> => {
  const db = await getDatabase()

  return db
    .query<{ cid: string }>({
      text: `
        SELECT cid
        FROM nodes
        WHERE root_cid = $1
          AND block_published_on IS NULL
          AND encoded_node IS NOT NULL
      `,
      values: [rootCid],
    })
    .then((e) => e.rows.map((r) => r.cid))
}

/**
 * Returns root_cids that have nodes stuck in an unrecoverable state:
 * `block_published_on IS NULL` (never published) AND `encoded_node IS NULL`
 * (data already stripped, e.g. by a prior archival bug).
 *
 * These objects can never complete publishing from local state alone.
 * The caller should surface them for operational attention.
 */
const getUnrecoverablePublishingRootCids = async (
  limit: number,
): Promise<{ root_cid: string; unrecoverable_count: number }[]> => {
  const db = await getDatabase()

  return db
    .query<{ root_cid: string; unrecoverable_count: number }>({
      text: `
        SELECT root_cid,
               COUNT(*) FILTER (
                 WHERE block_published_on IS NULL AND encoded_node IS NULL
               )::int AS unrecoverable_count
        FROM nodes
        GROUP BY root_cid
        HAVING COUNT(*) FILTER (
          WHERE block_published_on IS NULL AND encoded_node IS NULL
        ) > 0
        LIMIT $1
      `,
      values: [limit],
    })
    .then((e) => e.rows)
}

// One round trip for the whole chunk list. Checks both nodes and
// uploads.blockstore so pre-migration uploads (whose chunks still live in
// uploads.blockstore) report their local data as present just like
// resolveEncodedNodes does.
const countCidsWithData = async (cids: string[]): Promise<number> => {
  if (cids.length === 0) return 0

  const distinctCids = [...new Set(cids)]
  const db = await getDatabase()
  const result = await db.query<{ count: string }>({
    text: `SELECT count(*)::int AS count
           FROM unnest($1::text[]) AS k(cid)
           WHERE EXISTS (
             SELECT 1 FROM nodes
             WHERE nodes.cid = k.cid AND encoded_node IS NOT NULL
           ) OR EXISTS (
             SELECT 1 FROM uploads.blockstore
             WHERE blockstore.cid = k.cid
           )`,
    values: [distinctCids],
  })
  return Number(result.rows[0].count)
}

const getArchivedRootCidsWithData = async (
  limit: number,
  afterCid: string | null = null,
): Promise<string[]> => {
  const db = await getDatabase()

  return db
    .query<{ head_cid: string }>({
      text: `
        SELECT DISTINCT m.head_cid
        FROM metadata m
        JOIN nodes n ON n.root_cid = m.head_cid
        WHERE m.is_archived = true
          AND (m.metadata->>'type' IS NULL OR m.metadata->>'type' != 'folder')
          AND n.encoded_node IS NOT NULL
          AND n.block_published_on IS NOT NULL
          AND ($2::text IS NULL OR m.head_cid > $2)
        ORDER BY m.head_cid ASC
        LIMIT $1
      `,
      values: [limit, afterCid],
    })
    .then((e) => e.rows.map((r) => r.head_cid))
}

export const nodesRepository = {
  getNode,
  resolveEncodedNodes,
  getNodeCount,
  saveNode,
  saveNodes,
  saveMissingNodes,
  getArchivingNodesCID,
  setNodeArchivingData,
  getNodesByHeadCid,
  getNodesByRootCid,
  removeNodeDataByRootCid,
  getNodesByCids,
  updateNodePublishedOn,
  getLastArchivedPieceNode,
  removeNodeByRootCid,
  getNodesCountWithoutDataByRootCid,
  getNodeBlockchainData,
  getNodesBlockchainDataBatch,
  updateNodeBlockchainData,
  updateNodesBlockchainDataBatch,
  hasEncodedNode,
  countCidsWithData,
  getArchivedRootCidsWithData,
  getUnreconciledNodes,
  getUnreconciledNodesCount,
  getFullyArchivedHeadCids,
  getStuckPublishingRootCids,
  getUnpublishedNodeCidsByRootCid,
  getUnrecoverablePublishingRootCids,
  touchUnpublishedNodesByRootCid,
}
