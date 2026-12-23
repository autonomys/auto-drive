import { OffchainMetadata } from '@autonomys/auto-dag-data'
import {
  getObjectSummary,
  ObjectInformation,
  ObjectSearchResult,
  Owner,
  ObjectSummary,
  PaginatedResult,
  User,
  UserWithOrganization,
  objectStatus,
  isAdminUser,
  ObjectTag,
  FileDownload,
  isPartnerEndUser,
} from '@auto-drive/models'
import {
  metadataRepository,
  nodesRepository,
  ownershipRepository,
} from '../../infrastructure/repositories/index.js'
import { OwnershipUseCases } from './ownership.js'
import { UploadStatusUseCases } from './uploadStatus.js'
import { MetadataEntry } from '../../infrastructure/repositories/objects/metadata.js'
import { AuthManager } from '../../infrastructure/services/auth/index.js'
import { publishedObjectsRepository } from '../../infrastructure/repositories/objects/publishedObjects.js'
import { v4 } from 'uuid'
import { downloadService } from '../../infrastructure/services/download/index.js'
import { getFolderContents } from './files/nodeComposer.js'
import { createLogger } from '../../infrastructure/drivers/logger.js'
import { EventRouter } from '../../infrastructure/eventRouter/index.js'
import { createTask } from '../../infrastructure/eventRouter/tasks.js'
import { consumeStream } from '../../shared/utils/misc.js'
import { DownloadUseCase } from '../../core/downloads/index.js'
import { err, ok, Result } from 'neverthrow'
import { FileGateway } from '../../infrastructure/services/dsn/fileGateway/index.js'
import { config } from '../../config.js'
import {
  BadRequestError,
  ForbiddenError,
  IllegalContentError,
  NotAcceptableError,
  ObjectNotFoundError,
  PaymentRequiredError,
} from '../../errors/index.js'
import { reviewQueueAlerts } from './reviewQueueAlerts.js'

const logger = createLogger('useCases:objects:object')

const getMetadata = async (
  cid: string,
): Promise<Result<OffchainMetadata, ObjectNotFoundError>> => {
  logger.debug('Fetching metadata for object (cid=%s)', cid)
  const entry = await metadataRepository.getMetadata(cid)
  if (!entry) {
    logger.info('No metadata found for object (cid=%s)', cid)
    return err(new ObjectNotFoundError(`Object with cid=${cid} not found`))
  }

  return ok(entry.metadata)
}

const saveMetadata = async (
  rootCid: string,
  cid: string,
  metadata: OffchainMetadata,
) => {
  logger.debug('Saving metadata (rootCid=%s, cid=%s)', rootCid, cid)
  return metadataRepository.setMetadata(rootCid, cid, metadata)
}

const searchMetadataByCID = async (
  cid: string,
  limit: number = 5,
  filter:
    | {
        scope: 'user'
        user: User
      }
    | {
        scope: 'global'
      },
): Promise<MetadataEntry[]> => {
  logger.debug(
    'Searching metadata by CID (cid=%s, limit=%d, scope=%s)',
    cid,
    limit,
    filter.scope,
  )
  if (filter.scope === 'user') {
    return metadataRepository.searchMetadataByCIDAndUser(
      cid,
      limit,
      filter.user.oauthProvider,
      filter.user.oauthUserId,
    )
  }

  return metadataRepository.searchMetadataByCID(cid, limit)
}

const searchMetadataByName = async (
  query: string,
  limit: number = 5,
  filter:
    | {
        scope: 'user'
        user: User
      }
    | {
        scope: 'global'
      },
): Promise<MetadataEntry[]> => {
  if (filter.scope === 'user') {
    return metadataRepository.searchMetadataByNameAndUser(
      query,
      filter.user.oauthProvider,
      filter.user.oauthUserId,
      limit,
    )
  }

  return metadataRepository.searchMetadataByName(query, limit)
}

