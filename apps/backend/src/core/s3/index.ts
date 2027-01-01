import {
  ownershipRepository,
  s3ObjectMappingsRepository,
} from '../../infrastructure/repositories/index.js'
import { DownloadUseCase } from '../downloads/index.js'
import { ObjectUseCases } from '../objects/object.js'
import { err, ok, Result } from 'neverthrow'
import {
  BadRequestError,
  DeleteMarkerVersionError,
  ForbiddenError,
  IllegalContentError,
  InternalError,
  InvalidVersionIdError,
  NotAcceptableError,
  ObjectNotFoundError,
  PaymentRequiredError,
  PreconditionFailedError,
  RangeNotSatisfiableError,
  VersionNotFoundError,
} from '../../errors/index.js'
import { config } from '../../config.js'
import { OffchainMetadata, stringToCid } from '@autonomys/auto-dag-data'
import {
  CompleteMultipartUploadCommandParams,
  CompleteMultipartUploadCommandResult,
  GetObjectCommandParams,
  GetObjectCommandResult,
  CreateMultipartUploadCommandParams,
  CreateMultipartUploadCommandResult,
  PutObjectCommandParams,
  PutObjectCommandResult,
  UploadPartCommandParams,
  UploadPartCommandResult,
} from '@auto-drive/s3'
import {
  buildListVersionsResult,
  ByteRange,
  computeListObjectsDbLimit,
  computeListObjectVersionsDbLimit,
  deleteMarkerVersionId,
  DeleteObjectResult,
  finalizeListObjects,
  formatETag,
  ListObjectsParams,
  ListObjectsResult,
  ListObjectVersionsParams,
  md5Hex,
  multipartETag,
  resolveDeleteMarkerResult,
} from '@autonomys/file-server'

// Local extensions to the shared DTOs — kept in the backend rather than
// the shared package so the package doesn't carry Autonomys-specific fields.

/** PutObject result extended with the Autonomys CID for the x-amz-meta-cid header. */
type PutObjectResult = PutObjectCommandResult & { Cid: string }

/** CompleteMultipartUpload result extended with the Autonomys CID.
 *
 *  `Location` is intentionally omitted here. Per the S3 spec it is the absolute
 *  URL of the new object, which depends on the public endpoint the client used
 *  (the dedicated S3 subdomain, or `/s3` when Express is reached directly).
 *  That is request/host state the HTTP layer owns, so it is built in
 *  `completeMultipartUploadHandler` and this use case stays host-agnostic. */
type CompleteMultipartUploadResult = Omit<
  CompleteMultipartUploadCommandResult,
  'Location'
> & {
  Cid: string
}

/** CompleteMultipartUpload params extended with the per-part ETags needed to
 *  compute the composite S3 multipart ETag. */
type CompleteMultipartUploadParams = CompleteMultipartUploadCommandParams & {
  Parts?: Array<{ PartNumber: number; ETag: string }>
}

/** PutObject params extended with the client modification time (x-amz-meta-mtime)
 *  and the standard S3 object metadata captured from the request headers.
 *  Mtime is kept local rather than in the shared DTO — it is an rclone/tooling
 *  convention, not part of the standard S3 PutObject contract. */
type PutObjectParams = PutObjectCommandParams & {
  Mtime?: string | null
  Metadata?: S3ObjectMetadata | null
  CustomerReference?: string | null
  /** `If-Match` / `If-None-Match` / `If-Unmodified-Since` for a conditional PUT. */
  Preconditions?: WritePreconditions
}

/** CreateMultipartUpload params extended with the client mtime and object
 *  metadata, both stashed by upload id so completeMultipartUpload can persist
 *  them (S3 sends them on create but not on complete). */
type CreateMultipartUploadParams = CreateMultipartUploadCommandParams & {
  Mtime?: string | null
  Metadata?: S3ObjectMetadata | null
  CustomerReference?: string | null
}

/** CopyObject params. Source is resolved from the x-amz-copy-source header in
 *  the HTTP layer; Mtime carries an x-amz-meta-mtime when the client replaces
 *  metadata (rclone's SetModTime copies an object onto itself with a new mtime). */
type CopyObjectParams = {
  SourceBucket: string
  SourceKey: string
  /** The source version (its CID) to copy. Absent means the current version. */
  SourceVersionId?: string
  Bucket: string
  Key: string
  /** When set, overrides the source mtime on the destination (metadata REPLACE). */
  Mtime?: string | null
  /**
   * Metadata directive for the destination. `undefined` means COPY: the
   * destination inherits the source metadata. A value (or explicit null) means
   * REPLACE: the destination's metadata is exactly this, discarding the source's.
   */
  Metadata?: S3ObjectMetadata | null
}

/** CopyObject result: the standard fields the <CopyObjectResult> body needs,
 *  plus the Autonomys CID for the x-amz-meta-cid header. */
