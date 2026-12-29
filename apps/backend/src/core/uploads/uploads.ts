import { isDeepStrictEqual } from 'node:util'
import { v4 } from 'uuid'
import {
  UploadEntry,
  uploadsRepository,
} from '../../infrastructure/repositories/uploads/uploads.js'
import {
  FileUpload,
  FolderUpload,
  Upload,
  UploadStatus,
  UploadType,
  FolderTree,
  FolderTreeFolder,
  InteractionType,
  isPartnerEndUser,
  UserWithOrganization,
} from '@auto-drive/models'
import { filePartsRepository } from '../../infrastructure/repositories/uploads/fileParts.js'
import { UploadFileProcessingUseCase } from './uploadProcessing.js'
import { fileProcessingInfoRepository } from '../../infrastructure/repositories/uploads/fileProcessingInfo.js'
import { NodesUseCases } from '../objects/nodes.js'
import { ObjectUseCases } from '../objects/object.js'
import {
  cidToString,
  FileUploadOptions,
  MAX_NAME_SIZE,
} from '@autonomys/auto-dag-data'
import { CID } from 'multiformats'
import { EventRouter } from '../../infrastructure/eventRouter/index.js'
import { createTask, Task } from '../../infrastructure/eventRouter/tasks.js'
import { config } from '../../config.js'
import {
  CompletedUpload,
  completedUploadsRepository,
} from '../../infrastructure/repositories/uploads/completedUploads.js'
import { Executor, withTransaction } from '../../infrastructure/drivers/pg.js'
import { BlockstoreUseCases } from './blockstore.js'
import { createLogger } from '../../infrastructure/drivers/logger.js'
import { sendMetricToVictoria } from '../../infrastructure/drivers/vmetrics.js'
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  HttpError,
  ObjectNotFoundError,
  PaymentRequiredError,
  TooManyRequestsError,
} from '../../errors/index.js'
import { err, ok, Result } from 'neverthrow'
import {
  UnrecoverableUploadError,
  UploadCompletionInProgressError,
} from './errors.js'
import { stampCustomerReference } from './customerReference.js'
import { toStoredMimeType } from '../../shared/utils/mimeType.js'
import { AccountsUseCases } from '../users/accounts.js'
import { checkUploadLimits } from '../users/endUserQuota.js'

const logger = createLogger('useCases:uploads:uploads')

export const mapTableToModel = (upload: UploadEntry): Upload => {
  return {
    id: upload.id,
    rootId: upload.root_upload_id,
    relativeId: upload.relative_id,
    type: upload.type,
    status: upload.status,
    fileTree: upload.file_tree,
    name: upload.name,
    mimeType: upload.mime_type,
    oauthProvider: upload.oauth_provider,
    oauthUserId: upload.oauth_user_id,
    uploadOptions: upload.upload_options,
  } as Upload
}

const checkPermissions = async (
  upload: UploadEntry,
  user: UserWithOrganization,
) => {
  if (
    upload.oauth_provider !== user.oauthProvider ||
    upload.oauth_user_id !== user.oauthUserId
  ) {
    throw new ForbiddenError('User does not have permission to upload')
  }
}

const isOwner = (
  owner: { oauth_provider: string; oauth_user_id: string },
  user: UserWithOrganization,
) =>
  owner.oauth_provider === user.oauthProvider &&
  owner.oauth_user_id === user.oauthUserId

const uploadNotFound = (uploadId: string) =>
  new ObjectNotFoundError(`Upload ${uploadId} not found`)

// The completion record of an upload whose row is gone, if `user` owns it.
// Migrating an upload's nodes removes its row, so a missing row means the
// upload is either unknown or complete.
const getOwnCompletedUpload = async (
  user: UserWithOrganization,
  uploadId: string,
): Promise<CompletedUpload | null> => {
  const completed =
    await completedUploadsRepository.getCompletedUpload(uploadId)
  return completed && isOwner(completed, user) ? completed : null
}

// What to answer a write to an upload that has no row: 400 to its owner if it
// completed, 404 otherwise.
const missingUploadError = async (
  user: UserWithOrganization,
  uploadId: string,
  what: 'parts' | 'files',
): Promise<HttpError> =>
  (await getOwnCompletedUpload(user, uploadId))
    ? new BadRequestError(
        `Upload ${uploadId} is completed and no longer accepts ${what}`,
      )
    : uploadNotFound(uploadId)

const assertNameFits = (name: string): void => {
  const bytes = Buffer.byteLength(name, 'utf8')
  if (bytes > MAX_NAME_SIZE) {
    throw new BadRequestError(
      `Name ${JSON.stringify(name.slice(0, 2 * MAX_NAME_SIZE))} is too long: ${bytes} > ${MAX_NAME_SIZE} bytes`,
    )
  }
}

const assertFolderTreeNamesFit = (tree: FolderTree): void => {
  assertNameFits(tree.name)
  if (tree.type === 'folder') {
    tree.children.forEach(assertFolderTreeNamesFit)
  }
}

// Completion finds each sub-folder by its id, and a client can send one id for
// several folders, or for a folder and a file.
const withUniqueSubFolderIds = (tree: FolderTreeFolder): FolderTreeFolder => ({
  ...tree,
  children: tree.children.map((child) =>
    child.type === 'folder'
      ? { ...withUniqueSubFolderIds(child), id: v4() }
      : child,
  ),
})

// An upload's size is known only once it completes, when the limits are
// checked again with it, so a new upload is refused here only when nothing is
// left: of a partner end user's quota, or of the account's daily upload limit,
// for anyone, so members and keys aren't refused after sending every byte.
const refuseUploadWithNothingLeft = async (user: UserWithOrganization) => {
  const account = await AccountsUseCases.getOrCreateAccount(user)
  await checkUploadLimits(user, account, null)
}

