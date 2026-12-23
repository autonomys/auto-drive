import { validateHeaderValue } from 'node:http'
import { MIMEType } from 'node:util'

const MAX_MIME_TYPE_LENGTH = 255

const isHeaderValue = (value: string): boolean => {
  try {
    validateHeaderValue('Content-Type', value)
    return true
  } catch {
    return false
  }
}

const isMediaType = (value: string): boolean => {
  try {
    return new MIMEType(value).essence !== ''
  } catch {
    return false
  }
}

// The MIME type to store for an uploaded file: the one sent if it is a media
// type, otherwise none, so that the file is served with its name's type.
export const toStoredMimeType = (value: string | null): string | null =>
  value !== null &&
  value.length <= MAX_MIME_TYPE_LENGTH &&
  isHeaderValue(value) &&
  isMediaType(value)
    ? value
    : null

// The stored MIME type to serve a file with, or none if it can't be sent. Types
// stored before toStoredMimeType may be anything.
export const toServedMimeType = (
  value: string | undefined,
): string | undefined =>
  value !== undefined && isHeaderValue(value) ? value : undefined