type CopyObjectResult = {
  ETag: string
  LastModified: Date
  Cid: string
}
import { UploadsUseCases } from '../uploads/uploads.js'
import { FileDownload, UserWithOrganization } from '@auto-drive/models'
import { handleInternalError } from '../../shared/utils/neverthrow.js'
import { createLogger } from '../../infrastructure/drivers/logger.js'
import { fitDagName } from './dagName.js'
import {
  S3BucketInfo,
  S3KeyMapping,
  S3ObjectMetadata,
} from '../../infrastructure/repositories/s3/objectMappings.js'
import {
  evaluateWritePreconditions,
  WritePreconditions,
} from '../../infrastructure/repositories/s3/preconditions.js'

const logger = createLogger('useCases:s3')

const dagNameForKey = (key: string): string => {
  const name = key.split('/').pop()!
  const dagName = fitDagName(name)
  if (dagName !== name) {
    logger.warn(
      'Shortened the DAG name of an S3 object to fit the name limit (key=%s, dagName=%s)',
      key,
      dagName,
    )
  }
  return dagName
}

// Points the caller's key at `cid` and takes the content out of their Trash in
// one step, under the lock deleteObject holds while it decides whether a key was
// the caller's last for that content. A delete then either sees this key, or
// already moved the content to Trash and this undoes it, so a key whose write
// succeeded is never left pointing at trashed content.
const writeMapping = (
  user: UserWithOrganization,
  bucket: string,
  key: string,
  cid: string,
  md5: string | null,
  mtime: string | null,
  metadata: S3ObjectMetadata | null,
  preconditions?: WritePreconditions,
): Promise<S3KeyMapping | null> =>
  s3ObjectMappingsRepository.withContentLock(
    user.oauthProvider,
    user.oauthUserId,
    cid,
    'shared',
    async (client) => {
      const mapping = await s3ObjectMappingsRepository.createMapping(
        user.oauthProvider,
        user.oauthUserId,
        bucket,
        key,
        cid,
        md5,
        mtime,
        metadata,
        client,
        preconditions,
      )
      if (mapping === null) {
        // The conflict predicate rejected the write: nothing to restore, and the
        // caller turns this into 412 Precondition Failed.
        return null
      }
      const restored = await ownershipRepository.restoreIfDeleted(
        user.oauthProvider,
        user.oauthUserId,
        cid,
        client,
      )
      if (restored) {
        logger.info(
          'Restored object from Trash on writing an S3 key to it (cid=%s, bucket=%s, key=%s)',
          cid,
          bucket,
          key,
        )
      }
      return mapping
    },
  )

// The S3 key namespace is scoped per user: (owner, bucket, key) is the mapping
// identity, so every read/write below is scoped to the requesting user. There is
// no cross-user contention over a shared (bucket, key), hence no ownership gates,
// guarded upserts, or pre-finalize checks — the scoped findByKey/createMapping IS
// the boundary. The user's identity comes from handleS3Auth in the HTTP layer.

const listObjects = async (
  user: UserWithOrganization,
  params: ListObjectsParams,
): Promise<ListObjectsResult> => {
  // S3 answers max-keys=0 with an empty page that is not truncated, but
  // file-server's finalizer reports one as truncated whenever keys exist.
  if (params.maxKeys === 0) {
    return {
      name: params.bucket,
      prefix: params.prefix,
      maxKeys: 0,
      isTruncated: false,
      nextContinuationToken: null,
      objects: [],
      commonPrefixes: [],
    }
  }
  const dbLimit = computeListObjectsDbLimit(params.maxKeys, params.delimiter)
  const allMatching = await s3ObjectMappingsRepository.listObjects(
    user.oauthProvider,
    user.oauthUserId,
    params.bucket,
    params.prefix,
    params.continuationToken,
    dbLimit,
  )
  return finalizeListObjects(params, allMatching, dbLimit)
}

// Extended result type for internal use — includes the CID so the HTTP layer
// can set the x-amz-meta-cid header without an extra DB lookup.
type GetObjectUseCaseResult = GetObjectCommandResult & {
  cid: string
  /** null for objects uploaded before MD5 ETag support was introduced. */
  etag: string | null
  /** The current version's write time (object_versions.created_at), surfaced as
   *  the S3 Last-Modified header — stable across soft-delete/restore, unlike
   *  the mapping's updated_at. */
  lastModified: Date
  /**
   * Client-supplied modification time (x-amz-meta-mtime), echoed back verbatim
   * so tools like rclone read the same value they wrote. null when unset.
   */
  mtime: string | null
  /**
   * Stored S3 object metadata (Content-Type, Cache-Control, x-amz-meta-*, …),
   * emitted verbatim on the response by the HTTP layer. null for objects written
   * before metadata persistence (they fall back to the IPLD-derived headers).
   */
  objectMetadata: S3ObjectMetadata | null
}

/** GetObject params extended with an optional versionId (the CID of a specific
 *  version). Kept local — versioning is an Autonomys extension over the shared
 *  DTO, and versionId maps to the content CID. */