const refusePendingUploadLimitExceeded = async (
  user: UserWithOrganization,
  executor: Executor,
): Promise<void> => {
  await uploadsRepository.lockUserPendingUploads(
    user.oauthProvider,
    user.oauthUserId,
    executor,
  )
  const limit = isPartnerEndUser(user)
    ? config.uploads.maxPendingPerEndUser
    : config.uploads.maxPendingPerUser
  const count = await uploadsRepository.countPendingRootUploadsByUser(
    user.oauthProvider,
    user.oauthUserId,
    executor,
  )
  if (count >= limit) {
    throw new TooManyRequestsError(
      `Too many pending uploads (${count}/${limit}). Finish or abort (DELETE /uploads/:uploadId) an existing upload first.`,
    )
  }
}

const initFileProcessing = async (
  upload: UploadEntry,
  executor?: Executor,
): Promise<void> => {
  await fileProcessingInfoRepository.addFileProcessingInfo(
    {
      upload_id: upload.id,
      last_processed_part_index: null,
      pending_bytes: null,
      created_at: new Date(),
      updated_at: new Date(),
    },
    executor,
  )
}

// Creates a pending file upload and its processing row, on `executor` when one
// is given. The caller checks the name and the upload limits.
const insertFileUpload = async (
  user: UserWithOrganization,
  name: string,
  mimeType: string | null,
  uploadOptions: FileUploadOptions | null,
  rootId: string | null,
  relativeId: string | null,
  customerReference: string | null,
  executor?: Executor,
): Promise<UploadEntry> => {
  const id = v4()
  const upload = await uploadsRepository.createUploadEntry(
    id,
    UploadType.FILE,
    UploadStatus.PENDING,
    name,
    null,
    mimeType,
    rootId ?? id,
    relativeId,
    user.oauthProvider,
    user.oauthUserId,
    uploadOptions,
    customerReference,
    executor,
  )

  await initFileProcessing(upload, executor)

  return upload
}

const createFileUpload = async (
  user: UserWithOrganization,
  name: string,
  mimeType: string | null,
  uploadOptions: FileUploadOptions | null,
  rootId?: string | null,
  relativeId?: string | null,
  customerReference: string | null = null,
): Promise<FileUpload> => {
  logger.debug(
    'createFileUpload invoked (userId=%s, name=%s)',
    user.oauthUserId,
    name,
  )
  assertNameFits(name)
  mimeType = toStoredMimeType(mimeType)
  rootId = rootId ?? null
  relativeId = relativeId ?? null
  customerReference = stampCustomerReference(user, customerReference)
  await refuseUploadWithNothingLeft(user)
  const upload =
    rootId === null
      ? await withTransaction(async (client) => {
          await refusePendingUploadLimitExceeded(user, client)
          return insertFileUpload(
            user,
            name,
            mimeType,
            uploadOptions,
            null,
            relativeId,
            customerReference,
            client,
          )
        })
      : await insertFileUpload(
          user,
          name,
          mimeType,
          uploadOptions,
          rootId,
          relativeId,
          customerReference,
        )

  return mapTableToModel(upload) as FileUpload
}

export const createFolderUpload = async (
  user: UserWithOrganization,
  name: string,
  folderTree: FolderTreeFolder,
  uploadOptions: FileUploadOptions | null,
  customerReference: string | null = null,
): Promise<FolderUpload> => {
  assertFolderTreeNamesFit(folderTree)
  customerReference = stampCustomerReference(user, customerReference)
  await refuseUploadWithNothingLeft(user)
  // Checked now and not when the folder completes: its files are charged before
  // that and may use the last credits.
  const credits = await AccountsUseCases.getPendingCreditsByUserAndType(
    user,
    InteractionType.Upload,
  )
  if (credits <= 0) {
    throw new PaymentRequiredError('Not enough upload credits')
  }

  const uploadId = v4()
  const result = await withTransaction(async (client) => {
    await refusePendingUploadLimitExceeded(user, client)
    return uploadsRepository.createUploadEntry(
      uploadId,
      UploadType.FOLDER,
      UploadStatus.PENDING,
      name,
      withUniqueSubFolderIds(folderTree),
      null,
      uploadId,
      null,
      user.oauthProvider,
      user.oauthUserId,
      uploadOptions,
      customerReference,
      client,
    )
  })

  return { ...mapTableToModel(result), fileTree: folderTree } as FolderUpload
}

// Get-or-create: a file is identified within its folder upload by its relative
// ID, so a client that lost the answer to this call, and sends it again, gets
// the same file back. A second file with that relative ID would stay pending,
// and the folder upload can't complete until every file in it is complete.
const createFileInFolder = async (
  user: UserWithOrganization,
  uploadId: string,
  relativeId: string,
  name: string,
  mimeType: string | null,
  uploadOptions: FileUploadOptions | null = null,
  customerReference: string | null = null,
): Promise<FileUpload> => {
  const upload = await uploadsRepository.getUploadEntryById(uploadId)
  if (!upload) {
    throw await missingUploadError(user, uploadId, 'files')
  }
  await checkPermissions(upload, user)

  if (upload.type !== UploadType.FOLDER) {
    throw new BadRequestError(`Upload ${uploadId} is not a folder upload`)
  }

  // A folder upload has one customer reference, set when it is created, and
  // its files inherit it.
  customerReference = stampCustomerReference(user, customerReference)
  if (
    customerReference !== null &&
    customerReference !== upload.customer_reference
  ) {
    throw new BadRequestError(
      'A file in a folder upload takes the customer reference of the folder upload',
    )
  }
  assertNameFits(name)
  mimeType = toStoredMimeType(mimeType)

  // The options say how the client encoded the bytes, so a retry that changed
  // them must not get the file created with the old ones. Compared as stored
  // (jsonb drops undefined fields), with empty options the same as none, as
  // they are when the file is encoded.
  const asStored = (value: unknown) => {
    const stored = JSON.parse(JSON.stringify(value ?? null))
    return stored && Object.keys(stored).length > 0 ? stored : null
  }
  const options = asStored(uploadOptions)
  // 400, like a part sent again with different bytes: retrying can't fix it.
  // 409 means the folder upload is being completed, which a retry can wait out.
  const sameFile = (file: UploadEntry): FileUpload => {
    if (
      file.name !== name ||
      toStoredMimeType(file.mime_type) !== mimeType ||
      !isDeepStrictEqual(asStored(file.upload_options), options)
    ) {
      throw new BadRequestError(
        `Upload ${uploadId} already has a file with relative ID ${relativeId}, with a different name, MIME type or upload options`,
      )
    }
    return mapTableToModel(file) as FileUpload
  }

  // A repeated call is answered before the limits are checked, so it gets the
  // file it created even if nothing is left to upload now.
  const existing = await uploadsRepository.getFileInFolder(uploadId, relativeId)
  if (existing) {
    return sameFile(existing)
  }
  const accepts = { answerCompleted: true, what: 'files' } as const
  assertAcceptsParts(uploadId, upload.status, accepts)
  await refuseUploadWithNothingLeft(user)

  // The folder upload's row lock makes the check and the insert one step for
  // calls with the same relative ID, and keeps a completion from claiming the
  // folder upload in between.
  const file = await withTransaction(async (client) => {
    const folder = await uploadsRepository.lockUploadEntry(uploadId, client)
    if (!folder) {
      return null
    }
    const created = await uploadsRepository.getFileInFolder(
      uploadId,
      relativeId,
      client,
    )
    if (created) {
      return created
    }
    assertAcceptsParts(uploadId, folder.status, accepts)
    return insertFileUpload(
      user,
      name,
      mimeType,
      uploadOptions,
      uploadId,
      relativeId,
      upload.customer_reference,
      client,
    )
  })
  if (!file) {
    // Aborted or migrated since the first read.
    throw await missingUploadError(user, uploadId, 'files')
  }

  return sameFile(file)
}

