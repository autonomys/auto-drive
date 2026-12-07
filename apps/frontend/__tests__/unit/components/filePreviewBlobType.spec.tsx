/** @jest-environment jsdom */
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { render, waitFor } from '@testing-library/react';
import { FilePreview as DesignSystemFilePreview } from '@autonomys/auto-design-system';
import type { OffchainMetadata } from '@autonomys/auto-dag-data';
import { FilePreview } from '../../../src/components/molecules/FilePreview';
import { previewBlobType } from '../../../src/components/molecules/FilePreview/decode';

let mockDetectedType = 'application/octet-stream';
const mockNetwork = { id: 'mainnet' };
const mockApi = {
  downloadObject: async () =>
    (async function* () {
      yield Buffer.from('stored bytes');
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

const BINARY = 'application/octet-stream';
const SVG = 'image/svg+xml';

const file = (
  name?: string,
  mimeType?: string,
  uploadOptions?: OffchainMetadata['uploadOptions'],
): OffchainMetadata => ({
  type: 'file',
  dataCid: 'cid',
  name,
  mimeType,
  totalSize: 1n,
  totalChunks: 1,
  chunks: [],
  uploadOptions,
});

// jsdom's Blob has no text(), which the design system's JSON viewer calls.
const readableBlob = () =>
  Object.assign(new Blob(['{}']), { text: async () => '{}' });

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

type Viewer = 'pdf' | 'image' | 'media' | 'none';

const viewerIn = (container: HTMLElement): Viewer => {
  if (container.querySelector('embed')) return 'pdf';
  if (container.querySelector('img')) return 'image';
  if (container.querySelector('video, audio')) return 'media';
  return 'none';
};

const declaredType = (metadata: OffchainMetadata) =>
  ('mimeType' in metadata ? metadata.mimeType : undefined)?.toLowerCase() ?? '';
const extensionOf = (metadata: OffchainMetadata) =>
  metadata.name?.split('.').pop()?.toLowerCase() ?? '';

const typeShownBy: Record<
  Viewer,
  (metadata: OffchainMetadata, detected: string) => string
> = {
  pdf: () => 'application/pdf',
  image: (metadata, detected) => {
    if (detected.startsWith('image/')) return detected;
    return declaredType(metadata) === SVG || extensionOf(metadata) === 'svg'
      ? SVG
      : BINARY;
  },
  media: (_, detected) =>
    /^(video|audio)\//.test(detected) ? detected : BINARY,
  none: () => BINARY,
};

const NAMES = [
  ...['pdf', 'PDF', 'jpg', 'jpeg', 'png', 'gif', 'svg', 'webp', 'bmp', 'ico'],
  ...['mp4', 'webm', 'avi', 'mov', 'mkv', 'flv', 'wmv'],
  ...['mp3', 'wav', 'ogg', 'flac', 'm4a', 'aac'],
  ...['txt', 'html', 'json', 'bin'],
].map((extension) => `file.${extension}`);
const DECLARED_TYPES = [
  undefined,
  'application/pdf',
  'APPLICATION/PDF',
  'image/png',
  SVG,
  'Image/SVG+XML',
  'video/mp4',
  'audio/mpeg',
  'text/plain',
  'application/json',
  BINARY,
];
const DETECTED_TYPES = [
  'application/pdf',
  'image/png',
  SVG,
  'video/webm',
  'audio/ogg',
  'text/html',
  BINARY,
];

describe('preview blob type', () => {
  it('matches the viewer the design system renders for the same metadata', () => {
    for (const name of [...NAMES, 'file', undefined]) {
      for (const mimeType of DECLARED_TYPES) {
        const metadata = file(name, mimeType);
        const { container, unmount } = render(
          <DesignSystemFilePreview
            metadata={metadata}
            network={'mainnet' as never}
            loading={false}
            file={readableBlob()}
            error={null}
            decryptionError={null}
            textContent={null}
            gatewayUrl={null}
            isFilePreview
            handleDecrypt={() => undefined}
          />,
        );
        const viewer = viewerIn(container);
        unmount();

        for (const detected of DETECTED_TYPES) {
          expect({
            name,
            mimeType,
            detected,
            type: previewBlobType(metadata, detected),
          }).toEqual({
            name,
            mimeType,
            detected,
            type: typeShownBy[viewer](metadata, detected),
          });
        }
      }
    }
  });

  it.each(['image/svg+xml', 'text/html', BINARY, 'application/pdf'])(
    'hands the PDF viewer a PDF-typed blob when the bytes are detected as %s',
    async (detected) => {
      mockDetectedType = detected;
      const { container } = render(
        <FilePreview
          metadata={file('report.pdf', 'application/pdf', {
            compression: { algorithm: 'ZLIB' },
          } as OffchainMetadata['uploadOptions'])}
        />,
      );

      const embed = await waitFor(() => {
        const element = container.querySelector('embed');
        if (!element) throw new Error('PDF viewer not rendered yet');
        return element;
      });
      const src = embed.getAttribute('src') ?? '';

      expect(blobsByUrl.get(src)?.type).toBe('application/pdf');
      expect(
        container.querySelector('a[target="_blank"]')?.getAttribute('href'),
      ).toBe(src);
    },
  );
});