type GetObjectParams = GetObjectCommandParams & {
  VersionId?: string
  /**
   * A suffix range — `bytes=-N`, the LAST N bytes — resolved here rather than by
   * the caller.
   *
   * It has to be resolved where the object is chosen, because it means nothing
   * until the size is known and the size is a property of the specific content
   * being read. A caller that fetched the size in one lookup and then asked for
   * the key again would be describing one object and reading another: a
   * PutObject landing in between makes the second lookup a different CID, and the
   * offsets computed from the old size get cut out of the new content and shipped
   * as a 206 with the new ETag beside them — a torn read that looks coherent to
   * the client.
   *
   * Resolving against the cid this call already settled on closes that: the
   * content address IS the identity, so the size measured and the bytes returned
   * cannot belong to different objects.
   */
  SuffixLength?: number
}

/**
 * Turn a suffix range into absolute offsets against the object `metadata`
 * describes, or refuse it.
 *
 * A zero-length suffix, or any suffix of an empty object, names no bytes: S3
 * answers 416 rather than an empty 206. A suffix longer than the object clamps to
 * the whole object, which is what RFC 7233 requires.
 */
const resolveSuffixLength = (
  metadata: OffchainMetadata,
  suffixLength: number,
): Result<ByteRange, RangeNotSatisfiableError> => {
  const total = Number(metadata.totalSize)
  if (suffixLength === 0 || total === 0) {
    return err(
      new RangeNotSatisfiableError(
        'The requested range is not satisfiable',
        BigInt(total),
      ),
    )
  }
  return ok([Math.max(0, total - suffixLength), total - 1])
}

/**
 * The byte range to read an object with: an offset range passes straight through
 * (it names its bytes without needing the size, and the HTTP layer refuses a
 * start past the last byte once the download reports it), a suffix range is
 * resolved against the object's size, and no range stays undefined.
 */
const resolveRequestedByteRange = (
  metadata: OffchainMetadata,
  params: GetObjectParams,
): Result<ByteRange | undefined, RangeNotSatisfiableError> =>
  params.SuffixLength === undefined
    ? ok(params.Range)
    : resolveSuffixLength(metadata, params.SuffixLength)

type ReadError =
  | ObjectNotFoundError
  | NotAcceptableError
  | IllegalContentError
  | PaymentRequiredError
  | RangeNotSatisfiableError

/**
 * Open a read of `cid`. Objects up to the anonymous download cap are read the
 * way an anonymous caller would read them, so they are free. Larger ones are
 * read as the caller and charged to their download credits, but the credit
 * check and the charge both run inside startDownload(), so HeadObject, which
 * never calls it, is free at any size.
 */
const openRead = async (
  user: UserWithOrganization,
  cid: string,
  params: GetObjectParams,
): Promise<Result<FileDownload, ReadError>> => {
  const metadata = await ObjectUseCases.getMetadata(cid)
  if (metadata.isErr()) return err(metadata.error)

  const byteRange = resolveRequestedByteRange(metadata.value, params)
  if (byteRange.isErr()) return err(byteRange.error)

  const options = { byteRange: byteRange.value }
  return metadata.value.totalSize > config.params.maxAnonymousDownloadSize
    ? DownloadUseCase.downloadObjectByUser(user, cid, options)
    : DownloadUseCase.downloadObjectByAnonymous(cid, options)
}

// Delete markers are synthesised at read time (deleteMarkerVersionId in
// @autonomys/file-server), never stored, so a marker id cannot be looked up. The
// prefix alone identifies one: a CID never contains a hyphen.
const DELETE_MARKER_VERSION_ID_PREFIX = 'dm-'
const DELETE_MARKER_VERSION_ID = /^dm-\d+$/

/** A content version of a key, as GET, HEAD and CopyObject read it. */
type ContentVersion = Pick<
  S3KeyMapping,
  'cid' | 'md5' | 'mtime' | 'metadata'
> & {
  lastModified: Date
}

/**
 * The content version a versionId (a CID) names in the key's history, looked up
 * even while the key's current state is a delete marker.
 */
const findContentVersion = async (
  user: UserWithOrganization,
  bucket: string,
  key: string,
  versionId: string,
): Promise<
  Result<ContentVersion, InvalidVersionIdError | VersionNotFoundError>
> => {
  try {
    stringToCid(versionId)
  } catch {
    return err(new InvalidVersionIdError('Invalid version id specified'))
  }

  const version = await s3ObjectMappingsRepository.findVersionByCid(
    user.oauthProvider,
    user.oauthUserId,
    bucket,
    key,
    versionId,
  )
  if (version) return ok({ ...version, lastModified: version.createdAt })

  // The current cid can lack a version row (see getObjectWriteTime), yet GET and
  // HEAD still report it as x-amz-version-id, so honour it from the mapping.
  const current = await s3ObjectMappingsRepository.findByKey(
    user.oauthProvider,
    user.oauthUserId,
    bucket,
    key,
  )
  return current?.cid === versionId
    ? ok({ ...current, lastModified: current.updatedAt })
    : err(
        new VersionNotFoundError(
          `Version ${versionId} of ${bucket}/${key} not found`,
        ),
      )
}

