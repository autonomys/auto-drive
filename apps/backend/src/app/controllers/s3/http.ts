import { raw, Router, Request, Response, NextFunction } from 'express'
import { asyncSafeHandler } from '../../../shared/utils/express.js'
import { createLogger } from '../../../infrastructure/drivers/logger.js'
import {
  abortMultipartUploadHandler,
  completeMultipartUploadHandler,
  copyObjectHandler,
  createMultipartUploadHandler,
  deleteObjectHandler,
  deleteObjectVersionHandler,
  getBucketVersioningHandler,
  getObjectHandler,
  getObjectLegalHoldHandler,
  getObjectLockConfigurationHandler,
  getObjectRetentionHandler,
  headObjectHandler,
  listBucketsHandler,
  listObjectsV2Handler,
  listObjectVersionsHandler,
  notImplementedHandler,
  putObjectHandler,
  s3ErrorHandler,
  uploadPartHandler,
  stashContentEncoding,
} from './s3.js'
import { handleS3Auth } from './auth.js'
import { hasXmlIllegalChars, sendXML } from './utils.js'
import { requireApiKeyScope } from '../../../infrastructure/services/auth/express.js'
import { ApiKeyScope } from '@auto-drive/models'
import { config } from '../../../config.js'
import { requestTrace } from '../../middlewares/requestTrace.js'

const s3Controller = Router()
s3Controller.use(requireApiKeyScope(ApiKeyScope.Files))

const logger = createLogger('http:controllers:s3')

type S3HandlerConfig = {
  [key: string]: (req: Request, res: Response) => Promise<void>
}

// ── Bucket-level operations are intentionally NOT implemented ────────────────
// A true S3 CreateBucket / DeleteBucket / HeadBucket targets a bare `/{bucket}`
// with no object key (PUT / DELETE / HEAD). This API folds the first path
// segment into the bucket name (see parseBucketAndKey in s3.ts), so a bare,
// slash-less path is indistinguishable from a flat, default-bucket object
// operation — the exact semantics the bucket-support migration and every
// legacy flat key depend on. Distinguishing the two would require a "no-slash
// path = bucket op" routing rule that reinterprets every legacy flat-key
// PUT/DELETE/HEAD (and would force existing objects under a `default/` prefix),
// so bucket endpoints are deliberately left out to keep object semantics intact.
//
// The practical consequence: S3 clients must set `no_check_bucket = true` so
// they never emit CreateBucket or HeadBucket — buckets are created implicitly
// on the first object write. A bare
// PUT/DELETE/HEAD is therefore dispatched below as an ordinary object op:
//   PUT  → PutObject       HEAD → HeadObject
//   DELETE → DeleteObject (204; soft-delete — the S3 namespace is mutable)
// There is deliberately no CreateBucket / DeleteBucket / HeadBucket entry.
const S3HandlerConfig: S3HandlerConfig = {
  GetObject: getObjectHandler,
  HeadObject: headObjectHandler,
  PutObject: putObjectHandler,
  CreateMultipartUpload: createMultipartUploadHandler,
  UploadPart: uploadPartHandler,
  CompleteMultipartUpload: completeMultipartUploadHandler,
  DeleteObject: deleteObjectHandler,
  // DeleteObject?versionId → 403: a version can never be destroyed (WORM).
  DeleteObjectVersion: deleteObjectVersionHandler,
  CopyObject: copyObjectHandler,
  AbortMultipartUpload: abortMultipartUploadHandler,
  ListBuckets: listBucketsHandler,
  ListObjectsV2: listObjectsV2Handler,
  // Versioning is always on (versionId = CID). GetBucketVersioning reports
  // Enabled; ListObjectVersions enumerates the append-only history.
  GetBucketVersioning: getBucketVersioningHandler,
  ListObjectVersions: listObjectVersionsHandler,
  // Object Lock — read-only declarative contract, now an honest COMPLIANCE/WORM
  // lock: the underlying DSN data is permanent and versions are indestructible.
  GetObjectLockConfiguration: getObjectLockConfigurationHandler,
  GetObjectRetention: getObjectRetentionHandler,
  GetObjectLegalHold: getObjectLegalHoldHandler,
  // Recognised but unimplemented — mapped to 501, never to a write handler.
  ListParts: notImplementedHandler,
  ListMultipartUploads: notImplementedHandler,
  // Server-side part copy (large-object CopyObject): 501 so it fails cleanly
  // instead of being misrouted to UploadPart and corrupting the object.
  UploadPartCopy: notImplementedHandler,
  PostObject: notImplementedHandler,
  // Object Lock is intrinsic and cannot be configured by clients — 501.
  PutObjectLockConfiguration: notImplementedHandler,
  PutObjectRetention: notImplementedHandler,
  PutObjectLegalHold: notImplementedHandler,
  // Versioning is always on and cannot be toggled off — 501.
  PutBucketVersioning: notImplementedHandler,
  // Every other subresource (ACLs, tags, policies, ...), whatever the method.
  UnsupportedSubresource: notImplementedHandler,
}

