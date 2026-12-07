import { describe, expect, it } from '@jest/globals';
import type { OffchainMetadata } from '@autonomys/auto-dag-data';
import { previewBlobType } from '../../../src/components/molecules/FilePreview/decode';

const file = (name?: string, mimeType?: string): OffchainMetadata => ({
  type: 'file',
  dataCid: 'cid',
  name,
  mimeType,
  totalSize: 1n,
  totalChunks: 1,
  chunks: [],
});

const BINARY = 'application/octet-stream';
const DETECTED_TYPES = [
  'application/pdf',
  'image/png',
  'image/svg+xml',
  'video/webm',
  'audio/ogg',
  'text/html',
  BINARY,
  '',
];

describe('previewBlobType', () => {
  it.each([
    ['its extension', file('report.pdf')],
    ['an upper-case extension', file('REPORT.PDF')],
    ['its declared type', file('report', 'application/pdf')],
    ['an upper-case declared type', file('report', 'Application/PDF')],
  ])('types a file that is a PDF by %s as a PDF', (_, metadata) => {
    for (const detected of DETECTED_TYPES) {
      expect(previewBlobType(metadata, detected)).toBe('application/pdf');
    }
  });

  it.each([
    ['its extension', file('logo.svg')],
    ['its declared type', file('logo', 'image/svg+xml')],
    [
      'a declared type that outranks a PDF extension',
      file('a.pdf', 'image/png'),
    ],
    [
      'an extension that outranks a declared PDF',
      file('a.png', 'application/pdf'),
    ],
  ])('keeps only image types for an image by %s', (_, metadata) => {
    expect(previewBlobType(metadata, 'image/png')).toBe('image/png');
    expect(previewBlobType(metadata, 'image/svg+xml')).toBe('image/svg+xml');
    expect(previewBlobType(metadata, 'application/pdf')).toBe(BINARY);
    expect(previewBlobType(metadata, 'text/html')).toBe(BINARY);
    expect(previewBlobType(metadata, '')).toBe(BINARY);
  });

  it.each([
    ['a video extension', file('clip.mp4')],
    ['an audio extension', file('song.mp3')],
    ['a declared video type', file('clip', 'video/mp4')],
    ['a declared audio type', file('song', 'audio/mpeg')],
  ])('keeps only media types for a file with %s', (_, metadata) => {
    expect(previewBlobType(metadata, 'video/webm')).toBe('video/webm');
    expect(previewBlobType(metadata, 'audio/ogg')).toBe('audio/ogg');
    expect(previewBlobType(metadata, 'image/svg+xml')).toBe(BINARY);
    expect(previewBlobType(metadata, 'application/pdf')).toBe(BINARY);
    expect(previewBlobType(metadata, '')).toBe(BINARY);
  });

  it.each([
    ['text', file('notes.txt', 'text/plain')],
    ['markup', file('page.html', 'text/html')],
    ['JSON', file('data.json', 'application/json')],
    ['an unknown extension', file('archive.bin')],
    ['no name or declared type', file()],
  ])('gives %s a binary type whatever was detected', (_, metadata) => {
    for (const detected of DETECTED_TYPES) {
      expect(previewBlobType(metadata, detected)).toBe(BINARY);
    }
  });
});