const searchByCIDOrName = async (
  query: string,
  limit: number = 5,
  filter:
    | {
        scope: 'user'
        user: User
      }
    | {
        scope: 'global'
      },
): Promise<ObjectSearchResult[]> => {
  const names = await searchMetadataByName(query, limit, filter)
  if (names.length >= limit) {
    return names.slice(0, limit).map((e) => ({
      cid: e.head_cid,
      name: e.metadata.name!,
    }))
  }

  // Not `limit - names.length`: objects already found by name can match here
  // too, and would take the place of ones that only match by CID.
  const cids = await searchMetadataByCID(query, limit, filter)
  const foundByName = new Set(names.map((e) => e.head_cid))
  return [...names, ...cids.filter((e) => !foundByName.has(e.head_cid))]
    .slice(0, limit)
    .map((e) => ({
      cid: e.head_cid,
      name: e.metadata.name!,
    }))
}

const getRootObjects = async (
  filter:
    | {
        scope: 'user'
        user: User
      }
    | {
        scope: 'global'
      },
  limit: number = 100,
  offset: number = 0,
): Promise<PaginatedResult<ObjectSummary>> => {
  if (filter.scope === 'user') {
    return metadataRepository
      .getRootObjectsByUser(
        filter.user.oauthProvider,
        filter.user.oauthUserId,
        limit,
        offset,
      )
      .then(async (entries) => ({
        rows: await Promise.all(
          entries.rows.map((entry) => getObjectSummaryByCID(entry)),
        ),
        totalCount: entries.totalCount,
      }))
  }

  return metadataRepository
    .getRootObjects(limit, offset)
    .then(async (entries) => ({
      rows: await Promise.all(
        entries.rows.map((entry) => getObjectSummaryByCID(entry)),
      ),
      totalCount: entries.totalCount,
    }))
}

const getSharedRoots = async (
  user: User,
  limit: number = 100,
  offset: number = 0,
): Promise<PaginatedResult<ObjectSummary>> => {
  return metadataRepository
    .getSharedRootObjectsByUser(
      user.oauthProvider,
      user.oauthUserId,
      limit,
      offset,
    )
    .then(async (entries) => {
      const summaries = await Promise.all(
        entries.rows.map((entry) => getObjectSummaryByCID(entry)),
      )

      return {
        rows: summaries,
        totalCount: entries.totalCount,
      }
    })
}

const getMarkedAsDeletedRoots = async (
  user: User,
  limit: number = 100,
  offset: number = 0,
): Promise<PaginatedResult<ObjectSummary>> => {
  return metadataRepository
    .getMarkedAsDeletedRootObjectsByUser(
      user.oauthProvider,
      user.oauthUserId,
      limit,
      offset,
    )
    .then(async (entries) => ({
      rows: await Promise.all(
        entries.rows.map((entry) => getObjectSummaryByCID(entry)),
      ),
      totalCount: entries.totalCount,
    }))
}

const getObjectSummaryByCID = async (cid: string) => {
  const info = await getObjectInformation(cid)
  if (!info) {
    throw new Error('Object not found')
  }

  return getObjectSummary(info)
}

const getObjectInformation = async (
  cid: string,
): Promise<ObjectInformation | undefined> => {
  const metadata = await metadataRepository.getMetadata(cid)
  if (!metadata) {
    return undefined
  }

  const uploadState = await UploadStatusUseCases.getUploadStatus(cid)
  const owners: Owner[] = await OwnershipUseCases.getOwners(cid)

  return {
    cid,
    metadata: metadata.metadata,
    tags: metadata.tags ?? [],
    uploadState: uploadState,
    owners,
    status: objectStatus(uploadState),
    // Public links are per user, see getPublishedObjectId
    publishedObjectId: null,
    createdAt: metadata.created_at.toISOString(),
  }
}

const shareObject = async (
  executor: UserWithOrganization,
  cid: string,
  publicId: string,
): Promise<
  Result<void, BadRequestError | ForbiddenError | ObjectNotFoundError>
