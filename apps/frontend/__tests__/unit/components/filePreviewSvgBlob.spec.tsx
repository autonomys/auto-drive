/** @jest-environment jsdom */
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { render, waitFor } from '@testing-library/react';
import type { OffchainMetadata } from '@autonomys/auto-dag-data';
import { FilePreview } from '../../../src/components/molecules/FilePreview';
import { MAX_SANITIZED_SVG_BYTES } from '../../../src/components/molecules/FilePreview/decode';
import { sanitizeSVG } from '../../../src/utils/sanitizeSVG';

let mockDetectedType = 'application/octet-stream';
let mockStoredBytes = Buffer.alloc(0);
const mockNetwork = { id: 'mainnet' };
const mockApi = {
  downloadObject: async () =>
    (async function* () {
      yield mockStoredBytes;
    })(),
};

jest.mock('@autonomys/auto-dag-data', () => ({
  canDisplayDirectly: () => true,
  needsContentParsing: () => false,
  detectFileType: async () => mockDetectedType,
}));
jest.mock('@autonomys/auto-utils', () => ({
  NetworkId: { MAINNET: 'mainnet' },
}));
jest.mock('../../../src/contexts/network', () => ({
  useNetwork: () => ({ network: mockNetwork, api: mockApi }),
}));

const SVG = 'image/svg+xml';
const BINARY = 'application/octet-stream';
const XMLNS = 'xmlns="http://www.w3.org/2000/svg"';
const SVG_WITH_SCRIPT = `<svg ${XMLNS} onload="window.ran = true"><script>window.ran = true</script><rect width="4" height="4"/></svg>`;
const WEBP = Buffer.from(
  'UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==',
  'base64',
);
const JPEG_APP13 = Buffer.from([
  0xff, 0xd8, 0xff, 0xed, 0x00, 0x02, 0xff, 0xd9,
]);

const compressedFile = (name: string, mimeType?: string): OffchainMetadata => ({
  type: 'file',
  dataCid: 'cid',
  name,
  mimeType,
  totalSize: 1n,
  totalChunks: 1,
  chunks: [],
  uploadOptions: {
    compression: { algorithm: 'ZLIB' },
  } as OffchainMetadata['uploadOptions'],
});

const blobsByUrl = new Map<string, Blob>();

beforeEach(() => {
  blobsByUrl.clear();
  Object.defineProperty(URL, 'createObjectURL', {
    configurable: true,
    writable: true,
    value: (blob: Blob) => {
      const url = `blob:test/${blobsByUrl.size}`;
      blobsByUrl.set(url, blob);
      return url;
    },
  });
});

// jsdom's Blob has neither text() nor arrayBuffer().
const read = <T extends string | ArrayBuffer>(
  blob: Blob,
  method: 'readAsText' | 'readAsArrayBuffer',
): Promise<T> =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as T);
    reader.onerror = () => reject(reader.error);
    reader[method](blob);
  });

const imageBlob = async (
  metadata: OffchainMetadata,
  detectedType: string,
  storedBytes: Buffer,
): Promise<Blob> => {
  mockDetectedType = detectedType;
  mockStoredBytes = storedBytes;
  const { container } = render(<FilePreview metadata={metadata} />);
  // Sanitising an SVG at the size cap takes about 0.5 s locally and more than
  // waitFor's default 1 s on a slow CI runner. Keep under Jest's 5 s timeout.
  const image = await waitFor(
    () => {
      const element = container.querySelector('img');
      if (!element) throw new Error('image viewer not rendered yet');
      return element;
    },
    { timeout: 4000 },
  );
  const blob = blobsByUrl.get(image.getAttribute('src') ?? '');
  if (!blob) throw new Error('image viewer shows no blob');
  return blob;
};

const svgOfSize = (bytes: number): Buffer => {
  const open = `<svg ${XMLNS}><script>window.ran = true</script><desc>`;
  const close = '</desc></svg>';
  return Buffer.from(
    open + 'a'.repeat(bytes - open.length - close.length) + close,
  );
};

