import type { OffchainMetadata } from '@autonomys/auto-dag-data';
import type { Api } from '../../../services/api';
import { sanitizeSVG } from '../../../utils/sanitizeSVG';

// Marks a failure that originated specifically from the client-side decryption
// step (missing password, wrong password, corrupt ciphertext / failed auth
// tag). Callers use this to distinguish a genuine password problem from
// unrelated failures in the same pipeline — download/network errors, 404s,
// download-limit responses, timeouts, or post-decrypt decompression failures —
// which must NOT be reported to the user as "invalid password".
export class DecryptionError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message);
    this.name = 'DecryptionError';
    if (options?.cause !== undefined) {
      this.cause = options.cause;
    }
  }
}

export class PreviewTooLargeError extends Error {
  constructor() {
    super('File is too large to preview');
    this.name = 'PreviewTooLargeError';
  }
}

export const MAX_PREVIEW_BYTES = 100 * 1024 * 1024;

// Compressed input fed to the inflater per step. One step can expand it about
// a thousand times (deflate's limit), so this bounds how far past
// MAX_PREVIEW_BYTES the output gets before the size check sees it.
const INFLATE_CHUNK_SIZE = 4 * 1024;

const IMAGE_EXTENSIONS = [
  'jpg',
  'jpeg',
  'png',
  'gif',
  'svg',
  'webp',
  'bmp',
  'ico',
];
const MEDIA_EXTENSIONS = [
  'mp4',
  'webm',
  'avi',
  'mov',
  'mkv',
  'flv',
  'wmv',
  'mp3',
  'wav',
  'ogg',
  'flac',
  'm4a',
  'aac',
];
const BINARY_TYPE = 'application/octet-stream';
const SVG_TYPE = 'image/svg+xml';

export const MAX_SANITIZED_SVG_BYTES = 5 * 1024 * 1024;

// The type a preview blob carries is the one its viewer displays, so the
// checks below repeat, in the same order, how FilePreview in
// @autonomys/auto-design-system picks a viewer from the declared MIME type and
// the name's extension. The type detected from the bytes is kept only where
// that viewer can show it.
export const previewBlobType = (
  metadata: OffchainMetadata,
  detectedType: string,
): string => {
  const extension = metadata.name?.split('.').pop()?.toLowerCase() ?? '';
  const mimeType =
    'mimeType' in metadata ? (metadata.mimeType?.toLowerCase() ?? '') : '';

  if (mimeType.startsWith('image/') || IMAGE_EXTENSIONS.includes(extension)) {
    if (detectedType.startsWith('image/')) {
      return detectedType;
    }
    return mimeType.split(';')[0].trim() === SVG_TYPE || extension === 'svg'
      ? SVG_TYPE
      : BINARY_TYPE;
  }
  if (mimeType === 'application/pdf' || extension === 'pdf') {
    return 'application/pdf';
  }
  if (
    mimeType.startsWith('video/') ||
    mimeType.startsWith('audio/') ||
    MEDIA_EXTENSIONS.includes(extension)
  ) {
    return /^(video|audio)\//.test(detectedType) ? detectedType : BINARY_TYPE;
  }
  return BINARY_TYPE;
};

// An SVG is rebuilt from its sanitised text, and bytes that give no SVG, such
// as a raster image under an SVG name, are kept as binary. Sanitising runs on
// the main thread, so above the cap the file is typed as binary and not
// displayed.
export const previewBlob = (
  metadata: OffchainMetadata,
  bytes: ArrayBuffer,
  detectedType: string,
): Blob => {
  const type = previewBlobType(metadata, detectedType);
  if (type !== SVG_TYPE) {
    return new Blob([bytes], { type });
  }
  if (bytes.byteLength > MAX_SANITIZED_SVG_BYTES) {
    return new Blob([bytes], { type: BINARY_TYPE });
  }
  const sanitized = sanitizeSVG(new TextDecoder().decode(bytes));
  return sanitized
    ? new Blob([sanitized], { type })
    : new Blob([bytes], { type: BINARY_TYPE });
};