> => {
  logger.debug(
    'Attempting to share object (cid=%s) with user (publicId=%s)',
    cid,
    publicId,
  )
  const admins = await OwnershipUseCases.getAdmins(cid)
  const isUserAdmin = admins.find(
    (admin) =>
      admin.oauth_provider === executor.oauthProvider &&
      admin.oauth_user_id === executor.oauthUserId,
  )
  if (!isUserAdmin) {
    logger.warn(
      'User (%s) attempted to share object without admin rights (cid=%s)',
      executor.oauthUserId,
      cid,
    )
    return err(new ForbiddenError('User is not an admin of this object'))
  }

  const user = await AuthManager.getUserFromPublicId(publicId)
  // A deleted account is still found, with no organization.
  if (!user?.organizationId) {
    logger.warn(
      'Failed to share object - target user not found (publicId=%s)',
      publicId,
    )
    return err(new ObjectNotFoundError('User not found'))
  }

  if (user.publicId === null) {
    logger.warn(
      'Failed to share object - target user has no public ID (publicId=%s)',
      publicId,
    )
    return err(new ObjectNotFoundError('User public ID is required'))
  }

  if (
    user.oauthProvider === executor.oauthProvider &&
    user.oauthUserId === executor.oauthUserId
  ) {
    return err(new BadRequestError('An object cannot be shared with yourself'))
  }

  // A partner end user's downloads of files shared with them are charged to
  // the partner (downloadObjectByUser), so only the partner shares with them.
  // Anyone else is answered exactly as for an unknown public ID.
  const isOwnPartner =
    executor.organizationId === user.organizationId &&
    !isPartnerEndUser(executor)
  if (isPartnerEndUser(user) && !isOwnPartner) {
    logger.warn(
      'User (%s) attempted to share object with a partner end user it does not manage (cid=%s, publicId=%s)',
      executor.oauthUserId,
      cid,
      publicId,
    )
    return err(new ObjectNotFoundError('User not found'))
  }

  await OwnershipUseCases.setUserAsOwner(user, cid)
  logger.info(
    'Object shared successfully (cid=%s, sharedWith=%s)',
    cid,
    publicId,
  )

  return ok()
}

const findOwnership = async (user: User, cid: string) => {
  const ownerships = await ownershipRepository.getAllOwnerships(cid)
  return ownerships.find(
    (ownership) =>
      ownership.oauth_provider === user.oauthProvider &&
      ownership.oauth_user_id === user.oauthUserId,
  )
}

const markAsDeleted = async (
  executor: User,
  cid: string,
): Promise<Result<void, ForbiddenError>> => {
  logger.debug('Attempting to mark object as deleted (cid=%s)', cid)
  const ownership = await findOwnership(executor, cid)

  if (!ownership) {
    logger.warn(
      'User (%s) attempted to delete object without ownership (cid=%s)',
      executor.oauthUserId,
      cid,
    )
    return err(new ForbiddenError('User is not an owner of this object'))
  }

  if (ownership.marked_as_deleted) {
    logger.debug('Object is already marked as deleted (cid=%s)', cid)
    return ok()
  }

  await OwnershipUseCases.setObjectAsDeleted(executor, cid)
  logger.info('Object marked as deleted (cid=%s)', cid)

  return ok()
}

const restoreObject = async (
  executor: User,
  cid: string,
): Promise<Result<void, ForbiddenError>> => {
  logger.debug('Attempting to restore object (cid=%s)', cid)
  const ownership = await findOwnership(executor, cid)

  if (!ownership) {
    logger.warn(
      'User (%s) attempted to restore object without ownership (cid=%s)',
      executor.oauthUserId,
      cid,
    )
    return err(new ForbiddenError('User is not an owner of this object'))
  }

  if (!ownership.marked_as_deleted) {
    logger.debug('Object is not marked as deleted (cid=%s)', cid)
    return ok()
  }

  await OwnershipUseCases.restoreObject(executor, cid)
  logger.info('Object restored successfully (cid=%s)', cid)

  return ok()
}

