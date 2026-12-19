/** @jest-environment jsdom */
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { Buffer } from 'buffer';

const mockStreamSaver = {
  createWriteStream: jest.fn(() => ({
    getWriter: () => ({ write: jest.fn() }),
  })),
};
jest.mock('streamsaver', () => mockStreamSaver);
jest.mock('utils/file', () => ({
  handleFileDownload: jest.fn(async () => undefined),
  InvalidDecompressionError: class extends Error {},
}));
jest.mock('contexts/network', () => ({ useNetwork: jest.fn() }));
jest.mock('@/utils/auth', () => ({
  getAuthSession: jest.fn(async () => null),
}));

import { createDownloadService } from '../../../src/services/download';

const api = {
  fetchUploadedObjectMetadata: jest.fn(async () => ({
    metadata: {
      dataCid: 'data-cid',
      name: 'secret.txt',
      type: 'file',
      totalSize: '5',
      uploadOptions: { encryption: { algorithm: 'AES_256_GCM' } },
    },
  })),
  downloadObject: jest.fn(async () =>
    (async function* () {
      yield Buffer.from('plain');
    })(),
  ),
};

// jsdom has neither.
Object.assign(globalThis, { Buffer });
const openDatabase = jest.fn(() => {
  throw new Error('IndexedDB is not used for downloads');
});
Object.defineProperty(globalThis, 'indexedDB', {
  value: { open: openDatabase },
  configurable: true,
});

describe('download service', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('fetches every download from the API with the password given', async () => {
    const { fetchFile } = createDownloadService(api as never);

    await fetchFile('cid', { password: 'secret' });
    await fetchFile('cid', { password: 'secret' });
    await fetchFile('cid');

    expect(api.downloadObject.mock.calls).toEqual([
      ['data-cid', expect.objectContaining({ password: 'secret' })],
      ['data-cid', expect.objectContaining({ password: 'secret' })],
      ['data-cid', expect.objectContaining({ password: undefined })],
    ]);
    expect(openDatabase).not.toHaveBeenCalled();
  });
});
