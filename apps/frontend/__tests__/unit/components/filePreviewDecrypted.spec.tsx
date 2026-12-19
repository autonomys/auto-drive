/** @jest-environment jsdom */
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { deflateSync, inflateSync as mockInflateSync } from 'zlib';
import type { OffchainMetadata } from '@autonomys/auto-dag-data';
import { FilePreview } from '../../../src/components/molecules/FilePreview';

const mockPassword = 'correct password';
const PROMPT = 'No preview due to the file being encrypted.';
const mockSealPrefix = Buffer.from('sealed:');
let mockDetectedType = 'application/octet-stream';
let mockBeforeDetect = async () => {};
let mockInflateTo: number | null = null;

const mockStoredBytes = new Map<string, Buffer>();
const mockNetwork = { id: 'mainnet' };
type DownloadObject = (
  cid: string,
  options?: { signal?: AbortSignal },
) => Promise<AsyncIterable<Buffer>>;
const mockApi = {
  downloadObject: jest.fn<DownloadObject>(async (cid) =>
    (async function* () {
      yield mockStoredBytes.get(cid) ?? Buffer.alloc(0);
    })(),
  ),
};

const mockCollect = async (input: AsyncIterable<Buffer>) => {
  const chunks: Buffer[] = [];
  for await (const chunk of input) chunks.push(chunk);
  return Buffer.concat(chunks);
};

jest.mock('@autonomys/auto-dag-data', () => ({
  canDisplayDirectly: (metadata: {
    mimeType?: string;
    uploadOptions?: { encryption?: unknown };
  }) =>
    !metadata.uploadOptions?.encryption &&
    /^((image|video|audio)\/|application\/pdf$)/.test(metadata.mimeType ?? ''),
  needsContentParsing: ({ name }: { name?: string }) =>
    /\.(txt|json)$/.test(name ?? ''),
  detectFileType: async () => {
    await mockBeforeDetect();
    return mockDetectedType;
  },
  decryptFile: (input: AsyncIterable<Buffer>, password: string) =>
    (async function* () {
      const sealed = await mockCollect(input);
      const prefix = sealed.subarray(0, mockSealPrefix.length);
      if (password !== mockPassword || !prefix.equals(mockSealPrefix)) {
        throw new Error('Unsupported state or unable to authenticate data');
      }
      yield sealed.subarray(mockSealPrefix.length);
    })(),
  decompressFile: (input: AsyncIterable<Buffer>) =>
    (async function* () {
      const inflated = mockInflateSync(await mockCollect(input));
      yield mockInflateTo === null ? inflated : Buffer.alloc(mockInflateTo);
    })(),
}));
jest.mock('@autonomys/auto-utils', () => ({
  NetworkId: { MAINNET: 'mainnet' },
}));
jest.mock('../../../src/contexts/network', () => ({
  useNetwork: () => ({ network: mockNetwork, api: mockApi }),
}));

const encryptedFile = (
  cid: string,
  name: string,
  mimeType: string,
  plaintext: string,
): OffchainMetadata => {
  mockStoredBytes.set(
    cid,
    Buffer.concat([mockSealPrefix, deflateSync(Buffer.from(plaintext))]),
  );
  return {
    type: 'file',
    dataCid: cid,
    name,
    mimeType,
    totalSize: 1n,
    totalChunks: 1,
    chunks: [],
    uploadOptions: {
      compression: { algorithm: 'ZLIB', level: 9 },
      encryption: { algorithm: 'AES_256_GCM' },
    } as OffchainMetadata['uploadOptions'],
  };
};

const blobsByUrl = new Map<string, Blob>();

beforeEach(() => {
  mockDetectedType = 'application/octet-stream';
  mockBeforeDetect = async () => {};
  mockInflateTo = null;
  mockStoredBytes.clear();
  mockApi.downloadObject.mockClear();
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
  // jsdom's Blob has no text(), which the wrapper and the JSON viewer call.
  Object.defineProperty(Blob.prototype, 'text', {
    configurable: true,
    writable: true,
    value(this: Blob) {
      return new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result as string);
        reader.onerror = () => reject(reader.error);
        reader.readAsText(this);
      });
    },
  });
});

const submitPassword = async (button: string, password: string) => {
  fireEvent.click(await screen.findByRole('button', { name: button }));
  const input = await waitFor(() => {
    const element = document.querySelector('input[type="password"]');
    if (!element) throw new Error('password dialog not open yet');
    return element;
  });
  fireEvent.change(input, { target: { value: password } });
  fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));
};

const waitForElement = (container: HTMLElement, selector: string) =>
  waitFor(() => {
    const element = container.querySelector(selector);
    if (!element) throw new Error(`${selector} not rendered yet`);
    return element;
  });

const contentBehind = async (element: Element) => {
  const blob = blobsByUrl.get(element.getAttribute('src') ?? '');
  if (!blob) throw new Error('viewer source is not a preview blob');
  return blob.text();
};