/**
 * An object is considered deleted (removed by its owner) once the root
 * object(s) containing it have at least one admin/owner ownership but none
 * that is still active — i.e. every owner has moved it to their Trash.
 *
 * Removal is tracked per root upload: removing a folder only marks the folder
 * root's ownership as deleted, while each child file keeps its own active admin
 * row from upload finalization. We therefore resolve the cid to its root
 * object(s) (see getAdminOwnershipState) instead of inspecting the cid's own
 * ownership, so children of a trashed folder are correctly reported as deleted.
 *
 * Shared (non-admin) viewers removing the object from their own view does not
 * delete it globally; restoring it by the owner reverses this. A cid that no
 * admin-owned root references (e.g. an internal child node) is never treated as
 * deleted, so legitimate access is unaffected.
 */
const isObjectDeleted = async (cid: string): Promise<boolean> => {
  const { totalAdmins, activeAdmins } =
    await ownershipRepository.getAdminOwnershipState(cid)

  return totalAdmins > 0 && activeAdmins === 0
}

const isArchived = async (cid: string) => {
  const metadata = await metadataRepository.getMetadata(cid)
  if (!metadata) {
    logger.warn('Metadata not found for object (cid=%s)', cid)
    return false
  }

  return metadata.is_archived
}

const hasAllNodeData = async (
  metadata: OffchainMetadata,
): Promise<boolean> => {
  if (metadata.type === 'file') {
    const uniqueChunkCids = [
      ...new Set(metadata.chunks.map((chunk) => chunk.cid)),
    ]
    if (uniqueChunkCids.length === 0) {
      return true
    }
    const count = await nodesRepository.countCidsWithData(uniqueChunkCids)
    return count === uniqueChunkCids.length
  }

  const areNodesEncoded = await Promise.all(
    metadata.children.map((child) =>
      ObjectUseCases.isReconstructable(child.cid),
    ),
  )
  return areNodesEncoded.every((e) => e)
}

// to remove: this will not be used after we process data with no duplicates handling
const isReconstructable = async (cid: string): Promise<boolean> => {
  const metadata = await metadataRepository.getMetadata(cid)
  if (!metadata) {
    logger.warn('Metadata not found for object (cid=%s)', cid)
    return false
  }

  return ObjectUseCases.hasAllNodeData(metadata.metadata)
}

const hasAllNodesArchived = async (cid: string) => {
  const nodes = await nodesRepository.getNodesByRootCid(cid)

  if (nodes.length === 0) {
    return false
  }

  return nodes.every((node) => node.piece_index !== null)
}

const getNonArchivedObjects = async () => {
  const objects = await metadataRepository.getMetadataByIsArchived(false)

  return objects.map((e) => e.head_cid)
}

const populateCaches = async (cid: string, signal?: AbortSignal) => {
  if (signal?.aborted) return

  try {
    const isReconstructable = await ObjectUseCases.isReconstructable(cid)
    if (!isReconstructable) {
      logger.warn(
        'Object is not reconstructable, skipping cache population (cid=%s)',
        cid,
      )
      return
    }

    if (signal?.aborted) return

    const entry = await metadataRepository.getMetadata(cid)
    if (
      entry?.metadata.type === 'folder' &&
      BigInt(entry.metadata.totalSize) > config.cache.maxPrebuiltZipSize
    ) {
      const { files } = await getFolderContents(cid)
      const fileCids = new Set([...files.values()].map((file) => file.cid))
      for (const fileCid of fileCids) {
        await ObjectUseCases.populateCaches(fileCid, signal)
      }
      return
    }

    const stream = await downloadService.download(cid)

    if (signal) {
      const onAbort = () => {
        stream.destroy(new Error('Cache population aborted by task timeout'))
      }
      if (signal.aborted) {
        stream.destroy(new Error('Cache population aborted by task timeout'))
      } else {
        signal.addEventListener('abort', onAbort, { once: true })
        stream.once('close', () => signal.removeEventListener('abort', onAbort))
      }
    }

    logger.debug('Downloaded object from DB after archival check (cid=%s)', cid)

    await consumeStream(stream)
  } catch (e) {
    if (signal?.aborted) {
      logger.warn('Cache population aborted for object (cid=%s)', cid)
      return
    }
    logger.warn(
      e as Error,
      'Failed to download object from DB after archival check (cid=%s)',
      cid,
    )
    throw e
  }
}