/**
 * Why a read of a delete marker id fails: the key's current delete marker is a
 * version with no content (405), and any other marker id names no version of
 * the key, since only the current marker is kept.
 */
const refuseDeleteMarkerRead = async (
  user: UserWithOrganization,
  bucket: string,
  key: string,
  versionId: string,
): Promise<
  DeleteMarkerVersionError | VersionNotFoundError | InvalidVersionIdError
> => {
  if (!DELETE_MARKER_VERSION_ID.test(versionId)) {
    return new InvalidVersionIdError('Invalid version id specified')
  }
  const markerTime = await s3ObjectMappingsRepository.findDeleteMarkerTime(
    user.oauthProvider,
    user.oauthUserId,
    bucket,
    key,
  )
  return markerTime && deleteMarkerVersionId(markerTime) === versionId
    ? new DeleteMarkerVersionError(
        `Version ${versionId} of ${bucket}/${key} is a delete marker`,
        versionId,
        markerTime,
      )
    : new VersionNotFoundError(
        `Version ${versionId} of ${bucket}/${key} not found`,
      )
}

type GetObjectError =
  | ReadError
  | InvalidVersionIdError
  | VersionNotFoundError
  | DeleteMarkerVersionError

const getObject = async (
  user: UserWithOrganization,
  params: GetObjectParams,
): Promise<Result<GetObjectUseCaseResult, GetObjectError>> => {
  // Versioned read (GET/HEAD ?versionId=<cid>): fetch the specific version's
  // content by CID rather than the current pointer. The version must belong to
  // this key in the caller's namespace; the download itself still runs the
  // moderation/ban checks (authorizeDownload, on either download path), so a
  // removed/banned version is not retrievable even though it is retained.
  if (params.VersionId) {
    if (params.VersionId.startsWith(DELETE_MARKER_VERSION_ID_PREFIX)) {
      return err(
        await refuseDeleteMarkerRead(
          user,
          params.Bucket,
          params.Key,
          params.VersionId,
        ),
      )
    }
    const found = await findContentVersion(
      user,
      params.Bucket,
      params.Key,
      params.VersionId,
    )
    if (found.isErr()) return err(found.error)
    const version = found.value
    const versionedDownload = await openRead(user, version.cid, params)
    return versionedDownload.map((dl) => ({
      ...dl,
      cid: version.cid,
      etag: version.md5 ? formatETag(version.md5) : null,
      lastModified: version.lastModified,
      mtime: version.mtime,
      objectMetadata: version.metadata,
    }))
  }

  const mapping = await s3ObjectMappingsRepository.findByKey(
    user.oauthProvider,
    user.oauthUserId,
    params.Bucket,
    params.Key,
  )
  if (!mapping) {
    return err(
      new ObjectNotFoundError(`Object ${params.Bucket}/${params.Key} not found`),
    )
  }

  // Anchor Last-Modified to the current version's immutable write time, not
  // mapping.updatedAt: a BEFORE UPDATE trigger bumps updated_at on soft-delete
  // and Trash restore (which write no new version), so it would drift after a
  // restore and disagree with GET/HEAD ?versionId and ListObjectVersions, which
  // read object_versions.created_at. Mirrors getObjectWriteTime, including its
  // fallback for a current cid with no version row — see the note there for the
  // one window that produces those.
  const currentVersion = await s3ObjectMappingsRepository.findVersionByCid(
    user.oauthProvider,
    user.oauthUserId,
    params.Bucket,
    params.Key,
    mapping.cid,
  )
  const lastModified = currentVersion?.createdAt ?? mapping.updatedAt

  const downloadResult = await openRead(user, mapping.cid, params)

  return downloadResult.map((dl) => ({
    ...dl,
    cid: mapping.cid,
    // Objects uploaded before this feature have null md5; fall back to null
    // so the controller can omit the ETag header for legacy objects.
    etag: mapping.md5 ? formatETag(mapping.md5) : null,
    lastModified,
    mtime: mapping.mtime,
    objectMetadata: mapping.metadata,
  }))
}

// ── ListObjectVersions ─────────────────────────────────────────────────────

/**
 * ListObjectVersions: enumerate the version history for a bucket/prefix in the
 * caller's namespace, newest version first per key, with a synthesised delete
 * marker as the latest entry of any soft-deleted or owner-removed key. The
 * repository returns WHOLE keys (every version row of up to maxKeys + 1
 * distinct keys), so a key's history is never split across a page boundary.
 *
 * KNOWN LIMITATION (tracked in #790): maxKeys bounds distinct keys, not
 * entries, and there is no version-id-marker resume. See
 * buildListVersionsResult in @autonomys/file-server.
 */
