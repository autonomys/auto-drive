import { createAsyncStoragePersister } from '@tanstack/query-async-storage-persister';
import { defaultShouldDehydrateQuery } from '@tanstack/react-query';
import type { PersistQueryClientProviderProps } from '@tanstack/react-query-persist-client';
import { QUERY_CACHE_STORAGE_KEY } from '@/utils/sessionScope';

/**
 * How the React Query cache is saved in the browser (contexts/web3.tsx): the
 * successful queries, except those with `meta: { persist: false }`, which stay
 * in memory.
 */
export const queryPersistOptions =
  (): PersistQueryClientProviderProps['persistOptions'] => ({
    persister: createAsyncStoragePersister({
      storage: localStorage,
      key: QUERY_CACHE_STORAGE_KEY,
    }),
    dehydrateOptions: {
      shouldDehydrateQuery: (query) =>
        query.meta?.persist !== false && defaultShouldDehydrateQuery(query),
    },
  });
