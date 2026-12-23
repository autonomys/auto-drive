import { afterEach, describe, expect, it, jest } from '@jest/globals'
import { OffchainMetadata } from '@autonomys/auto-dag-data'
import { ok } from 'neverthrow'
import { DownloadUseCase } from '../../../src/core/downloads/index.js'
import { ObjectUseCases } from '../../../src/core/objects/object.js'
import {
  toServedMimeType,
  toStoredMimeType,
} from '../../../src/shared/utils/mimeType.js'
import { createMockUser } from '../../utils/mocks.js'

const NOT_HEADER_VALUES = ['text/plain\n', 'text/plain\u0000', 'text/plāin']

describe('toStoredMimeType', () => {
  it.each([
    'text/plain',
    'image/svg+xml',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'application/x-custom',
    'TEXT/HTML',
    'text/html; charset=utf-8',
    'text/plain;',
    'video/mp4; codecs="avc1.42E01E, mp4a.40.2"',
  ])('keeps %j', (value) => {
    expect(toStoredMimeType(value)).toBe(value)
  })

  it.each([
    null,
    '',
    ' ',
    'jpg',
    'text/',
    '/plain',
    'text/plain, text/html',
    'text plain/x',
    'undefined',
    ...NOT_HEADER_VALUES,
  ])('stores none for %j', (value) => {
    expect(toStoredMimeType(value)).toBeNull()
  })

  it('keeps 255 characters and stores none for more', () => {
    const longest = `text/${'a'.repeat(250)}`
    expect(toStoredMimeType(longest)).toBe(longest)
    expect(toStoredMimeType(`${longest}a`)).toBeNull()
  })
})

describe('toServedMimeType', () => {
  it.each(['text/plain', 'text/plain; title="café"', 'jpg', ''])(
    'serves %j as stored',
    (value) => {
      expect(toServedMimeType(value)).toBe(value)
    },
  )

  it.each([undefined, ...NOT_HEADER_VALUES])('serves none for %j', (value) => {
    expect(toServedMimeType(value)).toBeUndefined()
  })
})

describe('download metadata', () => {
  afterEach(() => {
    jest.restoreAllMocks()
  })

  it.each([
    ['text/csv', 'text/csv'],
    [undefined, 'application/octet-stream'],
    ['text/plāin', 'application/octet-stream'],
  ])('describes a stored type of %j as %j', async (stored, served) => {
    const metadata: OffchainMetadata = {
      type: 'file',
      dataCid: 'cid',
      name: 'data.csv',
      mimeType: stored,
      totalSize: 1n,
      totalChunks: 1,
      chunks: [],
    }
    jest.spyOn(ObjectUseCases, 'getMetadata').mockResolvedValue(ok(metadata))
    jest
      .spyOn(ObjectUseCases, 'authorizeDownload')
      .mockResolvedValue(ok(undefined))

    const downloads = [
      await DownloadUseCase.downloadObjectByAnonymous('cid'),
      await DownloadUseCase.downloadObjectByUser(createMockUser(), 'cid'),
    ]

    expect(downloads.map((d) => d._unsafeUnwrap().metadata.mimeType)).toEqual([
      served,
      served,
    ])
  })
})