// Queues part stores and drains per upload_id within this process. Correctness
// across processes comes from the row lock in withFileProcessingLock; this queue
// keeps concurrent part requests for one upload from each holding a pool
// connection while they wait for that lock. Root derivation takes the row lock
// outside it, and uploadChunk refuses any part that waited behind one.
const drainLocks = new Map<string, Promise<unknown>>()

const withDrainLock = async <T>(
  uploadId: string,
  fn: () => Promise<T>,
): Promise<T> => {
  const previous = drainLocks.get(uploadId) ?? Promise.resolve()
  // catch() so a prior caller's rejection does not propagate into this chain.
  const current = previous.catch(() => undefined).then(fn)
  drainLocks.set(uploadId, current)
  try {
    return await current
  } finally {
    if (drainLocks.get(uploadId) === current) {
      drainLocks.delete(uploadId)
    }
  }
}

// Processes the contiguous run of stored parts from last_processed_part_index
// + 1, stopping at the first missing index (parts may arrive out of order).
const drainLoop = async (uploadId: string): Promise<void> => {
  let processed = true
  while (processed) {
    processed = await UploadFileProcessingUseCase.processNextPart(uploadId)
  }
}

// 409 while a completion holds the claim. Past it, the answer the upload gets
// once migration has removed its row: 400 with `answerCompleted`, otherwise 404,
// which S3 answers as NoSuchUpload.
const assertAcceptsParts = (
  uploadId: string,
  status: UploadStatus | undefined,
  {
    answerCompleted,
    what = 'parts',
  }: { answerCompleted: boolean; what?: 'parts' | 'files' },
) => {
  if (status === UploadStatus.PENDING) {
    return
  }
  const message = `Upload ${uploadId} is ${status ?? 'gone'} and no longer accepts ${what}`
  if (status === UploadStatus.COMPLETING) {
    throw new ConflictError(message)
  }
  throw answerCompleted
    ? new BadRequestError(message)
    : new ObjectNotFoundError(message)
}

/**
 * With `answerCompleted`, a part sent to a completed upload is refused with 400
 * to its owner, saying so, whether or not its nodes were migrated yet, which
 * removes its row. Without it, such an upload is not found, which S3 answers as
 * NoSuchUpload, as the S3 specification says.
 */
const uploadChunk = async (
  user: UserWithOrganization,
  uploadId: string,
  index: number,
  chunkData: Buffer,
  { answerCompleted = false }: { answerCompleted?: boolean } = {},
): Promise<void> => {
  logger.trace(
    'uploadChunk invoked (uploadId=%s, partIndex=%d, userId=%s)',
    uploadId,
    index,
    user.oauthUserId,
  )
  const missingUpload = async () =>
    answerCompleted
      ? missingUploadError(user, uploadId, 'parts')
      : uploadNotFound(uploadId)
  const upload = await uploadsRepository.getUploadEntryById(uploadId)
  if (!upload) {
    logger.warn('Upload not found (uploadId=%s)', uploadId)
    throw await missingUpload()
  }
  await checkPermissions(upload, user)
  if (upload.type !== UploadType.FILE) {
    throw new BadRequestError(`Upload ${uploadId} is not a file upload`)
  }
  // Refuses at once a part sent while a completion holds the row lock for its
  // derivation, instead of after the derivation (or the 60 s lock timeout). The
  // check under the lock below is the one that counts.
  assertAcceptsParts(uploadId, upload.status, { answerCompleted })

  // The guards and store run under the upload's row lock, so the status and
  // cursor they check cannot change until the part is stored, whichever process
  // is draining or completing. Serialises per upload_id; distinct uploads stay
  // parallel.
  await withDrainLock(uploadId, async () => {
    const stored = await UploadFileProcessingUseCase.withFileProcessingLock(
      uploadId,
      async (client, info) => {
        // Completion claims the upload before it takes the lock, so a part that
        // waited behind a completion is refused here rather than stored into an
        // upload whose root does not cover it.
        assertAcceptsParts(
          uploadId,
          (await uploadsRepository.getUploadEntryById(uploadId, client))
            ?.status,
          { answerCompleted },
        )

        const lastProcessed = info.last_processed_part_index ?? -1

        // Stored at its declared position (PK is upload_id, part_index), so
        // arrival order does not matter; the drain then processes whatever run
        // is ready.
        //
        // A stored part is never replaced. A processed one is already in the
        // tree, and replacing an unprocessed one would change the file without
        // an error, as for a client that encrypted it again after a restart. The
        // same bytes again are a no-op; different bytes are refused.
        const added =
          index > lastProcessed &&
          (await filePartsRepository.addChunk(
            {
              upload_id: uploadId,
              part_index: index,
              data: chunkData,
              created_at: new Date(),
              updated_at: new Date(),
            },
            client,
          )) !== null
        if (!added) {
          const existing =
            await filePartsRepository.getChunkByUploadIdAndPartIndex(
              uploadId,
              index,
              client,
            )
          if (existing && Buffer.compare(existing.data, chunkData) !== 0) {
            throw new BadRequestError(
              `Cannot replace part ${index} with different content`,
            )
          }
          // An unprocessed part is drained again, in case an earlier drain
          // stopped short.
          return index > lastProcessed
        }
        // The next part in sequence is processed now, from the bytes in hand,
        // rather than read back from the database by the drain.
        if (index === lastProcessed + 1) {
          await UploadFileProcessingUseCase.processPart(
            client,
            info,
            index,
            chunkData,
          )
        }
        return true
      },
    ).catch(async (error) => {
      // Aborted, or completed and migrated, since the first read.
      throw error instanceof ObjectNotFoundError ? await missingUpload() : error
    })
    if (stored) {
      await drainLoop(uploadId).catch((error) => {
        // The part is stored. If the upload was removed since, nothing is left
        // to drain.
        if (!(error instanceof ObjectNotFoundError)) {
          throw error
        }
      })
    }
  })
}

