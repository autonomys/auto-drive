import { defaultShouldDehydrateQuery, type Query } from '@tanstack/react-query';

/**
 * Which queries the React Query cache saves in the browser
 * (contexts/web3.tsx): the successful ones, except those with
 * `meta: { persist: false }`, which stay in memory.
 */
export const shouldPersistQuery = (query: Query): boolean =>
  query.meta?.persist !== false && defaultShouldDehydrateQuery(query);