const onObjectArchived = async (cid: string, signal?: AbortSignal) => {
  if (signal?.aborted) return

  await metadataRepository.markAsArchived(cid)
  // Stripping now belongs to the reclaim sweep, which strips only what the
  // gateway has confirmed it can serve. piece_index proves the data reached
  // the chain; it does not prove any reader can fetch it for ~3 days yet.
}

let reclaimCursorCid: string | null = null
let isReclaimRunning = false

const reclaimArchivedNodeData = async (signal?: AbortSignal) => {
  if (isReclaimRunning) {
    logger.warn('Previous reclaim sweep is still running, skipping interval')
    return
  }
  isReclaimRunning = true

  try {
    const batchSize = config.reclaim.batchSize
    const deadline = Date.now() + config.reclaim.sweepTimeoutMs
    const maxConsecutiveFailures = config.reclaim.maxConsecutiveProbeFailures

    let cids = await nodesRepository.getArchivedRootCidsWithData(
      batchSize,
      reclaimCursorCid,
    )
    if (cids.length === 0 && reclaimCursorCid !== null) {
      reclaimCursorCid = null
      cids = await nodesRepository.getArchivedRootCidsWithData(batchSize, null)
    }
    logger.info(
      'Reclaim sweep: %d object(s) still holding node data',
      cids.length,
    )

    let consecutiveFailures = 0

    for (const cid of cids) {
      if (signal?.aborted) return
      if (Date.now() > deadline) {
        logger.warn(
          'Reclaim sweep reached wall-clock budget (%dms), stopping batch',
          config.reclaim.sweepTimeoutMs,
        )
        break
      }

      reclaimCursorCid = cid

      const meta = await metadataRepository.getMetadata(cid)
      if (!meta || meta.metadata?.totalSize === undefined) {
        continue
      }
      if (meta.metadata?.type === 'folder') {
        // Skip folder roots in the sweep for now to safely preserve descendant data
        continue
      }

      const totalSize = BigInt(meta.metadata.totalSize)

      try {
        const isRetrievable = await FileGateway.isRetrievableFromGateway(
          cid,
          totalSize,
        )

        if (!isRetrievable) {
          // Unindexed object (404/normal indexing lag) — skip without tripping breaker
          continue
        }

        consecutiveFailures = 0
        await nodesRepository.removeNodeDataByRootCid(cid)
        logger.info('Reclaimed node data, gateway confirmed (cid=%s)', cid)
      } catch (error) {
        // Gateway network, timeout, or 5xx outage
        logger.warn(error as Error, 'Gateway probe failed (cid=%s)', cid)
        consecutiveFailures++
        if (consecutiveFailures >= maxConsecutiveFailures) {
          logger.warn(
            'Reclaim sweep encountered %d consecutive probe failures, stopping batch',
            consecutiveFailures,
          )
          break
        }
      }
    }

    if (cids.length < batchSize) {
      reclaimCursorCid = null
    }
  } finally {
    isReclaimRunning = false
  }
}

const publishObject = async (user: UserWithOrganization, cid: string) => {
  logger.debug('Attempting to publish object (cid=%s)', cid)
  if (!user.publicId) {
    logger.warn(
      'Failed to publish object - user has no public ID (userId=%s)',
      user.oauthUserId,
    )
    throw new Error('User public ID is required')
  }
  // Look up by owner too: downloads through a public link are charged to its owner
  const objects =
    await publishedObjectsRepository.getPublishedObjectByCidAndPublicId(
      cid,
      user.publicId,
    )
  if (objects) {
    logger.debug('Object already published (cid=%s)', cid)
    return objects
  }

  const publishedObject =
    await publishedObjectsRepository.createPublishedObject(
      v4(),
      user.publicId,
      cid,
    )
  logger.info('Object published successfully (cid=%s)', cid)

  return publishedObject
}