// Collect a download stream into a single contiguous byte array, bailing out
// promptly if the preview request has been superseded/aborted.
export const collectStream = async (
  iterable: AsyncIterable<Buffer>,
  signal: AbortSignal,
  maxBytes = Infinity,
): Promise<ArrayBuffer> => {
  const chunks: Uint8Array[] = [];
  let totalLength = 0;
  for await (const chunk of iterable) {
    if (signal.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }
    totalLength += chunk.length;
    if (totalLength > maxBytes) {
      throw new PreviewTooLargeError();
    }
    chunks.push(new Uint8Array(chunk));
  }
  // Re-check after the stream drains: an abort that lands between the final
  // chunk and the return would otherwise slip through, letting the caller
  // commit data the preview meant to cancel.
  if (signal.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }
  const combined = new Uint8Array(totalLength);
  let offset = 0;
  for (const c of chunks) {
    combined.set(c, offset);
    offset += c.length;
  }
  return combined.buffer as ArrayBuffer;
};

// Cheap O(1) zlib (RFC 1950) header check matching what the SDK's Zlib
// compressor emits on upload. Some objects are flagged `compression: ZLIB`
// while their stored bytes are actually uncompressed (an upload-side mismatch);
// sniffing lets us inflate only when the data really is compressed, instead of
// attempting decompression and catching a thrown FlateError after the fact.
export const looksLikeZlib = (bytes: Uint8Array): boolean =>
  bytes.length >= 2 &&
  (bytes[0] & 0x0f) === 8 &&
  ((bytes[0] << 8) | bytes[1]) % 31 === 0;

// Push a single in-memory buffer through one of the SDK's streaming transforms
// (decrypt / decompress) and collect the result back into bytes. Feeding the
// whole buffer as one chunk mirrors what the SDK's own `decryptFileData` does.
const runStreamTransform = async (
  bytes: Uint8Array,
  transform: (input: AsyncIterable<Buffer>) => AsyncIterable<Buffer>,
  signal: AbortSignal,
  maxBytes?: number,
): Promise<Uint8Array> => {
  const source = (async function* () {
    yield Buffer.from(bytes);
  })();
  return new Uint8Array(
    await collectStream(transform(source), signal, maxBytes),
  );
};

// Resolve a previewable file to its plaintext bytes in a transport-agnostic way.
// We always pull the RAW stored bytes (downloadObject uses ignoreEncoding=true,
// and skipDecryption avoids any SDK-side transform), then decrypt/decompress
// here. This makes previews work no matter how the gateway serves the body:
// whether it decompresses server-side, mislabels it with `Content-Encoding:
// deflate`, or returns the bytes verbatim — we never rely on the wire encoding.
export const loadPlaintextBytes = async (
  api: Api,
  metadata: OffchainMetadata,
  password: string | undefined,
  signal: AbortSignal,
): Promise<Uint8Array> => {
  let bytes: Uint8Array = new Uint8Array(
    await collectStream(
      // Pass `signal` so an abort (preview timeout / superseded request) tears
      // down the in-flight HTTP request immediately, instead of leaving it to
      // hang until the gateway responds — at which point `collectStream` would
      // only notice the abort after the download had already completed.
      await api.downloadObject(metadata.dataCid, {
        skipDecryption: true,
        signal,
      }),
      signal,
    ),
  );

  // Stored layout is encrypt(compress(data)), so decrypt before decompressing.
  const encryption = metadata.uploadOptions?.encryption;
  if (encryption) {
    if (!password) {
      throw new DecryptionError('Password is required to decrypt the file');
    }
    const { decryptFile } = await import('@autonomys/auto-dag-data');
    try {
      bytes = await runStreamTransform(
        bytes,
        (input) =>
          decryptFile(input, password, { algorithm: encryption.algorithm }),
        signal,
      );
    } catch (err) {
      // Don't swallow aborts (timeout / superseded preview) as a password
      // failure — only genuine decrypt failures become DecryptionError.
      if (err instanceof DOMException && err.name === 'AbortError') {
        throw err;
      }
      throw new DecryptionError('Invalid password or decryption failed', {
        cause: err,
      });
    }
  }

  // Inflate only when the (now-decrypted) bytes actually carry a zlib header —
  // some objects are flagged compressed but were stored raw.
  const compression = metadata.uploadOptions?.compression;
  if (compression && looksLikeZlib(bytes)) {
    const { decompressFile } = await import('@autonomys/auto-dag-data');
    bytes = await runStreamTransform(
      bytes,
      (input) =>
        decompressFile(input, {
          algorithm: compression.algorithm,
          chunkSize: INFLATE_CHUNK_SIZE,
        }),
      signal,
      MAX_PREVIEW_BYTES,
    );
  }

  return bytes;
};
