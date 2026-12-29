import { config } from '../../config.js'
import { MAX_FOLDER_DEPTH } from '../../core/uploads/folderTree.js'
import { autoDriveServers } from './servers.js'

const customerReferenceHeader = {
  name: 'X-Customer-Reference',
  in: 'header',
  required: false,
  description:
    'Your own reference for the customer this upload is for, shown in your usage reports. Up to 128 letters, digits, "-", "_", "." or ":". Use a pseudonymous ID, never personal data. A file in a folder upload takes the folder upload\'s reference: send the same value or none. Ignored for a partner end user, whose uploads always carry the reference they were enrolled with.',
  schema: { type: 'string', pattern: '^[A-Za-z0-9._:-]{1,128}$' },
}

export const uploads = {
  paths: {
    '/uploads/file': {
      post: {
        summary: 'Uploads - Upload a file',
        tags: ['Auto Drive API'],
        servers: autoDriveServers,
        parameters: [customerReferenceHeader],
        requestBody: {
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  filename: { type: 'string' },
                  mimeType: {
                    type: 'string',
                    description:
                      'The MIME type of the file. Leave it out, or send null or false, when it is unknown. A string that is not a media type, or is longer than 255 characters, is stored as unknown. If the same file was uploaded before, it keeps the type it has.',
                  },
                  uploadOptions: {
                    $ref: '#/components/schemas/UploadOptions',
                  },
                },
                required: ['filename'],
              },
            },
          },
        },
        responses: {
          '200': {
            description: 'File uploaded successfully',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    id: { type: 'string' },
                  },
                },
              },
            },
          },
          '400': {
            description: 'Invalid input',
          },
          '429': {
            description: `Too many pending uploads (default limit: ${config.uploads.maxPendingPerUser} per user, ${config.uploads.maxPendingPerEndUser} per partner end user). Finish or abort (DELETE /uploads/{uploadId}) an existing pending upload first.`,
          },
          '500': {
            description: 'Failed to create upload',
          },
        },
      },
    },
    '/uploads/folder': {
      post: {
        summary: 'Uploads - Create a new folder upload',
        description: `The file tree lists every file and sub-folder. A folder can have at most ${config.express.uploadFolderMaxEntries} files and sub-folders, of which at most ${config.express.uploadFolderMaxSubFolders} can be sub-folders, nested at most ${MAX_FOLDER_DEPTH} levels deep. Upload a larger folder in parts, or as one archive.`,
        tags: ['Auto Drive API'],
        servers: autoDriveServers,
        parameters: [customerReferenceHeader],
        requestBody: {
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  fileTree: { $ref: '#/components/schemas/FolderTree' },
                  uploadOptions: {
                    description:
                      'Not stored: a folder has no options of its own. Send them with each of its files.',
                    allOf: [{ $ref: '#/components/schemas/UploadOptions' }],
                  },
                },
                required: ['fileTree'],
              },
            },
          },
        },
        responses: {
          '200': {
            description: 'Folder created successfully',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    id: { type: 'string' },
                  },
                },
              },
            },
          },
          '400': {
            description:
              'Invalid input, or the folder has too many files or sub-folders or is nested too deep',
          },
          '402': {
            description:
              'No upload credits left, or the daily upload limit or the end user\'s upload quota is used up. A folder created before that can still be completed.',
          },
          '413': {
            description:
              'The request body is too large. It can hold 300 bytes for each file and sub-folder allowed.',
          },
          '429': {
            description: `Too many pending uploads (default limit: ${config.uploads.maxPendingPerUser} per user, ${config.uploads.maxPendingPerEndUser} per partner end user; files inside a folder upload count as part of their folder). Finish or abort (DELETE /uploads/{uploadId}) an existing pending upload first.`,
          },
          '500': {
            description: 'Failed to create upload',
          },
        },
      },
    },
    '/uploads/folder/{folderUploadId}/file': {
      post: {
        summary:
          'Uploads - Create a file in a folder provided by the folder upload id',
        tags: ['Auto Drive API'],
        servers: autoDriveServers,
        parameters: [
          {
            name: 'folderUploadId',
            in: 'path',
            required: true,
            schema: {
              type: 'string',
            },
          },
          customerReferenceHeader,
        ],
        requestBody: {
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  name: {
                    type: 'string',
                    description: 'The name of the file',
                  },
                  mimeType: {
                    type: 'string',
                    description:
                      'The MIME type of the file. Leave it out, or send null or false, when it is unknown. A string that is not a media type, or is longer than 255 characters, is stored as unknown. If the same file was uploaded before, it keeps the type it has.',
                  },
                  relativeId: {
                    type: 'string',
                    description:
                      'The id of the uploaded file within the file tree. Sending the same relativeId again returns the file upload already created for it, so a resumed folder upload does not create the file twice.',
                  },
                  uploadOptions: {
                    $ref: '#/components/schemas/UploadOptions',
                  },
                },
                required: ['name', 'relativeId'],
              },
            },
          },
        },
        responses: {
          '200': {
            description:
              'The file upload for this relativeId, created now or earlier',
          },
          '400': {
            description:
              'Invalid input, the folder upload is completed and no longer accepts files, or a file with a different name, MIME type or upload options was already created for this relativeId. Retrying the same request will not succeed.',
          },
          '403': {
            description: 'The upload belongs to someone else',
          },
          '404': {
            description:
              'No such upload, or a completed upload that belongs to someone else',
          },
          '409': {
            description:
              'The folder upload is being completed. Retry later: the file is answered if it was created, otherwise the folder upload no longer accepts files.',
          },
          '500': {
            description: 'Failed to create file in folder',
          },
        },
      },
    },
    '/uploads/file/{uploadId}/chunk': {
      post: {
        summary: 'Uploads - Upload a chunk of a file',
        tags: ['Auto Drive API'],
        servers: autoDriveServers,
        parameters: [
          {
            name: 'uploadId',
            in: 'path',
            required: true,
            schema: {
              type: 'string',
            },
          },
        ],
        requestBody: {
          content: {
            'multipart/form-data': {
              schema: {
                type: 'object',
                properties: {
                  file: {
                    type: 'string',
                    format: 'binary',
                  },
                  index: {
                    type: 'integer',
                    description:
                      'Zero-based part index. Parts are joined in index order, in whatever order they arrive. A part is never replaced: sending an index again with the same bytes is always safe and changes nothing, and sending it with different bytes is refused with 400. When resuming, keep the same part size so each index covers the same bytes as before.',
                  },
                },
                required: ['file', 'index'],
              },
            },
          },
        },
        responses: {
          '200': {
            description: 'Chunk uploaded successfully',
          },
          '400': {
            description:
              'Invalid input, different bytes for a part already stored at this index, or the upload is completed and no longer accepts parts',
          },
          '403': {
            description: 'The upload belongs to someone else',
          },
          '404': {
            description:
              'No such upload, or a completed upload that belongs to someone else',
          },
          '409': {
            description: 'The upload is being completed',
          },
          '500': {
            description: 'Failed to upload chunk',
          },
        },
      },
    },
    '/uploads/{uploadId}/complete': {
      post: {
        summary:
          'Uploads - Complete the upload returning the file or folder CID',
        tags: ['Auto Drive API'],
        servers: autoDriveServers,
        parameters: [
          {
            name: 'uploadId',
            in: 'path',
            required: true,
            schema: {
              type: 'string',
            },
          },
        ],
        responses: {
          '200': {
            description:
              'Upload completed successfully. Completing an upload that is already completed returns the same CID, for 30 days after it completed. A failed upload answers 400 instead.',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: { cid: { type: 'string' } },
                },
              },
            },
          },
          '400': {
            description:
              'The upload cannot be completed: parts are missing, its parts changed since an earlier attempt, a file of a folder upload is not completed or was never created, or the upload failed',
          },
          '402': {
            description:
              'Not enough upload credits. Top up and complete the upload again: the parts already sent are kept.',
          },
          '403': {
            description: 'The upload belongs to someone else',
          },
          '404': {
            description:
              'No such upload, which includes an aborted upload, or a completed upload that belongs to someone else',
          },
          '409': {
            description:
              'Another request is completing this upload. Retry later: once it finishes, completing again returns the CID.',
          },
          '500': {
            description: 'Failed to complete upload',
          },
        },
      },
    },
    '/uploads/{uploadId}': {
      get: {
        summary: 'Uploads - Get the progress of an upload',
        description: `Use this to resume an interrupted upload. Keep the upload id, send only the parts missing from receivedChunks with the same part size as before, then complete the upload. A resumed upload must send the same bytes as the first attempt: an encrypted upload can only be resumed from the same ciphertext, because encrypting again produces different bytes. For a folder upload, create each file again with the same relativeId, name, MIME type and upload options (the same file upload is returned) and resume it. Pending uploads with no activity (creation or part received) for ${Math.round(config.uploads.pendingExpiryMs / (24 * 60 * 60 * 1000))} days are expired and removed. A completed upload is answered for ${Math.round(config.uploads.completedRetentionMs / (24 * 60 * 60 * 1000))} days after it completed. After either period it answers 404 like an unknown upload: if you may have completed it, look for the file in your own files (GET /objects/roots, matching on the name) before uploading it again; otherwise start a new upload.`,
        tags: ['Auto Drive API'],
        servers: autoDriveServers,
        parameters: [
          {
            name: 'uploadId',
            in: 'path',
            required: true,
            schema: {
              type: 'string',
            },
          },
        ],
        responses: {
          '200': {
            description: 'The upload and what has been received so far',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/UploadProgress' },
              },
            },
          },
          '404': {
            description: 'No such upload, or it belongs to someone else',
          },
          '500': {
            description: 'Failed to get the upload',
          },
        },
      },
      delete: {
        summary: 'Uploads - Abort a pending upload',
        description:
          'Removes a pending file or folder upload along with any parts, processing state and blockstore entries stored for it, freeing a slot against the per-user pending upload limit. Removed partner end users may still call this to free their own pending uploads. After an upload is aborted or expired, GET /uploads/{uploadId} and the other upload routes answer 404, telling the client to start a new upload.',
        tags: ['Auto Drive API'],
        servers: autoDriveServers,
        parameters: [
          {
            name: 'uploadId',
            in: 'path',
            required: true,
            schema: {
              type: 'string',
            },
          },
        ],
        responses: {
          '204': {
            description: 'Pending upload aborted',
          },
          '400': {
            description:
              'The upload is a file inside a folder upload; abort the folder upload instead',
          },
          '403': {
            description: 'The upload belongs to someone else',
          },
          '404': {
            description:
              'No such upload, or the upload is already completing, migrating or completed',
          },
          '500': {
            description: 'Failed to abort the upload',
          },
        },
      },
    },
  },
  components: {
    schemas: {
      UploadProgress: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          type: { type: 'string', enum: ['file', 'folder'] },
          status: {
            type: 'string',
            enum: ['pending', 'completing', 'migrating', 'failed', 'completed'],
            description:
              'pending: accepting parts or files. completing: completion is running. migrating: completed and the CID is known; the upload is being moved into storage. completed: finished (answered for 30 days). A file in a folder upload stays migrating once it is done, until the folder upload is completed. failed: completed, but moving it into storage failed; it is not retried. Only a pending upload accepts parts or files.',
          },
          name: { type: 'string' },
          createdAt: { type: 'string', format: 'date-time' },
          cid: {
            type: 'string',
            nullable: true,
            description:
              'Set once the upload is completed: migrating, completed or failed',
          },
          receivedChunks: {
            type: 'array',
            items: { type: 'integer' },
            description:
              'File uploads, until completed: the part indexes received, in order',
          },
          uploadedBytes: {
            type: 'integer',
            description: 'File uploads, until completed: total bytes received',
          },
          children: {
            type: 'array',
            description:
              'Folder uploads, until completed: the file uploads created so far',
            items: {
              type: 'object',
              properties: {
                relativeId: { type: 'string' },
                id: { type: 'string' },
                status: { type: 'string' },
              },
            },
          },
        },
      },
      FolderTreeFolder: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          type: { type: 'string', enum: ['folder', 'file'] },
          children: {
            $ref: '#/components/schemas/FolderTree',
          },
        },
      },
      FolderTreeFile: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          type: { type: 'string', enum: ['file'] },
          id: { type: 'string' },
        },
      },
      FolderTree: {
        oneOf: [
          { $ref: '#/components/schemas/FolderTreeFolder' },
          { $ref: '#/components/schemas/FolderTreeFile' },
        ],
      },
    },
  },
}