// Each user has their own public link for a CID, so a viewer gets only theirs
const getPublishedObjectId = async (
  cid: string,
  viewer: User | null,
): Promise<string | null> => {
  if (!viewer?.publicId) return null

  const publishedObject =
    await publishedObjectsRepository.getPublishedObjectByCidAndPublicId(
      cid,
      viewer.publicId,
    )

  return publishedObject?.id ?? null
}

const downloadPublishedObject = async (
  id: string,
  blockingTags?: string[],
): Promise<
  Result<
    FileDownload,
    ObjectNotFoundError | PaymentRequiredError | NotAcceptableError
  >
> => {
  logger.debug('Attempting to download published object (id=%s)', id)
  const publishedObject =
    await publishedObjectsRepository.getPublishedObjectById(id)
  if (!publishedObject) {
    logger.warn('Published object not found (id=%s)', id)
    return err(new ObjectNotFoundError('Published object not found'))
  }

  const user = await AuthManager.getUserFromPublicId(publishedObject.publicId)
  // A deleted creator is still found, with no organization and so no
  // account to charge the download to.
  if (!user?.organizationId) {
    logger.warn(
      'User not found or has no account (publicId=%s)',
      publishedObject.publicId,
    )
    return err(new ObjectNotFoundError('User does not have a account'))
  }

  logger.trace(
    'Starting download of published object (id=%s, cid=%s)',
    id,
    publishedObject.cid,
  )
  return DownloadUseCase.downloadObjectByUser(user, publishedObject.cid, {
    blockingTags,
  })
}

const unpublishObject = async (
  user: User,
  cid: string,
): Promise<Result<void, ForbiddenError | ObjectNotFoundError>> => {
  logger.debug('Attempting to unpublish object (cid=%s)', cid)
  // Each user has their own public links for a CID, so only the caller's are removed
  if (!user.publicId) {
    logger.debug('User has no public ID, nothing to unpublish (cid=%s)', cid)
    return ok()
  }

  await publishedObjectsRepository.deletePublishedObjectsByCidAndPublicId(
    cid,
    user.publicId,
  )
  logger.info('Object unpublished successfully (cid=%s)', cid)

  return ok()
}

const checkObjectsArchivalStatus = async () => {
  logger.debug('Starting archival status check for all objects')
  const cids = await getNonArchivedObjects()
  logger.trace('Found %d non-archived objects to check', cids.length)

  const results = await Promise.all(
    cids.map(async (cid) => {
      const allNodesArchived = await hasAllNodesArchived(cid)
      if (allNodesArchived) {
        logger.debug('Object ready for archival (cid=%s)', cid)
        return cid
      }
    }),
  ).then((e) => e.filter((e) => e !== undefined))

  const cidsToArchive = [...new Set(results)]
  logger.info('Found %d objects ready for archival', cidsToArchive.length)

  await Promise.all(
    cidsToArchive.map(async (cid) => {
      logger.debug('Publishing archival task for object (cid=%s)', cid)
      EventRouter.publish(
        createTask({
          id: 'object-archived',
          params: {
            cid,
          },
        }),
      )
    }),
  )
}

/**
 * Targeted archival status check for a specific set of head_cids.
 * Uses a single SQL query instead of checking every non-archived object.
 */
const checkArchivalStatusForObjects = async (
  headCids: string[],
): Promise<void> => {
  if (headCids.length === 0) return

  logger.debug(
    'Checking archival status for %d specific objects',
    headCids.length,
  )

  const fullyArchivedHeadCids =
    await nodesRepository.getFullyArchivedHeadCids(headCids)

  if (fullyArchivedHeadCids.length === 0) {
    logger.debug('No objects are fully archived yet')
    return
  }

  logger.info(
    'Found %d objects ready for archival out of %d checked',
    fullyArchivedHeadCids.length,
    headCids.length,
  )

  for (const cid of fullyArchivedHeadCids) {
    EventRouter.publish(
      createTask({
        id: 'object-archived',
        params: { cid },
      }),
    )
  }
}