// The query keys that name a subresource in AWS's S3 API reference. A request
// with one is never a plain object request: handled as one, PUT ?tagging would
// replace the object with the tag XML and DELETE ?tagging would delete it.
const SUBRESOURCES = [
  'abac',
  'accelerate',
  'acl',
  'analytics',
  'annotation',
  'attributes',
  'cors',
  'default-storage-class',
  'delete',
  'encryption',
  'intelligent-tiering',
  'inventory',
  'legal-hold',
  'lifecycle',
  'location',
  'logging',
  'metadataAnnotationTable',
  'metadataConfiguration',
  'metadataInventoryTable',
  'metadataJournalTable',
  'metadataTable',
  'metrics',
  'notification',
  'object-lock',
  'ownershipControls',
  'part',
  'policy',
  'policyStatus',
  'publicAccessBlock',
  'renameObject',
  'replication',
  'requestPayment',
  'restore',
  'retention',
  'select',
  'session',
  'tagging',
  'torrent',
  'uploads',
  'versioning',
  'versions',
  'website',
]

const namesSubresource = (req: Request): boolean =>
  SUBRESOURCES.some((key) => key in req.query)

// Match on method first: the same query param (?uploadId, ?uploads) selects a
// different operation per verb.
export const getS3Method = (req: Request): string => {
  const q = req.query
  const isCopy = req.headers['x-amz-copy-source'] != null

  switch (req.method) {
    case 'GET':
      if ('uploadId' in q) return 'ListParts'
      if ('uploads' in q) return 'ListMultipartUploads'
      if ('versioning' in q) return 'GetBucketVersioning'
      if ('versions' in q) return 'ListObjectVersions'
      if ('object-lock' in q) return 'GetObjectLockConfiguration'
      if ('retention' in q) return 'GetObjectRetention'
      if ('legal-hold' in q) return 'GetObjectLegalHold'
      if (q['list-type'] === '2') return 'ListObjectsV2'
      if (namesSubresource(req)) return 'UnsupportedSubresource'
      return 'GetObject'
    case 'HEAD':
      if (namesSubresource(req)) return 'UnsupportedSubresource'
      return 'HeadObject'
    case 'PUT':
      if ('uploadId' in q && 'partNumber' in q) {
        // UploadPartCopy (a part sourced from x-amz-copy-source) is unsupported;
        // route it to 501 rather than UploadPart, whose handler would read an
        // empty body and silently corrupt the object. Only rclone server-side
        // copies of very large files (>= --s3-copy-cutoff, ~4.66 GiB) hit this.
        if (isCopy) return 'UploadPartCopy'
        return 'UploadPart'
      }
      // Versioning is always on and not client-configurable; route an attempted
      // toggle to 501 rather than letting it fall through to PutObject (which
      // would store the config XML as an object under the bucket key).
      if ('versioning' in q) return 'PutBucketVersioning'
      if ('object-lock' in q) return 'PutObjectLockConfiguration'
      if ('retention' in q) return 'PutObjectRetention'
      if ('legal-hold' in q) return 'PutObjectLegalHold'
      if (namesSubresource(req)) return 'UnsupportedSubresource'
      if (isCopy) return 'CopyObject'
      return 'PutObject'
    case 'POST':
      if ('uploads' in q) return 'CreateMultipartUpload'
      if ('uploadId' in q) return 'CompleteMultipartUpload'
      return 'PostObject'
    case 'DELETE':
      if ('uploadId' in q) return 'AbortMultipartUpload'
      if (namesSubresource(req)) return 'UnsupportedSubresource'
      // A versioned delete targets a specific version — refused (WORM).
      if ('versionId' in q) return 'DeleteObjectVersion'
      return 'DeleteObject'
    default:
      return 'Unknown'
  }
}

// The S3 write ops that may carry a client Content-Encoding the body parser must
// not see. Two reasons, handled identically:
//  - PutObject / UploadPart: the request body IS the stored object, so it must be
//    kept byte-for-byte — S3 never inflates a stored body; Content-Encoding is
//    opaque metadata. Left alone, the parser 415s every encoded body before it
//    can be stored.
//  - CreateMultipartUpload / CopyObject: no stored body, but Content-Encoding
//    rides along as pure metadata on an empty body the parser still inspects.
//    body-parser checks the encoding before it notices the body is empty
//    (Content-Length: 0 counts as "has body"), so it would 415 before the
//    handler could read it as metadata.
// For all of them, neutralizeContentEncoding moves the header onto a
// request-scoped stash that getObjectMetadata reads back.
const CONTENT_ENCODING_WRITE_OPS = new Set([
  'PutObject',
  'UploadPart',
  'CreateMultipartUpload',
  'CopyObject',
])