const getObjectVersions = async (
  user: UserWithOrganization,
  params: ListObjectVersionsParams,
): Promise<ReturnType<typeof buildListVersionsResult>> => {
  // Same as listObjects: S3 answers max-keys=0 with an untruncated empty page.
  if (params.maxKeys === 0) {
    return {
      versions: [],
      deleteMarkers: [],
      isTruncated: false,
      nextKeyMarker: null,
    }
  }
  const rows = await s3ObjectMappingsRepository.listObjectVersions(
    user.oauthProvider,
    user.oauthUserId,
    params.bucket,
    params.prefix,
    params.keyMarker,
    computeListObjectVersionsDbLimit(params.maxKeys),
  )

  return buildListVersionsResult(rows, params.maxKeys)
}

const createMultipartUpload = async (
  user: UserWithOrganization,
  params: CreateMultipartUploadParams,
): Promise<Result<CreateMultipartUploadCommandResult, ObjectNotFoundError>> => {
  const name = dagNameForKey(params.Key)
  const upload = await UploadsUseCases.createFileUpload(
    user,
    name,
    params.ContentType ?? null,
    params.UploadOptions ?? null,
    null,
    null,
    params.CustomerReference ?? null,
  )

  // Stash the client mtime and object metadata (if any) so
  // completeMultipartUpload can persist them onto the mapping — S3 sends them
  // here, on create, not on completion. Skip the write when there is nothing to
  // stash so uploads that carry neither don't touch the staging table.
  const mtime = params.Mtime ?? null
  const metadata = params.Metadata ?? null
  if (mtime || metadata) {
    await s3ObjectMappingsRepository.setMultipartMeta(upload.id, mtime, metadata)
  }

  return ok({
    UploadId: upload.id,
    Bucket: params.Bucket,
    Key: params.Key,
  })
}

const uploadPart = async (
  user: UserWithOrganization,
  params: UploadPartCommandParams,
): Promise<Result<UploadPartCommandResult, ObjectNotFoundError>> => {
  // AWS uses 1-indexed part numbers; we use 0-indexed internally.
  const zeroIndexedPartNumber = params.PartNumber - 1

  // An unknown upload is returned, for the route to answer NoSuchUpload.
  try {
    await UploadsUseCases.uploadChunk(
      user,
      params.UploadId,
      zeroIndexedPartNumber,
      params.Body,
    )
  } catch (error) {
    if (error instanceof ObjectNotFoundError) {
      return err(error)
    }
    throw error
  }

  // Return the MD5 of the part body as the ETag. The client echoes these back
  // in CompleteMultipartUpload so we can compute the composite ETag.
  return ok({
    ETag: formatETag(md5Hex(params.Body)),
  })
}