// A head_cid can span several metadata rows (one per root_cid) with
// diverging tags, and getMetadata returns only the first one, so don't guard
// the updates on a single row's tags here. The repository updates are
// per-row idempotent (dedup in addTag's SQL, array_remove is a no-op for
// absent tags), making both calls safe to run unconditionally.
const addTag = async (cid: string, tag: string) => {
  const metadata = await metadataRepository.getMetadata(cid)
  if (!metadata) {
    throw new Error('Object not found')
  }

  await metadataRepository.addTag(cid, tag)
}

const removeTag = async (cid: string, tag: string) => {
  const metadata = await metadataRepository.getMetadata(cid)
  if (!metadata) {
    throw new Error('Object not found')
  }

  await metadataRepository.removeTag(cid, tag)
}

const banObject = async (
  executor: User,
  cid: string,
): Promise<Result<void, ForbiddenError>> => {
  logger.debug('Attempting to ban object (cid=%s)', cid)
  if (!isAdminUser(executor)) {
    logger.warn(
      'User (%s) attempted to ban object without admin rights (cid=%s)',
      executor.oauthUserId,
      cid,
    )
    return err(new ForbiddenError('User is not an admin'))
  }

  await ObjectUseCases.addTag(cid, ObjectTag.Banned)
  await FileGateway.banFile(cid)

  logger.info('Object banned successfully (cid=%s)', cid)

  return ok()
}

const unbanObject = async (
  executor: User,
  cid: string,
): Promise<Result<void, ForbiddenError>> => {
  logger.debug('Attempting to unban object (cid=%s)', cid)
  if (!isAdminUser(executor)) {
    logger.warn(
      'User (%s) attempted to unban object without admin rights (cid=%s)',
      executor.oauthUserId,
      cid,
    )
    return err(new ForbiddenError('User is not an admin'))
  }

  // Gateway first so a gateway failure fails closed: the DB tag is only
  // cleared once the gateway no longer bans the file. The reverse order
  // would leave the file unbanned locally but still banned at the gateway
  // (and syncingIsObjectBanned would silently re-add the tag later).
  await FileGateway.unbanFile(cid)
  await ObjectUseCases.removeTag(cid, ObjectTag.Banned)

  logger.info('Object unbanned successfully (cid=%s)', cid)

  return ok()
}

// The review queue lists reported files that are neither banned nor dismissed.
const REVIEW_QUEUE_TAGS = {
  include: [ObjectTag.ToBeReviewed],
  exclude: [ObjectTag.Banned, ObjectTag.ReportDismissed],
}

const isAwaitingReview = (cid: string) =>
  metadataRepository.hasTagIncludeExclude(
    cid,
    REVIEW_QUEUE_TAGS.include,
    REVIEW_QUEUE_TAGS.exclude,
  )

const reportObject = async (cid: string, reporter: User | null) => {
  logger.debug('Attempting to report object (cid=%s)', cid)
  const wasAwaitingReview = await isAwaitingReview(cid)
  // A file that was reported, dismissed by an admin, and then reported again
  // by a signed-in user must re-surface in the review queue, so that report
  // clears the dismissal. A signed-out report leaves the dismissal in place.
  if (reporter) {
    await ObjectUseCases.removeTag(cid, ObjectTag.ReportDismissed)
  } else if (await metadataRepository.hasTag(cid, ObjectTag.ReportDismissed)) {
    logger.info('Signed-out report left a dismissed object as is (cid=%s)', cid)
    return
  }
  await ObjectUseCases.addTag(cid, ObjectTag.ToBeReviewed)

  logger.info('Object reported successfully (cid=%s)', cid)

  // Only the report that puts a file in the queue is announced, so reporting
  // the same file again and again adds nothing to the next alert.
  if (!wasAwaitingReview && (await isAwaitingReview(cid))) {
    reviewQueueAlerts.add({ cid, reporterSignedIn: reporter !== null })
  }
}

