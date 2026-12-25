import { json, Router, Request, Response } from 'express'
import {
  allowPartnerEndUsers,
  handleAuth,
  requireApiKeyScope,
} from '../../infrastructure/services/auth/express.js'
import { UploadsUseCases } from '../../core/uploads/uploads.js'
import multer from 'multer'
import {
  ApiKeyScope,
  FolderTreeFolderSchema,
  uploadOptionsSchema,
} from '@auto-drive/models'
import { z } from 'zod'
import { createLogger } from '../../infrastructure/drivers/logger.js'
import { asyncSafeHandler } from '../../shared/utils/express.js'
import {
  handleInternalError,
  handleInternalErrorResult,
} from '../../shared/utils/neverthrow.js'
import { BadRequestError, handleError } from '../../errors/index.js'
import { config } from '../../config.js'
import { parseCustomerReference } from '../../core/uploads/customerReference.js'
import { checkFolderTreeSize } from '../../core/uploads/folderTree.js'
import { err, ok, Result } from 'neverthrow'

const logger = createLogger('http:controllers:upload')

// The caller's optional reference for the customer an upload is for (#892).
// Read when a file or folder upload is created; a file in a folder upload
// inherits the folder's.
const CUSTOMER_REFERENCE_HEADER = 'x-customer-reference'

// apis/frontendApp.ts mounts this router before its body parsers, so each route
// reads its JSON body here, after the credential check. Resolves false once it
// has answered a body it could not read. The limit defaults to 100 KB.
const readJson = (req: Request, res: Response, limit?: number) =>
  new Promise<boolean>((resolve) => {
    json({ limit })(req, res, (err?: { status?: number; message?: string }) => {
      if (err) {
        res.status(err.status ?? 400).json({ error: err.message })
      }
      resolve(!err)
    })
  })

// An entry of a folder tree holds its full path, as its id. The SDK sends 100 to
// 200 bytes for each.
const FOLDER_TREE_BYTES_PER_ENTRY = 300

// A body can have an issue for each of its entries, and an issue can hold text
// from the body, so only the start of it is logged.
const summarizeIssues = ({ issues }: z.ZodError) => ({
  issueCount: issues.length,
  firstIssues: issues
    .slice(0, 3)
    .map(
      ({ message, path }) =>
        `${message.slice(0, 100)} at "${path.join('.').slice(0, 100)}"`,
    ),
})

// The MIME type a file upload is created with: a string, or none. false counts
// as none, as mime-types' lookup() answers it for an unknown type. Anything
// else is refused before the upload is created.
const parseMimeType = (
  value: unknown,
): Result<string | null, BadRequestError> =>
  value === undefined || value === null || value === false
    ? ok(null)
    : typeof value === 'string'
      ? ok(value)
      : err(
          new BadRequestError('Invalid field: mimeType must be a string or null'),
        )

const uploadController = Router()
uploadController.use(requireApiKeyScope(ApiKeyScope.Files))

// Partner end users upload, unless the partner has removed them. Only the user
// who created an upload may add to or complete it (UploadsUseCases).
const allowEndUsers = allowPartnerEndUsers()

const chunkParser = multer({
  limits: {
    fileSize: config.express.uploadChunkMaxBytes,
    files: 1,
    fields: 4,
    fieldSize: 1024,
    fieldNestingDepth: 0,
  },
}).single('file')

// Reads the multipart chunk body. Resolves false once it has answered a body it
// could not read: 413 for a part that is too large, 400 for anything else (with
// memory storage every parser error is about the body or the connection).
const parseChunk = (req: Request, res: Response) =>
  new Promise<boolean>((resolve) => {
    chunkParser(req, res, (err: unknown) => {
      if (!err) {
        resolve(true)
        return
      }
      const tooLarge =
        err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE'
      res.status(tooLarge ? 413 : 400).json({
        error: tooLarge
          ? `Chunk exceeds the ${config.express.uploadChunkMaxBytes} byte limit`
          : `Invalid chunk form: ${err instanceof Error ? err.message : err}`,
      })
      resolve(false)
    })
  })