/**
 * With `answerCompleted`, completing an upload whose nodes were already
 * migrated, which removes its row, answers its CID from its completion record,
 * as completing it again while it is migrating does. Without it, such an upload
 * is not found, which S3 answers as NoSuchUpload. S3 doesn't pass it because
 * its handler would then write the key's mapping again, without the metadata
 * the first completion cleared. A retry while the upload is still migrating
 * already does that; this doesn't extend it to completed uploads.
 */
const completeUpload = async (
  user: UserWithOrganization,
  uploadId: string,
  { answerCompleted = false }: { answerCompleted?: boolean } = {},
): Promise<string> => {
  logger.debug(
    'completeUpload invoked (uploadId=%s, userId=%s)',
    uploadId,
    user.oauthUserId,
  )
  const completedCid = async (): Promise<string> => {
    const completed = answerCompleted
      ? await getOwnCompletedUpload(user, uploadId)
      : null
    if (!completed) {
      logger.warn('Upload not found (uploadId=%s)', uploadId)
      throw uploadNotFound(uploadId)
    }
    return completed.cid
  }

  const upload = await uploadsRepository.getUploadEntryById(uploadId)
  if (!upload) {
    return completedCid()
  }
  await checkPermissions(upload, user)

  // completeUpload is NOT idempotent, so it must run at most once per upload.
  // completeUploadProcessing re-derives the root IPLD node and writes it to
  // uploads.blockstore on every call, and handleFileUploadFinalization re-runs
  // registerInteraction. A second call therefore used to leave a duplicate root
  // node — which made getFileUploadIdCID, and so every future migration attempt,
  // fail permanently — and it double-charged upload credits. A client retry
  // after a timeout, a double submit, or a proxy retry is enough to trigger it;
  // only `abortUpload` guarded its status before this.
  //
  // Both are now also prevented one layer down, which covers the holes this
  // claim cannot (a claim that goes stale under a still-running completion, and
  // a retry after a completion failed past its charge): the duplicate root node
  // by blockstore_root_node_unique_idx + ON CONFLICT DO NOTHING, the charge by
  // uploads.charged_at (markUploadCharged). Old processes during a rolling
  // deploy don't set charged_at.
  //
  // A repeat call on an already-completed upload is treated as a no-op that
  // returns the existing CID, and re-drives migration in case the original
  // one-shot migrate task was lost — the retry heals the upload instead of
  // corrupting it.
  if (upload.status === UploadStatus.MIGRATING) {
    // Already MIGRATING before this call, so the one-shot migrate task may have
    // been enqueued long ago and lost; re-drive it.
    return resolveAlreadyCompletedUpload(upload, uploadId, {
      redriveMigration: true,
    })
  }
  if (
    upload.status !== UploadStatus.PENDING &&
    upload.status !== UploadStatus.COMPLETING
  ) {
    logger.warn(
      'completeUpload called on a %s upload (uploadId=%s)',
      upload.status,
      uploadId,
    )
    throw new BadRequestError(`Upload ${uploadId} is ${upload.status}`)
  }

  // The status read above is not a guard on its own — two overlapping calls
  // would both see PENDING and both fall through. Take the claim atomically so
  // exactly one caller runs the processing, across every API process.
  let claimed = await uploadsRepository.claimUploadForCompletion(
    uploadId,
    config.uploads.completionClaimStaleMs,
  )
  if (!claimed) {
    // Losing the claim does not by itself mean a completion is still running, so
    // re-read before erroring — the row's state says which of three things
    // happened while this call was between its status read and the CAS.
    const current = await uploadsRepository.getUploadEntryById(uploadId)
    if (!current) {
      return completedCid()
    }
    if (current.status === UploadStatus.MIGRATING) {
      // The winner finished the whole completion — an easy window to hit for a
      // small upload. This call is then just a retry of a completed upload.
      //
      // No re-drive here: the winner reached MIGRATING while this call was in
      // flight, so it has just enqueued the migrate task itself. Re-driving
      // would be a guaranteed-duplicate enqueue on every concurrent retry, and
      // the task is too fresh to be a lost one.
      return resolveAlreadyCompletedUpload(current, uploadId, {
        redriveMigration: false,
      })
    }
    if (current.status === UploadStatus.PENDING) {
      // The winner failed and released the claim (e.g. insufficient credits, or
      // a gap in the stored parts). Nothing holds the claim now, so this call is
      // free to take it rather than telling the client to retry something that
      // is not in progress. Exactly one re-attempt: a repeatedly failing sibling
      // must not turn this into a loop.
      logger.warn(
        'Completion claim was released before this call could take it; retrying the claim once (uploadId=%s)',
        uploadId,
      )
      claimed = await uploadsRepository.claimUploadForCompletion(
        uploadId,
        config.uploads.completionClaimStaleMs,
      )
    }
    if (!claimed) {
      logger.warn(
        'completeUpload could not claim the upload (uploadId=%s, status=%s)',
        uploadId,
        current.status,
      )
      // Transient vs terminal, as separate types: the first is worth retrying,
      // the second never is, and the S3 route needs to tell a client which.
      throw current.status === UploadStatus.PENDING ||
      current.status === UploadStatus.COMPLETING
        ? new UploadCompletionInProgressError(
            `Upload ${uploadId} is already being completed; retry once it finishes`,
            uploadId,
          )
        : new BadRequestError(`Upload ${uploadId} is ${current.status}`)
    }
  }

  // Re-read now that the claim is held. The snapshot taken before the CAS can be
  // stale — a sibling call may have run and released a failed completion in
  // between — and finalizeCompletedUpload writes the whole row back through
  // updateUploadEntry (file_tree, mime_type, upload_options), so a stale
  // snapshot would revert any of those a concurrent writer had changed. Nothing
  // in the completion path edits them today, which makes this a latent hazard
  // rather than a live bug; one query removes it.
  const claimedUpload =
    (await uploadsRepository.getUploadEntryById(uploadId)) ?? upload

  try {
    // FILE uploads: drain any not-yet-processed chunks before finalising; the
    // gap check runs inside completeFileProcessing, under the same row lock as
    // the derivation. Folder uploads have no file_processing_info row and
    // finalise via processFolderUpload instead.
    if (claimedUpload.type === UploadType.FILE) {
      await withDrainLock(uploadId, () => drainLoop(uploadId))
    }

    const cid =
      await UploadFileProcessingUseCase.completeUploadProcessing(claimedUpload)

    if (claimedUpload.type === UploadType.FILE) {
      await UploadFileProcessingUseCase.handleFileUploadFinalization(
        user,
        uploadId,
      )
    } else if (claimedUpload.type === UploadType.FOLDER) {
      await UploadFileProcessingUseCase.handleFolderUploadFinalization(
        user,
        uploadId,
      )
    }

    return await finalizeCompletedUpload(claimedUpload, uploadId, cid)
  } catch (error) {
    // Hand the upload back so the client can retry — a failed completion (e.g.
    // insufficient credits, or a gap in the stored parts) must not leave the row
    // parked in COMPLETING, which nothing sweeps. Only rolls back rows still in
    // COMPLETING, so a failure after the flip to MIGRATING cannot undo it.
    await uploadsRepository
      .releaseUploadCompletionClaim(uploadId)
      .catch((releaseError) =>
        logger.error(
          releaseError as Error,
          'Failed to release completion claim (uploadId=%s)',
          uploadId,
        ),
      )
    throw error
  }
}