const dismissReport = async (
  executor: User,
  cid: string,
): Promise<Result<void, ForbiddenError>> => {
  logger.debug('Attempting to dismiss report (cid=%s)', cid)
  if (!isAdminUser(executor)) {
    logger.warn(
      'User (%s) attempted to dismiss report without admin rights (cid=%s)',
      executor.oauthUserId,
      cid,
    )
    return err(new ForbiddenError('User is not an admin'))
  }

  await ObjectUseCases.addTag(cid, ObjectTag.ReportDismissed)
  logger.info('Report dismissed successfully (cid=%s)', cid)

  return ok()
}

const syncingIsObjectBanned = async (cid: string): Promise<boolean> => {
  const isBanned = await FileGateway.isFileBanned(cid)
  if (isBanned) {
    await ObjectUseCases.addTag(cid, ObjectTag.Banned)
  }

  return isBanned
}

const authorizeDownload = async (
  cid: string,
  blockingTags: string[] = [],
): Promise<
  Result<void, NotAcceptableError | IllegalContentError | ObjectNotFoundError>
> => {
  const metadata = await metadataRepository.getMetadata(cid)
  if (!metadata) {
    return err(new ObjectNotFoundError('Object not found'))
  }

  // Objects removed by their owner must not be downloadable by anyone (the
  // owner can still restore them from Trash). Treat them as not found so we
  // don't leak their existence.
  if (await ObjectUseCases.isObjectDeleted(cid)) {
    logger.info('Download blocked for deleted object (cid=%s)', cid)
    return err(new ObjectNotFoundError('Object not found'))
  }

  if (metadata.tags?.includes(ObjectTag.Banned)) {
    return err(new IllegalContentError('Object is banned'))
  }

  // optimistic check to avoid cycle service dependency blocks
  const isBanned = await ObjectUseCases.syncingIsObjectBanned(cid).catch(
    () => false,
  )
  if (isBanned) {
    return err(new IllegalContentError('Object is banned'))
  }

  if ((metadata.tags ?? []).some((tag) => blockingTags.includes(tag))) {
    return err(
      new NotAcceptableError(
        'Object download has been blocked by the blocking tags',
      ),
    )
  }

  return ok()
}

const getToBeReviewedList = async (
  executor: User,
  limit: number,
  offset: number,
): Promise<Result<string[], ForbiddenError>> => {
  // The review queue lists other users' reported content, so restrict it to
  // admins — matching banObject/dismissReport which already gate on admin.
  if (!isAdminUser(executor)) {
    logger.warn(
      'User (%s) attempted to list reported objects without admin rights',
      executor.oauthUserId,
    )
    return err(new ForbiddenError('User is not an admin'))
  }

  const metadata = await metadataRepository.getMetadataByTagIncludeExclude(
    REVIEW_QUEUE_TAGS.include,
    REVIEW_QUEUE_TAGS.exclude,
    limit,
    offset,
  )
  return ok(metadata.rows.map((e) => e.head_cid))
}

export const ObjectUseCases = {
  getMetadata,
  getObjectInformation,
  saveMetadata,
  searchMetadataByCID,
  searchMetadataByName,
  searchByCIDOrName,
  getRootObjects,
  getSharedRoots,
  shareObject,
  getMarkedAsDeletedRoots,
  markAsDeleted,
  restoreObject,
  isObjectDeleted,
  getObjectSummaryByCID,
  isArchived,
  hasAllNodesArchived,
  getNonArchivedObjects,
  onObjectArchived,
  publishObject,
  getPublishedObjectId,
  downloadPublishedObject,
  unpublishObject,
  checkObjectsArchivalStatus,
  checkArchivalStatusForObjects,
  populateCaches,
  addTag,
  removeTag,
  banObject,
  unbanObject,
  reportObject,
  dismissReport,
  authorizeDownload,
  getToBeReviewedList,
  syncingIsObjectBanned,
  hasAllNodeData,
  isReconstructable,
  reclaimArchivedNodeData,
}