uploadController.post(
  '/file',
  allowEndUsers,
  asyncSafeHandler(async (req: Request, res: Response) => {
    const user = await handleAuth(req, res)
    if (!user) {
      return
    }
    if (!(await readJson(req, res))) {
      return
    }

    const { filename, uploadOptions } = req.body

    if (typeof filename !== 'string') {
      res.status(400).json({
        error: 'Missing or invalid field: filename',
      })
      return
    }

    const mimeType = parseMimeType(req.body.mimeType)
    if (mimeType.isErr()) {
      handleError(mimeType.error, res)
      return
    }

    const safeUploadOptions = z
      .union([uploadOptionsSchema, z.null()])
      .safeParse(uploadOptions)
    if (!safeUploadOptions.success) {
      res.status(400).json({
        error: 'Invalid upload options',
      })
      return
    }

    const customerReference = parseCustomerReference(
      req.headers[CUSTOMER_REFERENCE_HEADER],
    )
    if (customerReference.isErr()) {
      handleError(customerReference.error, res)
      return
    }

    const uploadResult = await handleInternalError(
      UploadsUseCases.createFileUpload(
        user,
        filename,
        mimeType.value,
        safeUploadOptions.data,
        null,
        null,
        customerReference.value,
      ),
      'Failed to create file upload',
    )

    if (uploadResult.isErr()) {
      logger.error('Failed to create file upload', {
        error: uploadResult.error,
      })
      handleError(uploadResult.error, res)
      return
    }

    res.status(200).json(uploadResult.value)
  }),
)

uploadController.post(
  '/folder',
  allowEndUsers,
  asyncSafeHandler(async (req: Request, res: Response) => {
    const user = await handleAuth(req, res)
    if (!user) {
      return
    }
    const {
      uploadFolderMaxEntries: maxEntries,
      uploadFolderMaxSubFolders: maxSubFolders,
    } = config.express
    if (
      !(await readJson(req, res, maxEntries * FOLDER_TREE_BYTES_PER_ENTRY))
    ) {
      return
    }
    const { fileTree, uploadOptions } = req.body
    const treeSize = checkFolderTreeSize(fileTree, {
      maxEntries,
      maxSubFolders,
    })
    if (treeSize.isErr()) {
      logger.warn('Folder upload refused: %s', treeSize.error.message)
      handleError(treeSize.error, res)
      return
    }
    const safeFileTree = FolderTreeFolderSchema.safeParse(fileTree)
    if (!safeFileTree.success) {
      logger.error('Invalid file tree', summarizeIssues(safeFileTree.error))
      res.status(400).json({
        error: 'Invalid file tree',
      })
      return
    }

    const safeUploadOptions = uploadOptionsSchema
      .nullable()
      .safeParse(uploadOptions)
    if (!safeUploadOptions.success) {
      logger.error(
        'Invalid upload options',
        summarizeIssues(safeUploadOptions.error),
      )
      res.status(400).json({
        error: 'Invalid upload options',
      })
      return
    }

    const customerReference = parseCustomerReference(
      req.headers[CUSTOMER_REFERENCE_HEADER],
    )
    if (customerReference.isErr()) {
      handleError(customerReference.error, res)
      return
    }

    const upload = await handleInternalError(
      UploadsUseCases.createFolderUpload(
        user,
        safeFileTree.data.name,
        safeFileTree.data,
        safeUploadOptions.data,
        customerReference.value,
      ),
      'Failed to create folder upload',
    )

    if (upload.isErr()) {
      logger.error('Failed to create folder upload', {
        error: upload.error,
      })
      handleError(upload.error, res)
      return
    }

    res.status(200).json(upload.value)
  }),
)

uploadController.post(
  '/folder/:uploadId/file',
  allowEndUsers,
  asyncSafeHandler(async (req: Request, res: Response) => {
    const user = await handleAuth(req, res)
    if (!user) {
      return
    }
    if (!(await readJson(req, res))) {
      return
    }

    const { uploadId } = req.params
    const { name, relativeId, uploadOptions } = req.body

    if (typeof name !== 'string') {
      logger.error('Invalid name', {
        name,
      })
      res.status(400).json({
        error: 'Missing or invalid field: name',
      })
      return
    }

    if (typeof relativeId !== 'string') {
      logger.error('Invalid relativeId', {
        relativeId,
      })
      res.status(400).json({
        error: 'Missing or invalid field: relativeId',
      })
      return
    }

    const mimeType = parseMimeType(req.body.mimeType)
    if (mimeType.isErr()) {
      handleError(mimeType.error, res)
      return
    }

    const safeUploadOptions = uploadOptionsSchema
      .nullable()
      .safeParse(uploadOptions)
    if (!safeUploadOptions.success) {
      logger.error(
        'Invalid upload options',
        summarizeIssues(safeUploadOptions.error),
      )
      res.status(400).json({
        error: 'Invalid upload options',
      })
      return
    }

    const customerReference = parseCustomerReference(
      req.headers[CUSTOMER_REFERENCE_HEADER],
    )
    if (customerReference.isErr()) {
      handleError(customerReference.error, res)
      return
    }

    const uploadResult = await handleInternalError(
      UploadsUseCases.createFileInFolder(
        user,
        uploadId,
        relativeId,
        name,
        mimeType.value,
        safeUploadOptions.data,
        customerReference.value,
      ),
      'Failed to create file in folder',
    )

    if (uploadResult.isErr()) {
      logger.error('Failed to create file in folder', {
        error: uploadResult.error,
      })
      handleError(uploadResult.error, res)
      return
    }

    res.status(200).json(uploadResult.value)
  }),
)