// The CID of a migrating upload from its root node. 404 if migration removed the
// upload meanwhile (see removeUploadArtifacts): it is gone, not broken.
const getRootCidOrNotFound = async (uploadId: string): Promise<string> => {
  try {
    return cidToString(await BlockstoreUseCases.getUploadCID(uploadId))
  } catch (error) {
    if (
      error instanceof UnrecoverableUploadError &&
      !(await uploadsRepository.getUploadEntryById(uploadId))
    ) {
      throw uploadNotFound(uploadId)
    }
    throw error
  }
}

// A repeat completeUpload call for an upload that already finished is a no-op
// that returns the existing CID. Reached both when the status read sees
// MIGRATING and when the completion claim is lost to a winner that has already
// finished.
//
// redriveMigration re-enqueues the migrate task in case the original one-shot
// one was lost, so the retry heals the upload instead of corrupting it. It is
// off for the claim-lost path, where the winner has only just enqueued its own
// task and a re-drive would be a guaranteed duplicate; the recovery sweep
// (migrationRecovery) is the backstop there.
//
// Where it is on it is rate-limited by the same staleness window the recovery
// sweep uses, because a re-drive is NOT cheap: each migrate run reads every
// node of the object back out of the blockstore.
// Unthrottled, a client retrying complete in a loop would multiply that against
// a large object. Reusing the sweep's window means a repeat complete can only
// ever pull a re-drive forward that the sweep was about to do anyway.
const resolveAlreadyCompletedUpload = async (
  upload: UploadEntry,
  uploadId: string,
  { redriveMigration }: { redriveMigration: boolean },
): Promise<string> => {
  // From the record where there is one: migration may have removed the upload
  // since it was read as migrating, and the record outlives it. Uploads already
  // migrating when the record was introduced have none.
  const completed =
    await completedUploadsRepository.getCompletedUpload(uploadId)
  const cid = completed?.cid ?? (await getRootCidOrNotFound(uploadId))
  const isRootUpload = upload.root_upload_id === uploadId
  // Age comes from Postgres, not from Date.now() against the parsed row: see
  // getUploadAgeMs. Looked up only when a re-drive is otherwise on the table, so
  // the claim-lost path — the one a client retry storm hammers, and the one that
  // never re-drives — costs no extra query. A null age (the row vanished under
  // us, or we never asked) is not a reason to re-drive anything.
  const migratingForMs =
    redriveMigration && isRootUpload
      ? await uploadsRepository.getUploadAgeMs(uploadId)
      : null
  const willRedrive =
    migratingForMs !== null &&
    migratingForMs >= config.migrationRecovery.stalenessMs
  logger.warn(
    'completeUpload called on an already-completed upload (uploadId=%s, cid=%s, migratingForMs=%s, redrivingMigration=%s)',
    uploadId,
    cid,
    migratingForMs,
    willRedrive,
  )
  if (willRedrive) {
    await scheduleNodeMigration(uploadId)
  }
  return cid
}

const finalizeCompletedUpload = async (
  upload: UploadEntry,
  uploadId: string,
  cid: CID,
): Promise<string> => {
  const updatedUpload = {
    ...upload,
    status: UploadStatus.MIGRATING,
  }

  // With the record, which outlives the row, so the client can still learn the
  // CID once migration removes the row.
  await withTransaction(async (client) => {
    await uploadsRepository.updateUploadEntry(updatedUpload, client)
    await completedUploadsRepository.recordCompletion(
      uploadId,
      cidToString(cid),
      client,
    )
  })

  const isRootUpload = upload.root_upload_id === uploadId
  if (isRootUpload) {
    await scheduleNodeMigration(uploadId)
  }

  logger.debug(
    'Upload completed (uploadId=%s, cid=%s, isRootUpload=%s)',
    uploadId,
    cidToString(cid),
  )
  return cidToString(cid)
}