describe('preview blob of an SVG image', () => {
  it.each([
    ['an SVG name', compressedFile('drawing.svg', SVG)],
    ['a raster image name', compressedFile('photo.png', 'image/png')],
  ])(
    'is built from the sanitised text for a compressed file with %s',
    async (_, metadata) => {
      const blob = await imageBlob(metadata, SVG, Buffer.from(SVG_WITH_SCRIPT));
      const text = await read<string>(blob, 'readAsText');

      expect(blob.type).toBe(SVG);
      expect(text).toBe(sanitizeSVG(SVG_WITH_SCRIPT));
      expect(text).toBe(`<svg ${XMLNS}><rect width="4" height="4"/></svg>`);
    },
  );

  it.each([
    ['named SVG', compressedFile('drawing.svg')],
    ['declared SVG', compressedFile('drawing', SVG)],
  ])(
    'is built from the sanitised text for a compressed file %s whose bytes are not detected as an image',
    async (_, metadata) => {
      const stored = Buffer.from(`\n  ${SVG_WITH_SCRIPT}`);
      const blob = await imageBlob(metadata, BINARY, stored);
      const text = await read<string>(blob, 'readAsText');

      expect(blob.type).toBe(SVG);
      expect(text).not.toContain('<script');
      expect(text).toBe(`<svg ${XMLNS}><rect width="4" height="4"/></svg>`);
    },
  );

  it.each([
    ['a byte order mark', '\uFEFF'],
    ['a comment', '<!-- drawing -->\n'],
    [
      'a document type declaration',
      '<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">\n',
    ],
  ])(
    'is built from the sanitised text for a compressed SVG that opens with %s',
    async (_, prefix) => {
      const stored = Buffer.from(prefix + SVG_WITH_SCRIPT);
      const blob = await imageBlob(
        compressedFile('drawing.svg'),
        BINARY,
        stored,
      );

      expect(blob.type).toBe(SVG);
      expect(await read<string>(blob, 'readAsText')).toBe(
        `<svg ${XMLNS}><rect width="4" height="4"/></svg>`,
      );
    },
  );

  it('is still sanitised at the size cap', async () => {
    const stored = svgOfSize(MAX_SANITIZED_SVG_BYTES);
    const blob = await imageBlob(
      compressedFile('drawing.svg', SVG),
      SVG,
      stored,
    );

    expect(stored.length).toBe(MAX_SANITIZED_SVG_BYTES);
    expect(blob.type).toBe(SVG);
    expect(await read<string>(blob, 'readAsText')).not.toContain('<script');
  });

  it('is typed as binary and left unchanged above the size cap', async () => {
    const stored = svgOfSize(MAX_SANITIZED_SVG_BYTES + 1);
    const blob = await imageBlob(
      compressedFile('drawing.svg', SVG),
      SVG,
      stored,
    );

    expect(blob.type).toBe(BINARY);
    expect(blob.size).toBe(stored.length);
  });

  it('is typed as binary above the size cap when only its name says SVG', async () => {
    const stored = svgOfSize(MAX_SANITIZED_SVG_BYTES + 1);
    const blob = await imageBlob(compressedFile('drawing.svg'), BINARY, stored);

    expect(blob.type).toBe(BINARY);
    expect(blob.size).toBe(stored.length);
  });
});

describe('preview blob of a raster image', () => {
  it.each([
    ['a WebP named SVG', compressedFile('logo.svg'), WEBP, 'audio/wav'],
    ['a WebP declared SVG', compressedFile('logo', SVG), WEBP, 'audio/wav'],
    ['a JPEG named SVG', compressedFile('logo.svg'), JPEG_APP13, BINARY],
  ])(
    'holds the stored bytes as binary for %s whose format is not detected as an image',
    async (_, metadata, stored, detected) => {
      const blob = await imageBlob(metadata, detected, stored);
      const bytes = await read<ArrayBuffer>(blob, 'readAsArrayBuffer');

      expect(blob.type).toBe(BINARY);
      expect(Buffer.from(bytes).equals(stored)).toBe(true);
    },
  );

  it('holds the stored bytes unchanged', async () => {
    const stored = Buffer.from([
      ...[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
      ...Buffer.from('<svg><script>not markup here</script></svg>'),
      ...[0x00, 0xff, 0xc2, 0xa0],
    ]);
    const blob = await imageBlob(
      compressedFile('photo.png', 'image/png'),
      'image/png',
      stored,
    );
    const bytes = await read<ArrayBuffer>(blob, 'readAsArrayBuffer');

    expect(blob.type).toBe('image/png');
    expect(Buffer.from(bytes).equals(stored)).toBe(true);
  });
});