const completeMultipartUpload = async (
  user: UserWithOrganization,
  params: CompleteMultipartUploadParams,
): Promise<Result<CompleteMultipartUploadResult, ObjectNotFoundError>> => {
  let cid: string
  try {
    cid = await UploadsUseCases.completeUpload(user, params.UploadId)
  } catch (error) {
    if (error instanceof ObjectNotFoundError) {
      return err(error)
    }
    throw error
  }

  // Compute the composite multipart ETag from the per-part MD5s the client
  // sent back in the request. If no parts were provided (e.g. old/broken
  // clients), fall back to the CID so the response is still well-formed.
  const partETags = params.Parts?.map((p) => p.ETag) ?? []
  const hasValidParts = partETags.length > 0
  const etag = hasValidParts ? multipartETag(partETags) : `"${cid}"`

  // Only persist an md5 when we have real per-part ETags to compute from.
  // Storing null for the no-parts fallback keeps the md5 column's contract
  // (valid composite hex or null) and prevents the CID from being mistaken
  // for an MD5 on subsequent GET/HEAD requests.
  const md5ForStorage = hasValidParts ? etag.replace(/"/g, '') : null

  // Persist the mtime and object metadata stashed at CreateMultipartUpload, then
  // clear the staging row. Both are null when the client sent neither.
  const { mtime, metadata } = await s3ObjectMappingsRepository.getMultipartMeta(
    params.UploadId,
  )

  const mapping = await writeMapping(
    user,
    params.Bucket,
    params.Key,
    cid,
    md5ForStorage,
    mtime,
    metadata,
  )
  if (mapping === null) {
    // Unreachable: this call passes no preconditions, so the conflict predicate
    // that produces a null mapping cannot reject it.
    throw new InternalError('Conditional mapping write without preconditions')
  }
  await s3ObjectMappingsRepository.deleteMultipartMeta(params.UploadId)
  logger.debug(
    'Created mapping: bucket=(%s) key=(%s) -> cid=(%s) etag=(%s)',
    mapping.bucket,
    mapping.key,
    cid,
    etag,
  )

  return ok({
    Bucket: params.Bucket,
    Key: params.Key,
    ETag: etag,
    Cid: cid,
  })
}

const putObject = async (
  user: UserWithOrganization,
  params: PutObjectParams,
): Promise<Result<PutObjectResult, ObjectNotFoundError | PreconditionFailedError>> => {
  const name = dagNameForKey(params.Key)

  // Refuse a doomed conditional write before the body is uploaded, so a client
  // that sends `If-None-Match: *` for a key that already exists does not pay for
  // a DSN upload it will never see. The authoritative decision is still the one
  // inside the mapping write (see createMapping), which is what makes two
  // concurrent clients correct; this only keeps the common refusal cheap.
  if (params.Preconditions !== undefined) {
    const existing = await s3ObjectMappingsRepository.findByKey(
      user.oauthProvider,
      user.oauthUserId,
      params.Bucket,
      params.Key,
    )
    // The time compared here must be the one a read publishes as Last-Modified:
    // the current version's created_at, with the mapping's updated_at as the
    // fallback for a current cid that has no version row. Using updated_at
    // alone would reject a client that echoes back the header it was given.
    const currentVersion =
      existing === null
        ? null
        : await s3ObjectMappingsRepository.findVersionByCid(
            user.oauthProvider,
            user.oauthUserId,
            params.Bucket,
            params.Key,
            existing.cid,
          )
    const verdict = evaluateWritePreconditions(
      params.Preconditions,
      existing === null
        ? null
        : {
            entityTag: existing.md5 ?? existing.cid,
            lastModified: currentVersion?.createdAt ?? existing.updatedAt,
          },
    )
    if (verdict === 'failed') {
      return err(new PreconditionFailedError('At least one precondition failed'))
    }
  }

  // Compute MD5 before upload so we have it ready for storage.
  const md5 = md5Hex(params.Body)

  const upload = await UploadsUseCases.createFileUpload(
    user,
    name,
    params.ContentType ?? null,
    params.UploadOptions ?? null,
    null,
    null,
    params.CustomerReference ?? null,
  )

  const result = await handleInternalError(
    UploadsUseCases.uploadChunk(user, upload.id, 0, params.Body),
    'Failed to upload chunk',
  )
  if (result.isErr()) {
    return err(result.error)
  }

  const cid = await UploadsUseCases.completeUpload(user, upload.id)

  const mapping = await writeMapping(
    user,
    params.Bucket,
    params.Key,
    cid,
    md5,
    params.Mtime ?? null,
    params.Metadata ?? null,
    params.Preconditions,
  )
  if (mapping === null) {
    // The statement rejected the write, so the bytes just uploaded have no key
    // pointing at them. Abort the upload rather than leaving content the caller
    // never asked to store: the early check catches this before the upload in
    // the common case, and this covers the window where the row changed under
    // us. Best effort — the answer is 412 either way, and a failure to abort
    // must not turn a refused write into a 500.
    try {
      await UploadsUseCases.abortUpload(user, upload.id)
    } catch (error) {
      logger.warn(
        'Could not abort the upload of a precondition-rejected write (uploadId=%s): %s',
        upload.id,
        error instanceof Error ? error.message : String(error),
      )
    }
    return err(new PreconditionFailedError('At least one precondition failed'))
  }
  logger.debug(
    'Created mapping: bucket=(%s) key=(%s) -> cid=(%s) etag=(%s)',
    mapping.bucket,
    mapping.key,
    cid,
    formatETag(md5),
  )

  return ok({ ETag: formatETag(md5), Cid: cid })
}

/**
 * S3 DeleteObject — soft-delete the caller's (bucket, key) mapping. The content
 * is never removed from the Autonomys DSN; only the S3 name is hidden. Always
 * resolves to success (S3 returns 204 whether or not the key existed).
 *
 * The lookup is scoped to the caller, so a key that isn't theirs simply isn't
 * found (no cross-user authorization needed). When the deleted key was the
 * caller's LAST active mapping for its content, the object is also moved to
 * their web-app Trash so an rclone delete is reflected in the UI and stays
 * recoverable: the "unified with UI Trash" behaviour.
 */
const deleteObject = async (
  user: UserWithOrganization,
  bucket: string,
  key: string,
): Promise<Result<DeleteObjectResult, never>> => {
  const mapping = await s3ObjectMappingsRepository.findByKey(
    user.oauthProvider,
    user.oauthUserId,
    bucket,
    key,
  )

  // No live key. If it is already soft-deleted (a repeat DeleteObject), the
  // current state IS a delete marker: report it (with the existing marker's
  // versionId) even though this idempotent call creates nothing new — a
  // versioning-aware client expects the marker headers whenever the current
  // state is a marker. A key that never existed has no marker (bare 204).
  if (!mapping) {
    const deleted = await s3ObjectMappingsRepository.findSoftDeletedByKey(
      user.oauthProvider,
      user.oauthUserId,
      bucket,
      key,
    )
    return ok(resolveDeleteMarkerResult(deleted?.deletedAt))
  }

  // Holding the content lock exclusively, so no key to this content is written
  // between counting the caller's remaining keys and moving it to Trash.
  // Conditioning the soft-delete on the cid read above leaves alone a key
  // rewritten to other content in the meantime.
  const deletedAt = await s3ObjectMappingsRepository.withContentLock(
    user.oauthProvider,
    user.oauthUserId,
    mapping.cid,
    'exclusive',
    async (client) => {
      const hiddenAt = await s3ObjectMappingsRepository.softDeleteMapping(
        user.oauthProvider,
        user.oauthUserId,
        bucket,
        key,
        mapping.cid,
        client,
      )
      if (!hiddenAt) return null

      const remaining =
        await s3ObjectMappingsRepository.countActiveMappingsByCid(
          user.oauthProvider,
          user.oauthUserId,
          mapping.cid,
          client,
        )
      if (remaining > 0) return hiddenAt

      const trashed = await ownershipRepository.markAsDeletedIfActive(
        user.oauthProvider,
        user.oauthUserId,
        mapping.cid,
        hiddenAt,
        client,
      )
      if (trashed) {
        logger.info(
          'Moved object to Trash after deleting its last S3 key (cid=%s)',
          mapping.cid,
        )
      } else {
        logger.warn(
          'Could not move object to Trash on delete, the caller has no active ownership of it (cid=%s)',
          mapping.cid,
        )
      }
      return hiddenAt
    },
  )

  logger.debug('Soft-deleted S3 mapping: bucket=(%s) key=(%s)', bucket, key)
  // A delete marker was created iff this call actually hid an active row. (A
  // concurrent delete or overwrite may have changed it first; softDeleteMapping
  // then returns null and this call created nothing.)
  return ok(resolveDeleteMarkerResult(deletedAt))
}

type CopySource = Pick<S3KeyMapping, 'cid' | 'md5' | 'mtime' | 'metadata'>

type CopyObjectError =
  | ObjectNotFoundError
  | VersionNotFoundError
  | InvalidVersionIdError
  | BadRequestError

/**
 * The content a CopyObject duplicates: the source key's current version, or the
 * version named by SourceVersionId. A named version is looked up in the key's
 * history, so it can be copied even while the key's current state is a delete
 * marker, as S3 allows. The exception is the version that was current when the
 * caller's last key for it was deleted: DeleteObject moved it to the web-app
 * Trash, so authorizeDownload refuses it and only a Trash restore brings it back.
 */
const findCopySource = async (
  user: UserWithOrganization,
  params: CopyObjectParams,
): Promise<Result<CopySource, CopyObjectError>> => {
  const { SourceBucket, SourceKey, SourceVersionId } = params
  if (SourceVersionId === undefined) {
    const mapping = await s3ObjectMappingsRepository.findByKey(
      user.oauthProvider,
      user.oauthUserId,
      SourceBucket,
      SourceKey,
    )
    return mapping
      ? ok(mapping)
      : err(
          new ObjectNotFoundError(
            `Object ${SourceBucket}/${SourceKey} not found`,
          ),
        )
  }

  if (SourceVersionId.startsWith(DELETE_MARKER_VERSION_ID_PREFIX)) {
    return err(
      new BadRequestError(
        'The source of a copy request may not specifically refer to a delete marker by version id.',
      ),
    )
  }

  return findContentVersion(user, SourceBucket, SourceKey, SourceVersionId)
}

/**
 * S3 CopyObject — copy the caller's source (bucket, key), or one version of it,
 * to a destination key. In content-addressed storage this is a cheap remap: the
 * destination mapping points at the source's cid, with no data transfer. This
 * is what makes rclone server-side copy and move work (rclone implements Move as
 * Copy + Remove), and copying an older version onto its own key restores it.
 *
 * The source lookup is scoped to the caller, so you can only copy your own keys.
 * mtime: with the default COPY metadata directive the destination inherits the
 * source mtime; when the client sends an x-amz-meta-mtime (metadata REPLACE, as
 * rclone's SetModTime does by copying an object onto itself) that value wins.
 */
const copyObject = async (
  user: UserWithOrganization,
  params: CopyObjectParams,
): Promise<Result<CopyObjectResult, CopyObjectError>> => {
  const found = await findCopySource(user, params)
  if (found.isErr()) return err(found.error)
  const source = found.value

  // Don't copy a source that isn't actually readable (owner-removed via the web
  // app, banned, or otherwise blocked) into a new key that would then 404/451 on
  // read. Treat as NoSuchKey.
  const authorized = await ObjectUseCases.authorizeDownload(source.cid)
  if (authorized.isErr()) {
    return err(
      new ObjectNotFoundError(
        `Object ${params.SourceBucket}/${params.SourceKey} not found`,
      ),
    )
  }

  const mtime = params.Mtime !== undefined ? params.Mtime : source.mtime

  // Metadata directive: undefined ⇒ COPY (inherit the source's metadata); a
  // value or explicit null ⇒ REPLACE (the destination's metadata is exactly what
  // the request carried, discarding the source's). Mirrors the mtime handling.
  const metadata =
    params.Metadata !== undefined ? params.Metadata : source.metadata

  // The destination key is created in the caller's namespace.
  const mapping = await writeMapping(
    user,
    params.Bucket,
    params.Key,
    source.cid,
    source.md5,
    mtime,
    metadata,
  )
  if (mapping === null) {
    // Unreachable: this call passes no preconditions, so the conflict predicate
    // that produces a null mapping cannot reject it.
    throw new InternalError('Conditional mapping write without preconditions')
  }

  logger.debug(
    'Copied S3 mapping: %s/%s (versionId=%s) -> %s/%s (cid=%s)',
    params.SourceBucket,
    params.SourceKey,
    params.SourceVersionId ?? 'current',
    params.Bucket,
    params.Key,
    source.cid,
  )

  return ok({
    // Mirror GET/HEAD: MD5 ETag when known, else the CID for legacy objects.
    ETag: source.md5 ? formatETag(source.md5) : `"${source.cid}"`,
    LastModified: mapping.updatedAt,
    Cid: source.cid,
  })
}

const abortMultipartUpload = async (
  user: UserWithOrganization,
  uploadId: string,
): Promise<Result<void, ObjectNotFoundError | ForbiddenError>> => {
  const result = await UploadsUseCases.abortUpload(user, uploadId)
  // Clear any stashed metadata for this upload once it's genuinely aborted (only
  // on success, so a forbidden/unknown abort doesn't drop another upload's row).
  if (result.isOk()) {
    await s3ObjectMappingsRepository.deleteMultipartMeta(uploadId)
  }
  return result
}

const listBuckets = async (
  user: UserWithOrganization,
): Promise<S3BucketInfo[]> => {
  return s3ObjectMappingsRepository.listBuckets(
    user.oauthProvider,
    user.oauthUserId,
  )
}

// The caller's mapping for (bucket, key) IF it exists and is not hidden by
// owner-removal. A mapping the owner has since removed via the web app (moved to
// Trash) is treated as not found by GET and ListObjects (notRemovedByOwnerSQL /
// isObjectDeleted); mirror that here so the object-lock endpoints
// (GetObjectRetention / GetObjectLegalHold) don't report on a hidden key.
const findVisibleMapping = async (
  user: UserWithOrganization,
  bucket: string,
  key: string,
): Promise<S3KeyMapping | null> => {
  const mapping = await s3ObjectMappingsRepository.findByKey(
    user.oauthProvider,
    user.oauthUserId,
    bucket,
    key,
  )
  if (!mapping) return null
  if (await ObjectUseCases.isObjectDeleted(mapping.cid)) return null
  return mapping
}

const objectExists = async (
  user: UserWithOrganization,
  bucket: string,
  key: string,
): Promise<boolean> => (await findVisibleMapping(user, bucket, key)) !== null

// The current version's write time, or null when the key isn't visible. Object
// Lock retention anchors its COMPLIANCE window to when the content was written
// (RetainUntilDate = write time + the retention years), so GetObjectRetention
// needs this rather than a bare existence check.
//
// Anchored to the current version's object_versions.created_at, NOT the mapping's
// updated_at: the BEFORE UPDATE trigger bumps updated_at to now on any update of
// the row (a soft-delete, for one) WITHOUT writing a new version, which would
// drift the RetainUntilDate. The version row's created_at is stamped once at
// write and never moves.
//
// The fallback to updated_at is for a mapping whose CURRENT cid has no version
// row. The #781 backfill covered every mapping that existed (no WHERE clause),
// and createMapping — the only writer of object_mappings.cid — appends the
// version row in the same statement, so the only way to reach it is a write
// served by pre-#781 code after the backfill's snapshot, i.e. an old pod during
// a rolling deploy. Rare, but not impossible, so no read may depend on the row
// being there. (Older versions of a key are a different matter: the backfill
// reconstructed one row per mapping, its current cid only, so history genuinely
// starts at #781.)
const getObjectWriteTime = async (
  user: UserWithOrganization,
  bucket: string,
  key: string,
): Promise<Date | null> => {
  const mapping = await findVisibleMapping(user, bucket, key)
  if (!mapping) return null
  const version = await s3ObjectMappingsRepository.findVersionByCid(
    user.oauthProvider,
    user.oauthUserId,
    bucket,
    key,
    mapping.cid,
  )
  return version ? version.createdAt : mapping.updatedAt
}

export const S3UseCases = {
  getObject,
  getObjectVersions,
  createMultipartUpload,
  uploadPart,
  completeMultipartUpload,
  putObject,
  deleteObject,
  copyObject,
  abortMultipartUpload,
  listBuckets,
  listObjects,
  objectExists,
  getObjectWriteTime,
}