const getFileFromFolderUpload = async (
  uploadId: string,
): Promise<UploadEntry[]> => {
  const upload = await uploadsRepository.getUploadEntryById(uploadId)
  if (!upload) {
    throw new Error('Upload not found')
  }
  if (upload.type !== UploadType.FOLDER) {
    throw new Error('Upload is not a folder')
  }

  const folderWithFiles = await uploadsRepository.getUploadsByRoot(uploadId)

  return folderWithFiles.filter((e) => e.type === UploadType.FILE)
}

const createSubFolderUpload = async (
  rootUpload: FolderUpload,
  fileTree: FolderTreeFolder,
): Promise<FolderUpload> => {
  // Without what is further down, which every level above would store again.
  const ownChildren = fileTree.children.map((child) =>
    child.type === 'folder' ? { ...child, children: [] } : child,
  )
  const upload = await uploadsRepository.createUploadEntry(
    v4(),
    UploadType.FOLDER,
    UploadStatus.MIGRATING,
    fileTree.name,
    { ...fileTree, children: ownChildren },
    null,
    rootUpload.id,
    fileTree.id,
    rootUpload.oauthProvider,
    rootUpload.oauthUserId,
    null,
  )

  return mapTableToModel(upload) as FolderUpload
}

const getPendingMigrations = async (limit: number): Promise<UploadEntry[]> => {
  const pendingMigrations = await uploadsRepository.getUploadsByStatus(
    UploadStatus.MIGRATING,
    limit,
  )

  return pendingMigrations
}

const scheduleNodeMigration = async (uploadId: string): Promise<void> => {
  const tasks: Task[] = [
    createTask({
      id: 'migrate-upload-nodes',
      params: {
        uploadId,
      },
    }),
  ]
  EventRouter.publish(tasks)
}

const removeUploadArtifacts = async (uploadId: string): Promise<void> => {
  // Cascades to the blockstore, parts and file-processing-info rows in the same
  // statement, so a concurrent reader never sees an upload row whose blockstore
  // rows are already gone. Keep it the only delete: one that failed after the
  // upload row is gone could not be retried, as migration needs that row.
  await uploadsRepository.deleteEntriesByRootUploadId(uploadId)
}

const PUBLISH_BATCH_SIZE = 50

const scheduleNodesPublish = async (cid: string): Promise<void> => {
  const nodes = await NodesUseCases.getUnpublishedCidsByRootCid(cid)

  for (let i = 0; i < nodes.length; i += PUBLISH_BATCH_SIZE) {
    const batch = nodes.slice(i, i + PUBLISH_BATCH_SIZE)
    EventRouter.publish(
      createTask({
        id: 'publish-nodes',
        params: { nodes: batch },
      }),
    )
  }
}

const scheduleUploadTagging = async (cid: string): Promise<void> => {
  const tasks: Task[] = [
    createTask({
      id: 'tag-upload',
      params: {
        cid,
      },
    }),
  ]

  EventRouter.publish(tasks)
}

const tagUpload = async (
  cid: string,
  isRoot: boolean = true,
): Promise<Result<void, ObjectNotFoundError>> => {
  const getResult = await ObjectUseCases.getMetadata(cid)
  if (getResult.isErr()) {
    logger.error('Failed to get metadata for upload (cid=%s)', cid)
    return err(getResult.error)
  }

  const metadata = getResult.value
  if (metadata?.type === 'folder') {
    const results = await Promise.all(
      metadata.children.map((child) =>
        UploadsUseCases.tagUpload(child.cid, false),
      ),
    )
    const combinedResult = Result.combine(results)
    if (combinedResult.isErr()) {
      logger.error(
        'Failed to tag upload (cid=%s) due to error: %s',
        cid,
        combinedResult.error.message,
      )
      return err(combinedResult.error)
    }
  } else {
    const name = metadata?.name ?? ''
    const dotIndex = name.lastIndexOf('.')
    const fileExtension =
      dotIndex === -1 ? '' : name.slice(dotIndex + 1).toLowerCase()
    const isFileInsecure =
      fileExtension !== '' &&
      config.params.forbiddenExtensions.includes(fileExtension)
    if (isFileInsecure) {
      await ObjectUseCases.addTag(cid, 'insecure')
    }
  }

  if (isRoot) {
    await scheduleNodesPublish(cid)
  }

  return ok()
}

const scheduleCachePopulation = async (cid: string): Promise<void> => {
  const tasks: Task[] = [
    createTask({
      id: 'populate-cache',
      params: { cid },
    }),
  ]
  EventRouter.publish(tasks)
}

/**
 * Abort an in-progress (PENDING) upload (S3 AbortMultipartUpload / rclone
 * CleanUp), discarding its buffered parts and blockstore/processing artifacts
 * before it is finalized into an object. Permission-checked against the
 * requesting user.
 *
 * Returns ObjectNotFoundError (→ NoSuchUpload) when the id is unknown OR the
 * upload is no longer in progress. Once CompleteMultipartUpload has run the row
 * is MIGRATING and the async migrate-upload-nodes worker still needs the
 * blockstore entries to publish the object's nodes to the DSN — deleting them
 * here would strand a CID the client already holds. S3 clients issue Abort after
 * a successful Complete on retry/cleanup, and per the S3 spec aborting a
 * completed upload returns NoSuchUpload, so this is both safe and spec-correct.
 */
const abortUpload = async (
  user: UserWithOrganization,
  uploadId: string,
): Promise<
  Result<void, ObjectNotFoundError | ForbiddenError | BadRequestError>