describe('encrypted file preview', () => {
  it.each([
    ['an image', 'photo.png', 'image/png', 'img'],
    ['a PDF', 'report.pdf', 'application/pdf', 'embed'],
    ['a video', 'clip.mp4', 'video/mp4', 'video source'],
    ['an audio file', 'song.mp3', 'audio/mpeg', 'audio source'],
  ])(
    'shows %s decrypted after the correct password',
    async (_, name, mimeType, selector) => {
      const plaintext = `${name} plaintext`;
      const { container } = render(
        <FilePreview
          metadata={encryptedFile('cid', name, mimeType, plaintext)}
        />,
      );
      expect(await screen.findByText(PROMPT)).toBeTruthy();

      await submitPassword('Decrypt File', mockPassword);

      const viewer = await waitForElement(container, selector);
      expect(await contentBehind(viewer)).toBe(plaintext);
      expect(screen.queryByText(PROMPT)).toBeNull();
    },
  );

  it.each([
    'image/svg+xml',
    'text/html',
    'application/octet-stream',
    'application/pdf',
  ])(
    'hands the PDF viewer a PDF-typed blob when the decrypted bytes are detected as %s',
    async (detected) => {
      mockDetectedType = detected;
      const { container } = render(
        <FilePreview
          metadata={encryptedFile(
            'cid',
            'report.pdf',
            'application/pdf',
            'report.pdf plaintext',
          )}
        />,
      );

      await submitPassword('Decrypt File', mockPassword);

      const embed = await waitForElement(container, 'embed');
      const blob = blobsByUrl.get(embed.getAttribute('src') ?? '');
      expect(blob?.type).toBe('application/pdf');
      expect(await blob?.text()).toBe('report.pdf plaintext');
    },
  );

  it('shows a decrypted text file', async () => {
    const plaintext = 'notes.txt plaintext';
    const { container } = render(
      <FilePreview
        metadata={encryptedFile('cid', 'notes.txt', 'text/plain', plaintext)}
      />,
    );

    await submitPassword('Decrypt File', mockPassword);

    const code = await waitForElement(container, 'pre code');
    expect(code.textContent).toBe(plaintext);
    expect(screen.queryByText(PROMPT)).toBeNull();
  });

  it('shows a decrypted JSON file', async () => {
    const { container } = render(
      <FilePreview
        metadata={encryptedFile(
          'cid',
          'data.json',
          'application/json',
          '{"greeting":"decrypted value"}',
        )}
      />,
    );

    await submitPassword('Decrypt File', mockPassword);

    const json = await waitForElement(
      container,
      '[data-testid="testJsonDisplay"]',
    );
    await waitFor(() => expect(json.textContent).toContain('decrypted value'));
    expect(screen.queryByText(PROMPT)).toBeNull();
  });

  it('reports a wrong password and shows the file after a retry', async () => {
    const plaintext = 'report.pdf plaintext';
    const { container } = render(
      <FilePreview
        metadata={encryptedFile(
          'cid',
          'report.pdf',
          'application/pdf',
          plaintext,
        )}
      />,
    );

    await submitPassword('Decrypt File', 'wrong password');

    expect(
      await screen.findByText(/Invalid password or decryption failed/),
    ).toBeTruthy();
    expect(container.querySelector('embed')).toBeNull();

    await submitPassword('Try Again', mockPassword);

    const viewer = await waitForElement(container, 'embed');
    expect(await contentBehind(viewer)).toBe(plaintext);
    expect(screen.queryByText(/Invalid password/)).toBeNull();
  });

  it('asks for the password again when another file is selected', async () => {
    const first = encryptedFile(
      'cid-first',
      'first.pdf',
      'application/pdf',
      'first plaintext',
    );
    const second = encryptedFile(
      'cid-second',
      'second.pdf',
      'application/pdf',
      'second plaintext',
    );
    const { container, rerender } = render(<FilePreview metadata={first} />);
    await submitPassword('Decrypt File', mockPassword);
    await waitForElement(container, 'embed');

    rerender(<FilePreview metadata={second} />);

    expect(await screen.findByText(PROMPT)).toBeTruthy();
    expect(container.querySelector('embed')).toBeNull();
    expect(container.querySelector('a[href^="blob:"]')).toBeNull();

    await submitPassword('Decrypt File', mockPassword);

    const viewer = await waitForElement(container, 'embed');
    expect(await contentBehind(viewer)).toBe('second plaintext');
  });

  it('keeps the decrypted file when the same metadata arrives again', async () => {
    const metadata = encryptedFile(
      'cid',
      'report.pdf',
      'application/pdf',
      'report.pdf plaintext',
    );
    const { container, rerender } = render(<FilePreview metadata={metadata} />);
    await submitPassword('Decrypt File', mockPassword);
    const blobShown = (element: Element | null) =>
      blobsByUrl.get(element?.getAttribute('src') ?? '');
    const decrypted = blobShown(await waitForElement(container, 'embed'));

    rerender(<FilePreview metadata={{ ...metadata }} />);
    await act(async () => {});

    expect(decrypted).toBeDefined();
    expect(blobShown(container.querySelector('embed'))).toBe(decrypted);
    expect(screen.queryByText(PROMPT)).toBeNull();
    expect(screen.queryByText(/Invalid password/)).toBeNull();
    expect(mockApi.downloadObject).toHaveBeenCalledTimes(1);
  });

  it.each([
    [
      'over the preview size limit',
      { ...encryptedFile('cid', 'big.pdf', 'application/pdf', 'big') },
      { totalSize: BigInt(200 * 1024 * 1024) },
    ],
    [
      'of a type no viewer shows',
      encryptedFile('cid', 'archive.zip', 'application/zip', 'zip'),
      {},
    ],
  ])(
    'asks no password for an encrypted file %s',
    async (_, metadata, overrides) => {
      render(
        <FilePreview
          metadata={{ ...metadata, ...overrides } as OffchainMetadata}
        />,
      );

      expect(await screen.findByText('File is not previewable')).toBeTruthy();
      expect(screen.queryByText(PROMPT)).toBeNull();
      expect(screen.queryByRole('button', { name: 'Decrypt File' })).toBeNull();
      expect(mockApi.downloadObject).not.toHaveBeenCalled();
    },
  );

  it('reports a timeout instead of asking for the password again', async () => {
    jest.useFakeTimers();
    try {
      mockApi.downloadObject.mockImplementationOnce(async (_cid, options) =>
        (async function* () {
          await new Promise((_resolve, reject) =>
            options?.signal?.addEventListener('abort', () =>
              reject(new DOMException('Aborted', 'AbortError')),
            ),
          );
          yield Buffer.alloc(0);
        })(),
      );
      render(
        <FilePreview
          metadata={encryptedFile(
            'cid',
            'report.pdf',
            'application/pdf',
            'report.pdf plaintext',
          )}
        />,
      );

      await submitPassword('Decrypt File', mockPassword);
      await act(async () => {
        jest.advanceTimersByTime(15_000);
      });

      expect(await screen.findByText(/Preview timed out/)).toBeTruthy();
      expect(screen.queryByText(PROMPT)).toBeNull();
    } finally {
      jest.useRealTimers();
    }
  });

  it('asks for the password again when the metadata is refreshed mid decrypt', async () => {
    const metadata = encryptedFile(
      'cid',
      'report.pdf',
      'application/pdf',
      'report.pdf plaintext',
    );
    let detectStarted = () => {};
    const started = new Promise<void>((resolve) => (detectStarted = resolve));
    let releaseDetect = () => {};
    const released = new Promise<void>((resolve) => (releaseDetect = resolve));
    mockBeforeDetect = () => {
      detectStarted();
      return released;
    };
    const { container, rerender } = render(<FilePreview metadata={metadata} />);
    await submitPassword('Decrypt File', mockPassword);
    await act(async () => {
      await started;
    });

    rerender(<FilePreview metadata={{ ...metadata }} />);
    await act(async () => {
      releaseDetect();
      await released;
    });

    expect(await screen.findByText(PROMPT)).toBeTruthy();
    expect(screen.queryByText('File is not previewable')).toBeNull();

    mockBeforeDetect = async () => {};
    await submitPassword('Decrypt File', mockPassword);

    const viewer = await waitForElement(container, 'embed');
    expect(await contentBehind(viewer)).toBe('report.pdf plaintext');
  });

  it('offers no gateway link for an encrypted file', async () => {
    render(
      <FilePreview
        metadata={encryptedFile(
          'cid',
          'report.pdf',
          'application/pdf',
          'report.pdf plaintext',
        )}
      />,
    );

    await submitPassword('Decrypt File', 'wrong password');

    expect(
      await screen.findByText(/Invalid password or decryption failed/),
    ).toBeTruthy();
    expect(screen.queryByText('View on gateway')).toBeNull();
  });
});

describe('preview size limit', () => {
  const overLimit = 100 * 1024 * 1024 + 1;

  it('says an encrypted file is too large instead of asking for the password again', async () => {
    mockInflateTo = overLimit;
    render(
      <FilePreview
        metadata={encryptedFile('cid', 'notes.txt', 'text/plain', 'notes')}
      />,
    );

    await submitPassword('Decrypt File', mockPassword);

    expect(
      await screen.findByText(/File is too large to preview/),
    ).toBeTruthy();
    expect(screen.queryByText(PROMPT)).toBeNull();
  });

  it('shows no preview for a compressed file that inflates past the limit', async () => {
    mockInflateTo = overLimit;
    const metadata = encryptedFile('cid', 'notes.txt', 'text/plain', 'notes');
    mockStoredBytes.set('cid', deflateSync(Buffer.from('notes')));
    render(
      <FilePreview
        metadata={{
          ...metadata,
          uploadOptions: { compression: metadata.uploadOptions!.compression },
        }}
      />,
    );

    expect(await screen.findByText('File is not previewable')).toBeTruthy();
    expect(mockApi.downloadObject).toHaveBeenCalled();
    // No blob URL: nothing was handed to a viewer.
    expect(blobsByUrl.size).toBe(0);
  });
});
