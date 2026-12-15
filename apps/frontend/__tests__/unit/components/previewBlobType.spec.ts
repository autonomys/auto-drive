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
const SVG = 'image/svg+xml';
const DETECTED_TYPES = [
  'application/pdf',
  'image/png',
  SVG,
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
    ['its extension', file('photo.webp')],
    ['its declared type', file('photo', 'image/png')],
    [
      'a declared type that outranks a PDF extension',
      file('a.pdf', 'image/png'),
    ],
    [
      'an extension that outranks a declared PDF',
      file('a.png', 'application/pdf'),
    ],
    [
      'an extension that outranks a declared video type',
      file('poster.png', 'video/mp4'),
    ],
    [
      'a declared type that only begins like an SVG',
      file('logo', 'image/svg+xml-compressed'),
    ],
  ])('keeps only image types for a raster image by %s', (_, metadata) => {
    expect(previewBlobType(metadata, 'image/png')).toBe('image/png');
    expect(previewBlobType(metadata, 'image/svg+xml')).toBe('image/svg+xml');
    expect(previewBlobType(metadata, 'application/pdf')).toBe(BINARY);
    expect(previewBlobType(metadata, 'text/html')).toBe(BINARY);
    expect(previewBlobType(metadata, 'audio/wav')).toBe(BINARY);
    expect(previewBlobType(metadata, BINARY)).toBe(BINARY);
    expect(previewBlobType(metadata, '')).toBe(BINARY);
  });

  it.each([
    ['its extension', file('logo.svg')],
    ['an upper-case extension', file('LOGO.SVG')],
    ['its declared type', file('logo', 'image/svg+xml')],
    ['an upper-case declared type', file('logo', 'Image/SVG+XML')],
    [
      'a declared type with parameters',
      file('logo', 'image/svg+xml; charset=utf-8'),
    ],
    [
      'a declared type with spaced parameters',
      file('logo', 'Image/SVG+XML ;Charset=UTF-8'),
    ],
    [
      'its extension under a declared raster type',
      file('logo.svg', 'image/png'),
    ],
    ['its declared type under a raster extension', file('logo.png', SVG)],
  ])('types an image that is an SVG by %s', (_, metadata) => {
    expect(previewBlobType(metadata, 'image/png')).toBe('image/png');
    expect(previewBlobType(metadata, SVG)).toBe(SVG);
    for (const detected of ['application/pdf', 'text/html', BINARY, '']) {
      expect(previewBlobType(metadata, detected)).toBe(SVG);
    }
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