> => {
  const upload = await uploadsRepository.getUploadEntryById(uploadId)
  if (!upload) {
    return err(new ObjectNotFoundError('Upload not found'))
  }
  // Ownership check returned, not thrown like checkPermissions', as this
  // returns its errors.
  if (
    upload.oauth_provider !== user.oauthProvider ||
    upload.oauth_user_id !== user.oauthUserId
  ) {
    return err(
      new ForbiddenError('User does not have permission to abort this upload'),
    )
  }

  // Only root uploads (standalone files or folder uploads) can be aborted;
  // deleting by root_upload_id for a child file ID would match zero rows.
  if (upload.id !== upload.root_upload_id) {
    return err(
      new BadRequestError(
        `Upload ${uploadId} is part of a folder upload; abort the folder upload instead`,
      ),
    )
  }

  // Only a still-in-progress upload may be aborted. A MIGRATING (or otherwise
  // terminal) upload has already been completed; its artifacts must not be torn
  // down mid-migration.
  //
  // COMPLETING counts as in-progress only once its claim has gone stale. Without
  // that exception, introducing COMPLETING would have made a stranded claim
  // un-abortable for the full UPLOAD_COMPLETION_CLAIM_STALE_MS window — S3
  // AbortMultipartUpload answering NoSuchUpload for an hour — where the
  // equivalent stranded PENDING row can be aborted immediately. A stale claim
  // means the completion that held it is gone, which is exactly when tearing the
  // upload down is safe and is the same judgement claimUploadForCompletion makes
  // when it lets the claim be re-taken.
  //
  // A LIVE completion stays non-abortable on purpose: it is not stranded, it is
  // working, and tearing the upload down would pull rows out from under a
  // running DAG build.
  //
  // The age is computed by Postgres (see getUploadAgeMs) because getting it wrong
  // in the positive direction breaks exactly the promise the paragraph above
  // makes: a claim taken seconds ago would read as stale and this would tear down
  // a live completion. Queried only for a COMPLETING row, so the common abort of a
  // PENDING upload costs nothing extra.
  const claimAgeMs =
    upload.status === UploadStatus.COMPLETING
      ? await uploadsRepository.getUploadAgeMs(uploadId)
      : null
  const isStaleClaim =
    claimAgeMs !== null && claimAgeMs >= config.uploads.completionClaimStaleMs
  if (upload.status !== UploadStatus.PENDING && !isStaleClaim) {
    return err(new ObjectNotFoundError('Upload not found'))
  }

  // Deletes the upload rows keyed by this root_upload_id (a standalone file
  // upload is its own root); their blockstore entries, parts and processing
  // rows go with them (ON DELETE CASCADE).
  //
  // The completion records of files completed in a folder upload go too, or
  // they would answer completed, with a CID, for files whose nodes are gone.
  // Not in removeUploadArtifacts, as migration keeps them. Deleted after the
  // rows, in the same transaction: a file completing meanwhile writes its
  // record only while its row exists, so the record is either committed before
  // the rows are deleted, and deleted here, or never written.
  await withTransaction(async (client) => {
    const removed = await uploadsRepository.deleteEntriesByRootUploadId(
      uploadId,
      client,
    )
    await completedUploadsRepository.deleteCompletedUploads(removed, client)
  })
  logger.info('Aborted multipart upload (uploadId=%s)', uploadId)
  return ok()
}

// Expires pending root uploads (files and folders, including children, parts,
// processing state, blockstore entries, and completed-child records) that have
// had no activity for config.uploads.pendingExpiryMs. Re-checks the predicate
// under a row lock inside each transaction so a concurrent completion claim or
// incoming chunk can never race with expiry.
const expirePendingUploads = async (limit: number): Promise<number> => {
  const expiryMs = config.uploads.pendingExpiryMs
  const candidateIds = await uploadsRepository.getExpiredPendingRootUploadIds(
    expiryMs,
    limit,
  )

  let expired = 0
  for (const rootUploadId of candidateIds) {
    const removedCount = await withTransaction(async (client) => {
      const removed = await uploadsRepository.deleteExpiredPendingRootUpload(
        rootUploadId,
        expiryMs,
        client,
      )
      if (removed.length > 0) {
        await completedUploadsRepository.deleteCompletedUploads(
          removed,
          client,
        )
      }
      return removed.length
    })
    if (removedCount > 0) {
      expired += 1
      logger.info('Expired abandoned pending upload (uploadId=%s)', rootUploadId)
    }
  }

  return expired
}

// Runs processMigration one at a time per root CID within this process. The
// same root can arrive twice at once: a migrate-upload-nodes task can be
// delivered more than once for the same upload (the recovery sweep re-drives a
// still-MIGRATING row), two uploads of the same content share a root, and the
// task-manager consumer runs up to RABBITMQ_PREFETCH handlers concurrently
// without serialising them. migrate inserts only the nodes the root does not
// have yet (see migrateFromBlockstoreToNodesTable), which makes a sequential
// run idempotent; running them in turn covers the concurrent case, where two
// runs could both find a node missing and both insert it (nodes.cid has no
// unique constraint). A later upload of the same root waits for the earlier
// one; a second delivery of an upload that is already running or waiting is
// skipped.
// In-process only, like withDrainLock: the migrate consumer (start:fe:worker)
// runs as a single process, the same single-worker invariant on-chain
// publishing relies on.
const migrationTurns = new Map<string, Promise<void>>()
const queuedMigrations = new Set<string>()

const waitForMigrationTurn = async (uploadId: string, rootCid: string) => {
  const previous = migrationTurns.get(rootCid)
  let release!: () => void
  const turn = new Promise<void>((resolve) => (release = resolve))
  migrationTurns.set(rootCid, turn)
  if (previous) {
    logger.info(
      'Upload %s waits for the migration already running for root %s',
      uploadId,
      rootCid,
    )
    await previous
  }
  return () => {
    release()
    if (migrationTurns.get(rootCid) === turn) migrationTurns.delete(rootCid)
  }
}

