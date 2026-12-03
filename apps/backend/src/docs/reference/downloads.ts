import { downloadServers } from './servers.js'

export const downloads = {
  paths: {
    '/downloads/async/{cid}': {
      post: {
        summary: 'Downloads - Create async download for an object by CID',
        description:
          'If the caller already has a pending or downloading async download for this CID, that download is returned and no new one is created.',
        tags: ['Auto Drive Download Gateway'],
        servers: downloadServers,
        parameters: [
          {
            name: 'cid',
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
              'The new async download, or the one already in progress',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  $ref: '#/components/schemas/AsyncDownload',
                },
              },
            },
          },
        },
      },
    },
    '/downloads/async/{downloadId}/dismiss': {
      post: {
        summary: 'Downloads - Dismiss an async download',
        tags: ['Auto Drive Download Gateway'],
        servers: downloadServers,
        parameters: [
          {
            name: 'downloadId',
            in: 'path',
            required: true,
          },
        ],
        responses: {
          '200': {
            description: 'Successfully dismissed async download',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  $ref: '#/components/schemas/AsyncDownload',
                },
              },
            },
          },
        },
      },
    },
    '/downloads/{cid}': {
      get: {
        summary: 'Downloads - Download an object by CID',
        tags: ['Auto Drive Download Gateway'],
        servers: downloadServers,
        parameters: [
          {
            name: 'cid',
            in: 'path',
            required: true,
            schema: {
              type: 'string',
            },
          },
        ],
        responses: {
          '200': {
            description: 'Successfully retrieved object for download',
            content: {
              'application/octet-stream': {
                schema: {
                  type: 'string',
                  format: 'binary',
                },
              },
            },
          },
          '404': {
            description: 'Metadata not found',
          },
          '429': {
            description:
              'A partner end user\'s download that would pass their download ceiling in 24 hours',
            headers: {
              'Retry-After': {
                description:
                  'Seconds until earlier downloads have left the 24 hours to make room for this one. Absent when the ceiling is smaller than the download.',
                schema: { type: 'integer' },
              },
            },
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    error: { type: 'string' },
                    retryAfterSeconds: {
                      type: 'integer',
                      description:
                        'The same as Retry-After, which browsers can\'t read cross-origin. Absent when Retry-After is.',
                    },
                  },
                },
              },
            },
          },
          '500': {
            description: 'Failed to retrieve data',
          },
        },
      },
    },
    '/downloads/async/{downloadId}': {
      get: {
        summary: 'Downloads - Get async download status',
        tags: ['Auto Drive Download Gateway'],
        servers: downloadServers,
        parameters: [
          {
            name: 'downloadId',
            in: 'path',
            required: true,
          },
        ],
        responses: {
          '200': {
            description: 'Successfully retrieved async download status',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  $ref: '#/components/schemas/AsyncDownload',
                },
              },
            },
          },
        },
      },
    },
    '/downloads/{cid}/status': {
      get: {
        summary: 'Downloads - Check whether an object is cached',
        description:
          'Reports whether the object is in the download gateway cache, in which case it can be served without retrieving it from the DSN. This endpoint does not require authentication.',
        tags: ['Auto Drive Download Gateway'],
        servers: downloadServers,
        security: [],
        parameters: [
          {
            name: 'cid',
            in: 'path',
            required: true,
            schema: {
              type: 'string',
            },
          },
        ],
        responses: {
          '200': {
            description: 'Cache status of the object',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  $ref: '#/components/schemas/DownloadStatus',
                },
              },
            },
          },
        },
      },
    },
    '/downloads/async/@me': {
      get: {
        summary: 'Downloads - Get all async downloads for the current user',
        tags: ['Auto Drive Download Gateway'],
        servers: downloadServers,
        responses: {
          '200': {
            description: 'Successfully retrieved all async downloads',
            content: {
              'application/json': {
                schema: {
                  type: 'array',
                  items: {
                    $ref: '#/components/schemas/AsyncDownload',
                  },
                },
              },
            },
          },
        },
      },
    },
  },
  components: {
    schemas: {
      AsyncDownload: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          oauthProvider: { type: 'string' },
          oauthUserId: { type: 'string' },
          cid: { type: 'string' },
          status: {
            type: 'string',
            enum: [
              'pending',
              'downloading',
              'completed',
              'failed',
              'dismissed',
            ],
          },
          errorMessage: { type: 'string', nullable: true },
          fileSize: { type: 'number', nullable: true },
          downloadedBytes: { type: 'string', nullable: true },
          createdAt: { type: 'string', format: 'date-time' },
          updatedAt: { type: 'string', format: 'date-time' },
        },
      },
      DownloadStatus: {
        type: 'object',
        properties: {
          status: {
            type: 'string',
            enum: ['cached', 'not-cached'],
          },
        },
      },
    },
  },
}
