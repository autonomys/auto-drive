'use client';

import { useEffect } from 'react';

// Where earlier versions cached downloaded files, decrypted ones included.
const FILE_CACHE_DATABASE = 'file-cache';

export const OldDownloadCacheCleanup = () => {
  useEffect(() => {
    globalThis.indexedDB?.deleteDatabase(FILE_CACHE_DATABASE);
  }, []);

  return null;
};