const processMigration = async (uploadId: string): Promise<void> => {
  logger.debug('processMigration invoked (uploadId=%s)', uploadId)
  if (queuedMigrations.has(uploadId)) {
    logger.warn(
      'Migration of upload %s is already running or waiting; skipping this delivery',
      uploadId,
    )
    return
  }
  queuedMigrations.add(uploadId)
  let endTurn: (() => void) | undefined
  try {
    const upload = await uploadsRepository.getUploadEntryById(uploadId)
    if (!upload) {
      logger.error('Upload not found (uploadId=%s)', uploadId)
      throw new UnrecoverableUploadError('Upload not found', uploadId)
    }

    const cid = await BlockstoreUseCases.getUploadCID(uploadId)
    endTurn = await waitForMigrationTurn(uploadId, cidToString(cid))

    await NodesUseCases.migrateFromBlockstoreToNodesTable(uploadId)

    // The record is written by completion only: written here, it would come
    // back after an account deletion that ran between the two.
    await removeUploadArtifacts(uploadId)
    await scheduleUploadTagging(cidToString(cid))
    await scheduleCachePopulation(cidToString(cid))
  } catch (error) {
    // A permanently broken upload must not be retried. Left to the normal retry
    // path it would burn its three retries, publish one message to the
    // consumer-less frontend-errors queue, stay MIGRATING, and then be re-driven
    // by the migration recovery sweep on the next staleness window — forever, so
    // the dead-letter queue grows without bound (this is exactly what filled it
    // with 300+ messages). Parking the upload in FAILED takes it out of
    // getStuckRootMigrations, so the sweep stops selecting it, and swallowing the
    // error acks the task instead of dead-lettering it. Mirrors the
    // `unrecoverable` bucket that publishing recovery already logs.
    if (error instanceof UnrecoverableUploadError) {
      logger.error(
        error,
        'Migration is unrecoverable, parking upload as failed (uploadId=%s)',
        uploadId,
      )
      // Parking silences the dead-letter loop, which means it also silences the
      // only signal that anything is wrong: a FAILED upload keeps its rows, is
      // no longer swept, and reports the same in-progress-looking state to the
      // client as a healthy one. Unbounded-but-visible was how this incident got
      // noticed at all; emit a counter so unbounded-and-invisible does not
      // replace it. Fire-and-forget, like every other metric call — a monitoring
      // failure must not turn an acked park back into a throw.
      sendMetricToVictoria({
        measurement: 'auto_drive_upload_migration_unrecoverable',
        tags: {
          chain: config.monitoring.metricEnvironmentTag,
        },
        fields: {
          count: 1,
        },
      })
      await uploadsRepository
        .updateUploadStatusByRootUploadId(uploadId, UploadStatus.FAILED)
        .catch((updateError) =>
          // Best-effort: if the status write fails the task still acks and the
          // sweep may re-drive it once more, which is strictly better than
          // rethrowing into an unbounded dead-letter loop.
          logger.error(
            updateError as Error,
            'Failed to park unrecoverable upload as failed (uploadId=%s)',
            uploadId,
          ),
        )
      return
    }
    throw error
  } finally {
    endTurn?.()
    queuedMigrations.delete(uploadId)
  }
}

export type UploadProgress = {
  id: string
  type: UploadType
  // completed once the upload's nodes are migrated and its row removed.
  status: UploadStatus | 'completed'
  name: string
  createdAt: Date
  // From the moment the upload is migrating.
  cid: string | null
  // A file upload's received part indexes, in order, and their total size, as
  // long as its row is kept.
  receivedChunks?: number[]
  uploadedBytes?: number
  // The files of a folder upload.
  children?: { relativeId: string | null; id: string; status: UploadStatus }[]
}

// From the record. Uploads that were already migrating when it was introduced
// have none, and are answered from their root node while it is still there.
const knownCid = async (uploadId: string): Promise<string | null> => {
  const completed =
    await completedUploadsRepository.getCompletedUpload(uploadId)
  if (completed) {
    return completed.cid
  }
  return BlockstoreUseCases.getUploadCID(uploadId).then(cidToString, () => null)
}

/**
 * What the server holds of an upload, so a client that was interrupted can
 * resume it: the parts it has received, the files of a folder upload, or the
 * CID once it is complete. 404 for an upload that is unknown or not the
 * caller's.
 */
const getUploadProgress = async (
  user: UserWithOrganization,
  uploadId: string,
): Promise<UploadProgress> => {
  const upload = await uploadsRepository.getUploadEntryById(uploadId)
  if (!upload) {
    const completed = await getOwnCompletedUpload(user, uploadId)
    if (!completed) {
      throw uploadNotFound(uploadId)
    }
    return {
      id: completed.upload_id,
      type: completed.type,
      status: 'completed',
      name: completed.name,
      createdAt: completed.created_at,
      cid: completed.cid,
    }
  }
  if (!isOwner(upload, user)) {
    throw uploadNotFound(uploadId)
  }

  const createdAt = await uploadsRepository.getUploadCreatedAt(uploadId)
  if (!createdAt) {
    // Migrated since the read above.
    return getUploadProgress(user, uploadId)
  }
  // Migrating and failed uploads were completed, so their CID is known.
  const cid =
    upload.status === UploadStatus.MIGRATING ||
    upload.status === UploadStatus.FAILED
      ? await knownCid(uploadId)
      : null
  const progress: UploadProgress = {
    id: upload.id,
    type: upload.type,
    status: upload.status,
    name: upload.name,
    createdAt,
    cid,
  }

  if (upload.type === UploadType.FILE) {
    // Every part stays stored at its index, processed or not, until the
    // upload's nodes are migrated.
    const { indices, bytes } =
      await filePartsRepository.getReceivedParts(uploadId)
    return {
      ...progress,
      receivedChunks: indices,
      uploadedBytes: bytes,
    }
  }

  const files = (await uploadsRepository.getUploadsByRoot(uploadId)).filter(
    (e) => e.type === UploadType.FILE,
  )
  return {
    ...progress,
    children: files.map((e) => ({
      relativeId: e.relative_id,
      id: e.id,
      status: e.status,
    })),
  }
}

export const UploadsUseCases = {
  createFileUpload,
  createFolderUpload,
  createFileInFolder,
  uploadChunk,
  completeUpload,
  getUploadProgress,
  abortUpload,
  expirePendingUploads,
  getFileFromFolderUpload,
  getPendingMigrations,
  processMigration,
  createSubFolderUpload,
  scheduleNodesPublish,
  scheduleUploadTagging,
  tagUpload,
}