uploadController.post(
  '/file/:uploadId/chunk',
  allowEndUsers,
  asyncSafeHandler(async (req: Request, res: Response) => {
    // Credentials are checked before the body is read.
    const user = await handleAuth(req, res)
    if (!user) {
      return
    }
    if (!(await parseChunk(req, res))) {
      return
    }

    const { uploadId } = req.params
    const chunk = req.file?.buffer
    let { index } = req.body ?? {} // unset when the body is not multipart

    if (!chunk) {
      logger.error('Missing chunk', {
        uploadId,
      })
      res.status(400).json({
        error: 'Missing chunk: expected formData entry in field `file`',
      })
      return
    }

    index = parseInt(index)
    // A negative index reads as an already-processed part, which uploadChunk
    // skips, so it would be answered 200 without being stored.
    if (isNaN(index) || index < 0) {
      logger.error('Invalid index', {
        index,
      })
      res.status(400).json({
        error: 'Invalid index',
      })
      return
    }

    const uploadChunkResult = await handleInternalError(
      UploadsUseCases.uploadChunk(user, uploadId, index, chunk, {
        answerCompleted: true,
      }),
      'Failed to upload chunk',
    )
    if (uploadChunkResult.isErr()) {
      logger.error('Failed to upload chunk', {
        error: uploadChunkResult.error,
      })
      handleError(uploadChunkResult.error, res)
      return
    }

    res.status(200).json({
      message: 'Chunk uploaded',
    })
  }),
)

uploadController.post(
  '/:uploadId/complete',
  allowEndUsers,
  asyncSafeHandler(async (req: Request, res: Response) => {
    const user = await handleAuth(req, res)
    if (!user) {
      return
    }
    const { uploadId } = req.params

    const completeResult = await handleInternalError(
      UploadsUseCases.completeUpload(user, uploadId, {
        answerCompleted: true,
      }),
      'Failed to complete upload',
    )

    if (completeResult.isErr()) {
      handleError(completeResult.error, res)
      return
    }

    res.status(200).json({
      cid: completeResult.value,
    })
  }),
)

// What the server holds of an upload, so an interrupted client can resume it:
// the parts it has received, or its CID once it is complete (#999). Removed end
// users keep it, as it reads only their own upload. Unknown and other people's
// uploads are both 404.
uploadController.get(
  '/:uploadId',
  allowPartnerEndUsers({ removed: true }),
  asyncSafeHandler(async (req: Request, res: Response) => {
    const user = await handleAuth(req, res)
    if (!user) {
      return
    }

    const progressResult = await handleInternalError(
      UploadsUseCases.getUploadProgress(user, req.params.uploadId),
      'Failed to get upload',
    )
    if (progressResult.isErr()) {
      handleError(progressResult.error, res)
      return
    }

    res.status(200).json(progressResult.value)
  }),
)

// Aborts a pending file or folder upload and removes everything it stored.
// Removed partner end users keep access since it only frees their own space.
uploadController.delete(
  '/:uploadId',
  allowPartnerEndUsers({ removed: true }),
  asyncSafeHandler(async (req: Request, res: Response) => {
    const user = await handleAuth(req, res)
    if (!user) {
      return
    }

    const abortResult = await handleInternalErrorResult(
      UploadsUseCases.abortUpload(user, req.params.uploadId),
      'Failed to abort upload',
    )
    if (abortResult.isErr()) {
      handleError(abortResult.error, res)
      return
    }

    res.status(204).send()
  }),
)

export { uploadController }