// Move a client-declared Content-Encoding out of the way of the body parser for
// those ops (see above), preserving it under a request-scoped stash for metadata
// capture; GetObject/HeadObject re-emit it. aws-chunked is AWS transfer framing,
// not object content: leave it in place so the parser's existing handling stands
// rather than storing the framing bytes as data.
const neutralizeContentEncoding = (
  req: Request,
  _res: Response,
  next: NextFunction,
) => {
  const encoding = req.headers['content-encoding']
  if (
    typeof encoding === 'string' &&
    encoding.toLowerCase() !== 'identity' &&
    !encoding.toLowerCase().includes('aws-chunked') &&
    CONTENT_ENCODING_WRITE_OPS.has(getS3Method(req))
  ) {
    // Stash on a request-scoped side channel (not a header) so it round-trips as
    // metadata without being forgeable over the wire, then hide the real header
    // from the parser, which would otherwise refuse the request.
    stashContentEncoding(req, encoding)
    delete req.headers['content-encoding']
  }
  next()
}

s3Controller.get(
  '/',
  asyncSafeHandler(async (req: Request, res: Response) => {
    // A subresource at the bucket root is a bucket operation, not ListBuckets.
    if (namesSubresource(req)) {
      return notImplementedHandler(req, res)
    }
    return listBucketsHandler(req, res)
  }),
)

// The operations that read a slash-less path as a bucket name. Every other one
// reads it as a key in the default bucket (see parseBucketAndKey in s3.ts).
const BUCKET_LISTING_OPS = new Set(['ListObjectsV2', 'ListObjectVersions'])

// Answers a request for something that cannot exist. Postgres stores no NUL in
// text, so no bucket, key or upload id holds one, and a bucket name XML cannot
// carry would break every listing that echoes it. Returns whether it answered.
const rejectIfTargetCannotExist = (
  req: Request,
  res: Response,
  s3Method: string,
): boolean => {
  const path = req.params.key
  if (path.includes('\0')) {
    sendXML(res.status(400), 'Error', {
      Code: 'InvalidURI',
      Message: 'Could not parse the specified URI.',
    })
    return true
  }

  const namesBucket = path.includes('/') || BUCKET_LISTING_OPS.has(s3Method)
  const bucket = path.split('/')[0]
  if (namesBucket && hasXmlIllegalChars(bucket)) {
    sendXML(res.status(400), 'Error', {
      Code: 'InvalidBucketName',
      Message: 'The specified bucket is not valid.',
      BucketName: bucket,
    })
    return true
  }

  const { uploadId } = req.query
  if (
    uploadId !== undefined &&
    (typeof uploadId !== 'string' || uploadId.includes('\0'))
  ) {
    sendXML(res.status(404), 'Error', {
      Code: 'NoSuchUpload',
      Message: 'The specified multipart upload does not exist.',
      ...(typeof uploadId === 'string' && { UploadId: uploadId }),
    })
    return true
  }

  return false
}

// Authenticates every request before its body is read. The handlers call
// handleS3Auth as before and get the same user back.
const authenticateBeforeBody = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    if (await handleS3Auth(req, res)) {
      next()
    } else if (config.monitoring.active) {
      // Answered here, so asyncSafeHandler will not record the request.
      requestTrace(req, res, next)
    }
  } catch (err) {
    next(err)
  }
}

// S3 object bodies are opaque binary payloads. Always read the request body
// as raw bytes regardless of (or the absence of) a Content-Type header.
// `type: '*/*'` is insufficient: type-is returns false when no Content-Type
// header is present, and the AWS CLI omits it on PutObject/UploadPart, which
// left req.body as `{}` and broke uploads.
const rawBody = (limit: string) =>
  raw({ type: () => true, inflate: false, limit })

const readObjectBody = rawBody('200mb')
// The largest body of any other operation is a CompleteMultipartUpload list:
// 10,000 parts with checksums come to about 2 MB.
const readRequestBody = rawBody('4mb')

const readBody = (req: Request, res: Response, next: NextFunction) => {
  const isObjectBody = ['PutObject', 'UploadPart'].includes(getS3Method(req))
  return (isObjectBody ? readObjectBody : readRequestBody)(req, res, next)
}

s3Controller.use(
  '/:key(*)',
  authenticateBeforeBody,
  // Runs before the parser: moves a client Content-Encoding aside for the write
  // ops that carry it, so the parser does not refuse them (see above).
  neutralizeContentEncoding,
  readBody,
  asyncSafeHandler(async (req: Request, res: Response) => {
    const s3Method = getS3Method(req)
    if (rejectIfTargetCannotExist(req, res, s3Method)) return

    const handler = S3HandlerConfig[s3Method as keyof typeof S3HandlerConfig]
    if (!handler) {
      logger.warn('Unsupported S3 request: %s %s', req.method, req.originalUrl)
      return notImplementedHandler(req, res)
    }

    return handler(req, res)
  }),
)

// Last on the router: turns anything the handlers above did not answer — a
// body-parser rejection, a throw forwarded by asyncSafeHandler — into an S3
// <Error> document instead of Express's default HTML.
s3Controller.use(s3ErrorHandler)

export { s3Controller }
