'use client';

import {
  handleFileDownload,
  InvalidDecompressionError,
  DownloadProgressCallback,
  DownloadProgressInfo,
} from 'utils/file';
import { useNetwork } from 'contexts/network';
import { Api } from 'services/api';
import { getAuthSession } from '@/utils/auth';

export type { DownloadProgressInfo };

export interface DownloadOptions {
  password?: string;
  skipDecryption?: boolean;
  onProgress?: DownloadProgressCallback;
}

export interface DownloadApi {
  fetchFile: (cid: string, options?: DownloadOptions) => Promise<void>;
}

// StreamSaver's helper page, copied into public/streamsaver.
export const STREAMSAVER_MITM = '/streamsaver/mitm.html';

const loadStreamSaver = async () => {
  const streamSaver = await import('streamsaver');
  // StreamSaver reads its settings from its CommonJS exports, which a dynamic
  // import exposes as `default` (the namespace object is read-only).
  (streamSaver as unknown as { default: { mitm: string } }).default.mitm =
    STREAMSAVER_MITM;
  return streamSaver;
};

export const createDownloadService = (api: Api) => {
  const fetchFile = async (cid: string, options?: DownloadOptions) => {
    const { password, skipDecryption, onProgress } = options ?? {};
    return fetchFromApi(cid, password, skipDecryption, onProgress);
  };

  const LARGE_DOWNLOAD_LOGIN_MESSAGE =
    'Downloading large files require authorization, please login via gauth, wallet, github or discord';

  const isAnonymousTooLargeError = (e: unknown): boolean => {
    if (!(e instanceof Error)) return false;
    const msg = e.message.toLowerCase();
    return (
      msg.includes('downloading large files') ||
      msg.includes('file too large') ||
      msg.includes('payment required') ||
      msg.includes('402') ||
      msg.includes('download limit exceeded')
    );
  };

  const fetchFromApi = async (
    cid: string,
    password?: string,
    skipDecryption?: boolean,
    onProgress?: DownloadProgressCallback,
  ) => {
    const { metadata } = await api.fetchUploadedObjectMetadata(cid);
    const totalSize = Number(metadata.totalSize);

    const StreamSaver = await loadStreamSaver();

    const session = await getAuthSession().catch(() => null);
    const hasSession = !!session?.accessToken && !!session?.authProvider;

    // Track which authMode succeeded so we can reuse it on a decompression retry.
    let successfulAuthMode: 'anonymous' | 'session' = 'anonymous';
    let download: AsyncIterable<Buffer>;
    try {
      download = await api.downloadObject(metadata.dataCid, {
        password,
        skipDecryption,
        authMode: 'anonymous',
      });
    } catch (e) {
      // Option A: rely on backend logic — if anonymous is rejected (402),
      // retry with session; otherwise propagate the original error.
      if (!isAnonymousTooLargeError(e)) {
        throw e;
      }
      if (!hasSession) {
        throw new Error(LARGE_DOWNLOAD_LOGIN_MESSAGE);
      }

      download = await api.downloadObject(metadata.dataCid, {
        password,
        skipDecryption,
        authMode: 'session',
      });
      successfulAuthMode = 'session';
    }

    const fileName =
      metadata.type === 'file' ? metadata.name! : `${metadata.name!}.zip`;
    const downloadFileName = skipDecryption
      ? `${fileName}.encrypted`
      : fileName;

    // Create a writable stream using StreamSaver
    const fileStream = StreamSaver.createWriteStream(downloadFileName, {
      size: totalSize,
    });
    const writer = fileStream.getWriter();
    writer.write(Buffer.alloc(0));

    try {
      await handleFileDownload(download, writer, {
        totalSize,
        onProgress,
      });
    } catch (e) {
      // If decompression failed before writing any bytes, the file's stored
      // bytes are not actually compressed despite the metadata claiming so.
      // Re-download as raw bytes (skipDecryption=true bypasses SDK
      // decompression) and save with the original filename.
      const isEncrypted =
        !!password || !!metadata.uploadOptions?.encryption;
      if (
        e instanceof InvalidDecompressionError &&
        !skipDecryption &&
        !isEncrypted
      ) {
        const rawDownload = await api.downloadObject(metadata.dataCid, {
          password: undefined,
          skipDecryption: true,
          authMode: successfulAuthMode,
        });
        const rawFileStream = StreamSaver.createWriteStream(fileName, {
          size: totalSize,
        });
        const rawWriter = rawFileStream.getWriter();
        rawWriter.write(Buffer.alloc(0));
        await handleFileDownload(rawDownload, rawWriter, {
          totalSize,
          onProgress,
        });
        return;
      }
      throw e;
    }
  };

  return {
    fetchFile,
  };
};

export const useDownloadService = () => {
  const network = useNetwork();

  if (!network) {
    throw new Error('Network not found');
  }

  return createDownloadService(network.api);
};
