import type { QueryClient } from '@tanstack/react-query';
import type { Session } from 'next-auth';
import { clearSessionCache } from '@/utils/auth';
import { useUserStore } from '@/globalStates/user';
import { useBannerStore } from '@/globalStates/banners';
import { useTouStore } from '@/globalStates/tou';
import { useDeletionStore } from '@/globalStates/deletion';
import { useEncryptionStore } from '@/globalStates/encryption';
import { useFileTableState } from '@/components/organisms/FileTable/state';
import { useUserAsyncDownloadsStore } from '@/components/organisms/UserAsyncDownloads/state';
import { clearUsdcResume } from '@/utils/usdcResume';

/** Where the React Query cache is persisted (contexts/web3.tsx). */
export const QUERY_CACHE_STORAGE_KEY = 'REACT_QUERY_OFFLINE_CACHE';

// Whose data the persisted caches hold: a session identity, or '' when they
// were written signed out. Absent until this browser first ran this code.
export const CACHE_OWNER_STORAGE_KEY = 'auto-drive-cache-owner';

// Where earlier versions cached downloaded files, decrypted ones included.
export const FILE_CACHE_DATABASE = 'file-cache';

/** Who a session belongs to, stable across token refreshes; '' signed out. */
export const sessionIdentity = (session: Session | null): string =>
  session ? `${session.underlyingProvider}:${session.underlyingUserId}` : '';

// Whose data each tab holds in memory. The stored owner is shared by every
// tab: another tab signing out updates it, but not this tab's memory.
const memoryOwners = new WeakMap<QueryClient, string>();

/** Whose data `queryClient`'s tab holds: its own record, else the stored one. */
export const getCacheOwner = (queryClient: QueryClient): string | null =>
  memoryOwners.get(queryClient) ??
  localStorage.getItem(CACHE_OWNER_STORAGE_KEY);

export const setCacheOwner = (queryClient: QueryClient, identity: string) => {
  memoryOwners.set(queryClient, identity);
  localStorage.setItem(CACHE_OWNER_STORAGE_KEY, identity);
};

/**
 * Whether the server confirms there is no session. next-auth reports a session
 * fetch that failed (offline, a 502) as signed out too, which must not wipe a
 * signed-in user's data.
 */
export const confirmSignedOut = async (): Promise<boolean> => {
  try {
    const response = await fetch('/api/auth/session');
    if (!response.ok) return false;
    return Object.keys(await response.json()).length === 0;
  } catch {
    return false;
  }
};

/**
 * Drops everything held for whoever was signed in: queries (account, credits,
 * expiring batches, invitations, ToU status, …), the user, banner, ToU,
 * deletion, file-list and download stores, and an in-flight USDC purchase.
 * Most of these aren't keyed by user, so whatever is left here is shown to the
 * next session as its own. `keepUnrecoverable` keeps the two that can't be
 * fetched again: the encryption password and the USDC purchase record.
 */
export const resetUserScopedState = (
  queryClient: QueryClient,
  { keepUnrecoverable = false } = {},
) => {
  clearSessionCache();
  queryClient.clear();
  // The persister writes the cleared cache out on a 1 s throttle; a page load
  // inside that window would restore the old one.
  localStorage.removeItem(QUERY_CACHE_STORAGE_KEY);
  globalThis.indexedDB?.deleteDatabase(FILE_CACHE_DATABASE);
  useUserStore.getState().clearUser();
  useBannerStore.getState().setBanners([]);
  useTouStore.getState().setTouStatus(null);
  useDeletionStore.getState().setDeletionRequest(null);
  // Rows only: a signed-out app stays mounted, and views such as the global
  // feed set their fetcher once on mount. On a switch the views remount and
  // set their own, which discards this fetch.
  useFileTableState.setState({ objects: null, total: 0 });
  useFileTableState.getState().fetch();
  useUserAsyncDownloadsStore.setState({
    asyncDownloads: [],
    pendingAutoDownloads: [],
    fetcher: undefined,
  });
  if (keepUnrecoverable) return;
  clearUsdcResume();
  useEncryptionStore.getState().clearPassword();
};
