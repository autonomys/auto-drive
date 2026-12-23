/** @jest-environment jsdom */
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { act, render, screen, waitFor } from '@testing-library/react';
import {
  IsRestoringProvider,
  QueryClient,
  QueryClientProvider,
  useQueryClient,
} from '@tanstack/react-query';
import {
  PersistQueryClientProvider,
  persistQueryClientSave,
} from '@tanstack/react-query-persist-client';
import { createAsyncStoragePersister } from '@tanstack/query-async-storage-persister';
import {
  ApolloClient,
  ApolloLink,
  InMemoryCache,
  Observable,
  gql as graphql,
} from '@apollo/client';
import { SessionContext } from 'next-auth/react';
import type { Session } from 'next-auth';
import { useEffect, useReducer, type ReactNode } from 'react';

// /api/auth/session: what the server says when next-auth reports no session.
const fetchSession = jest.fn<() => Promise<unknown>>();
const clearStore = jest.fn(() => Promise.resolve([]));
let gql: unknown;
const getMe = jest.fn<() => Promise<unknown>>();
const api = {
  getAccount: jest.fn(() => Promise.resolve({ id: 'account-B' })),
  getFeatures: jest.fn(() => Promise.resolve({})),
  getCreditSummary: jest.fn(() => Promise.resolve({ owner: 'B' })),
  getTouStatus: jest.fn(() =>
    Promise.resolve({ accepted: true, currentVersion: null }),
  ),
};

jest.mock('@auto-drive/models', () => ({
  TouChangeType: { Material: 'material', NonMaterial: 'non-material' },
}));
jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn() }),
}));
jest.mock('../../../src/contexts/network', () => ({
  useNetwork: () => ({ api, gql }),
}));
jest.mock('../../../src/services/auth/auth', () => ({
  AuthService: { getMe: () => getMe() },
}));
jest.mock('../../../src/utils/auth', () => ({ clearSessionCache: jest.fn() }));
jest.mock('../../../src/components/views/TouAcceptance', () => ({
  TouAcceptanceInterstitial: () => <div>terms</div>,
}));

import { SessionEnsurer } from '../../../src/components/atoms/SessionEnsurer';
import { useUserStore } from '../../../src/globalStates/user';
import { useBannerStore } from '../../../src/globalStates/banners';
import { useEncryptionStore } from '../../../src/globalStates/encryption';
import { useFileTableState } from '../../../src/components/organisms/FileTable/state';
import { readUsdcResume, saveUsdcResume } from '../../../src/utils/usdcResume';
import {
  CACHE_OWNER_STORAGE_KEY,
  QUERY_CACHE_STORAGE_KEY,
} from '../../../src/utils/sessionScope';

const OWNER_A = 'web3-wallet:0xA';
const OWNER_B = 'web3-wallet:0xB';
const sessionB = {
  expires: '2099-01-01',
  underlyingProvider: 'web3-wallet',
  underlyingUserId: '0xB',
} as Session;
const sessionA = { ...sessionB, underlyingUserId: '0xA' } as Session;

// What earlier page loads (or another tab) left as the stored owner.
const storeOwner = (identity: string) =>
  localStorage.setItem(CACHE_OWNER_STORAGE_KEY, identity);
const storedOwner = () => localStorage.getItem(CACHE_OWNER_STORAGE_KEY);

type SessionValue = { data: Session | null | undefined; status: string };

// Every render of the app, and whether it could see account A's data.
let renders: boolean[] = [];
const sawAccountA = () => renders.some(Boolean);
const Child = () => {
  const queryClient = useQueryClient();
  // re-render on every cache change, as a component reading these would
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  useEffect(
    () => queryClient.getQueryCache().subscribe(rerender),
    [queryClient],
  );
  const isA = (value: unknown) =>
    (value as { id?: string } | null)?.id === 'account-A';
  renders.push(
    isA(queryClient.getQueryData(['account'])) ||
      isA(useUserStore.getState().account) ||
      queryClient.getQueryData(['expiringCreditBatches']) !== undefined ||
      useBannerStore.getState().banners.length > 0 ||
      useFileTableState.getState().objects !== null,
  );
  return <div>app</div>;
};

const tree = (
  queryClient: QueryClient,
  session: SessionValue,
  isRestoring = false,
): ReactNode => (
  <QueryClientProvider client={queryClient}>
    <IsRestoringProvider value={isRestoring}>
      <SessionContext.Provider value={session as never}>
        <SessionEnsurer>
          <Child />
        </SessionEnsurer>
      </SessionContext.Provider>
    </IsRestoringProvider>
  </QueryClientProvider>
);

const newQueryClient = () =>
  new QueryClient({ defaultOptions: { queries: { retry: false } } });

// The state account A left behind: its queries, stores and banners.
const leaveAccountA = () => {
  const queryClient = newQueryClient();
  queryClient.setQueryData(['account'], { id: 'account-A' });
  queryClient.setQueryData(['expiringCreditBatches'], [{ kind: 'purchase' }]);
  localStorage.setItem(QUERY_CACHE_STORAGE_KEY, '{"account":"A"}');
  useUserStore.setState({
    account: { id: 'account-A' } as never,
    features: { buyCredits: true },
  });
  useBannerStore.setState({ banners: [{ id: 'banner-A' } as never] });
  useFileTableState.setState({ objects: [{ id: 'file-A' } as never] });
  useEncryptionStore.setState({ password: 'secret-A' });
  saveUsdcResume({ intentId: 'intent-A', txHash: '0xhash', sizeMib: 100 });
  return queryClient;
};

// A real sign-out: the server has no session either.
const signedOutOnServer = () =>
  fetchSession.mockResolvedValue({ ok: true, json: async () => ({}) });

beforeEach(() => {
  jest.clearAllMocks();
  gql = { clearStore };
  global.fetch = fetchSession as unknown as typeof fetch;
  signedOutOnServer();
  localStorage.clear();
  sessionStorage.clear();
  renders = [];
  useUserStore.setState({
    user: null,
    account: null,
    features: {},
    creditSummary: null,
  });
  useBannerStore.setState({ banners: [] });
  useFileTableState.getState().resetState();
  getMe.mockResolvedValue({ onboarded: true, publicId: 'B' });
  api.getTouStatus.mockResolvedValue({ accepted: true, currentVersion: null });
});

describe('SessionEnsurer', () => {
  it("drops the previous account's data before a new session renders", async () => {
    const queryClient = leaveAccountA();
    storeOwner(OWNER_A);

    render(tree(queryClient, { data: sessionB, status: 'authenticated' }));

    await screen.findByText('app');
    expect(sawAccountA()).toBe(false);
    expect(localStorage.getItem(QUERY_CACHE_STORAGE_KEY)).toBeNull();
    expect(useUserStore.getState().features).toEqual({});
    expect(useEncryptionStore.getState().password).toBe('');
    expect(readUsdcResume(100)).toBeNull();
    expect(clearStore).toHaveBeenCalled();
    expect(storedOwner()).toBe(OWNER_B);
    // and then loads the new account's own
    await waitFor(() =>
      expect(useUserStore.getState().account).toEqual({ id: 'account-B' }),
    );
  });

  it('drops it when the session ended without logging out', async () => {
    const queryClient = leaveAccountA();
    storeOwner(OWNER_A);

    render(tree(queryClient, { data: null, status: 'unauthenticated' }));

    await screen.findByText('app');
    expect(sawAccountA()).toBe(false);
    expect(storedOwner()).toBe('');
    expect(useEncryptionStore.getState().password).toBe('');
  });

  it('keeps everything when the session fetch failed rather than ended', async () => {
    const queryClient = leaveAccountA();
    // loaded while A was signed in, so its return doesn't wait on it
    queryClient.setQueryData(['touStatus'], { accepted: true });
    storeOwner(OWNER_A);
    // next-auth reports a failed fetch as no session; the server is unreachable
    fetchSession.mockRejectedValue(new TypeError('Failed to fetch'));

    const { rerender } = render(
      tree(queryClient, { data: null, status: 'unauthenticated' }),
    );

    const app = await screen.findByText('app');
    await act(async () => {});
    expect(queryClient.getQueryData(['expiringCreditBatches'])).toBeDefined();
    expect(useEncryptionStore.getState().password).toBe('secret-A');
    expect(readUsdcResume(100)).not.toBeNull();
    expect(storedOwner()).toBe(OWNER_A);

    // The next fetch succeeds: same account, so the app stays mounted.
    rerender(tree(queryClient, { data: sessionA, status: 'authenticated' }));
    await act(async () => {});
    expect(screen.getByText('app')).toBe(app);
    expect(useEncryptionStore.getState().password).toBe('secret-A');
    expect(clearStore).not.toHaveBeenCalled();
  });

  it('still asks for a material Terms update after a failed session fetch', async () => {
    const queryClient = newQueryClient();
    const touStatus = {
      accepted: false,
      currentVersion: { changeType: 'material' },
    };
    queryClient.setQueryData(['touStatus'], touStatus);
    api.getTouStatus.mockResolvedValue(touStatus as never);
    storeOwner(OWNER_A);
    fetchSession.mockRejectedValue(new TypeError('Failed to fetch'));

    const { rerender } = render(
      tree(queryClient, { data: sessionA, status: 'authenticated' }),
    );
    await screen.findByText('terms');

    // next-auth reports the failed fetch as no session, then the next succeeds
    rerender(tree(queryClient, { data: null, status: 'unauthenticated' }));
    await screen.findByText('app');
    rerender(tree(queryClient, { data: sessionA, status: 'authenticated' }));

    await screen.findByText('terms');
  });

  it("keeps the same account's cache across page loads", async () => {
    const queryClient = leaveAccountA();
    storeOwner(OWNER_A);

    render(tree(queryClient, { data: sessionA, status: 'authenticated' }));

    await screen.findByText('app');
    expect(queryClient.getQueryData(['expiringCreditBatches'])).toBeDefined();
    expect(localStorage.getItem(QUERY_CACHE_STORAGE_KEY)).not.toBeNull();
    expect(useEncryptionStore.getState().password).toBe('secret-A');
    expect(readUsdcResume(100)).not.toBeNull();
    expect(clearStore).not.toHaveBeenCalled();
  });

  it('keeps what cannot be refetched when no owner was recorded yet', async () => {
    const queryClient = leaveAccountA();

    render(tree(queryClient, { data: sessionB, status: 'authenticated' }));

    await screen.findByText('app');
    expect(sawAccountA()).toBe(false);
    expect(useEncryptionStore.getState().password).toBe('secret-A');
    expect(readUsdcResume(100)).not.toBeNull();
  });

  it('waits for the persisted cache to be restored before checking it', async () => {
    const queryClient = leaveAccountA();
    storeOwner(OWNER_A);
    const session = { data: sessionB, status: 'authenticated' };

    const { rerender } = render(tree(queryClient, session, true));
    await act(async () => {});
    expect(screen.queryByText('app')).toBeNull();
    expect(storedOwner()).toBe(OWNER_A);

    rerender(tree(queryClient, session, false));
    await screen.findByText('app');
    expect(sawAccountA()).toBe(false);
  });

  it('resets before rendering when another account signs in under a mounted app', async () => {
    const queryClient = newQueryClient();
    storeOwner(OWNER_A);
    api.getAccount.mockResolvedValueOnce({ id: 'account-A' });

    const { rerender } = render(
      tree(queryClient, { data: sessionA, status: 'authenticated' }),
    );
    await screen.findByText('app');
    await waitFor(() =>
      expect(useUserStore.getState().account).toEqual({ id: 'account-A' }),
    );

    renders = [];
    rerender(tree(queryClient, { data: sessionB, status: 'authenticated' }));
    await waitFor(() => expect(storedOwner()).toBe(OWNER_B));
    await screen.findByText('app');
    expect(renders.length).toBeGreaterThan(0);
    expect(sawAccountA()).toBe(false);
  });

  it('clears this tab when another tab signed out first, without unmounting it', async () => {
    const queryClient = newQueryClient();
    storeOwner(OWNER_A);
    api.getAccount.mockResolvedValueOnce({ id: 'account-A' });

    const { rerender } = render(
      tree(queryClient, { data: sessionA, status: 'authenticated' }),
    );
    await waitFor(() =>
      expect(useUserStore.getState().account).toEqual({ id: 'account-A' }),
    );
    const app = screen.getByText('app');

    // The other tab's logout already recorded "signed out" in storage; this
    // tab still holds account A in memory.
    storeOwner('');
    act(() => {
      queryClient.setQueryData(
        ['expiringCreditBatches'],
        [{ kind: 'purchase' }],
      );
    });
    rerender(tree(queryClient, { data: null, status: 'unauthenticated' }));

    await waitFor(() =>
      expect(
        queryClient.getQueryData(['expiringCreditBatches']),
      ).toBeUndefined(),
    );
    expect(useUserStore.getState().account).toBeNull();
    // an upload modal open in it would have survived
    expect(screen.getByText('app')).toBe(app);
  });

  it("keeps the file table's fetcher when signing out under a mounted app", async () => {
    const queryClient = newQueryClient();
    storeOwner(OWNER_A);
    // set once on mount, as the global feed does
    const fetcher = jest.fn(async () => ({
      objects: [{ id: 'public-file' } as never],
      total: 1,
    }));
    useFileTableState.getState().setFetcher(fetcher);

    const { rerender } = render(
      tree(queryClient, { data: sessionA, status: 'authenticated' }),
    );
    await screen.findByText('app');
    fetcher.mockClear();

    rerender(tree(queryClient, { data: null, status: 'unauthenticated' }));
    await waitFor(() => expect(storedOwner()).toBe(''));

    // refetched for the signed-out view, and paging still queries
    expect(fetcher).toHaveBeenCalledTimes(1);
    await waitFor(() =>
      expect(useFileTableState.getState().objects).toEqual([
        { id: 'public-file' },
      ]),
    );
    act(() => useFileTableState.getState().setPage(1));
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('loads the file list again when the session ended elsewhere', async () => {
    const queryClient = newQueryClient();
    storeOwner(OWNER_A);
    let files = [{ id: 'file-A' }];
    const shownWhenSent: unknown[] = [];
    const client = new ApolloClient({
      cache: new InMemoryCache(),
      link: new ApolloLink(
        () =>
          new Observable((observer) => {
            shownWhenSent.push(useFileTableState.getState().objects);
            // Apollo rejects cancelled queries on a zero timer: answer later.
            setTimeout(() => {
              observer.next({ data: { files } });
              observer.complete();
            }, 20);
          }),
      ),
    });
    gql = client;
    useFileTableState.getState().setFetcher(async () => {
      const { data } = await client.query({
        query: graphql`
          query Files {
            files {
              id
            }
          }
        `,
        fetchPolicy: 'no-cache',
      });
      return { objects: data.files, total: data.files.length };
    });

    const { rerender } = render(
      tree(queryClient, { data: sessionA, status: 'authenticated' }),
    );
    await waitFor(() =>
      expect(useFileTableState.getState().objects).toEqual([{ id: 'file-A' }]),
    );
    shownWhenSent.length = 0;

    files = [{ id: 'public-file' }];
    rerender(tree(queryClient, { data: null, status: 'unauthenticated' }));

    await waitFor(() =>
      expect(useFileTableState.getState().objects).toEqual([
        { id: 'public-file' },
      ]),
    );
    expect(useFileTableState.getState().isLoading).toBe(false);
    // sent once, after the old account's rows were gone
    expect(shownWhenSent).toEqual([null]);
  });

  it("drops a file list still loading for the previous account's view", async () => {
    const queryClient = newQueryClient();
    storeOwner(OWNER_A);
    let finishLoading = () => {};
    const fetcher = jest.fn(
      () =>
        new Promise<{ objects: never[]; total: number }>((resolve) => {
          finishLoading = () =>
            resolve({ objects: [{ id: 'file-A' } as never], total: 1 });
        }),
    );
    useFileTableState.getState().setFetcher(fetcher);

    const { rerender } = render(
      tree(queryClient, { data: sessionA, status: 'authenticated' }),
    );
    await screen.findByText('app');
    rerender(tree(queryClient, { data: sessionB, status: 'authenticated' }));
    await waitFor(() => expect(storedOwner()).toBe(OWNER_B));
    await act(async () => finishLoading());

    expect(useFileTableState.getState().objects).toBeNull();
    // the view that set this fetcher is gone, and the next one sets its own
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('never shows nor restores again a persisted cache from another account', async () => {
    // The real provider and persister: what account A's page loads left behind.
    const persister = createAsyncStoragePersister({
      storage: localStorage,
      key: QUERY_CACHE_STORAGE_KEY,
      throttleTime: 0,
    });
    const previous = newQueryClient();
    previous.setQueryData(['account'], { id: 'account-A' });
    previous.setQueryData(['expiringCreditBatches'], [{ kind: 'purchase' }]);
    await persistQueryClientSave({ queryClient: previous, persister });
    await waitFor(() =>
      expect(localStorage.getItem(QUERY_CACHE_STORAGE_KEY)).toContain(
        'account-A',
      ),
    );
    storeOwner(OWNER_A);

    const queryClient = newQueryClient();
    render(
      <PersistQueryClientProvider
        client={queryClient}
        persistOptions={{ persister }}
      >
        <SessionContext.Provider
          value={{ data: sessionB, status: 'authenticated' } as never}
        >
          <SessionEnsurer>
            <Child />
          </SessionEnsurer>
        </SessionContext.Provider>
      </PersistQueryClientProvider>,
    );

    await screen.findByText('app');
    await waitFor(() =>
      expect(useUserStore.getState().account).toEqual({ id: 'account-B' }),
    );
    expect(sawAccountA()).toBe(false);
    // and what is persisted now holds none of it
    await waitFor(() =>
      expect(localStorage.getItem(QUERY_CACHE_STORAGE_KEY)).toContain(
        'account-B',
      ),
    );
    expect(localStorage.getItem(QUERY_CACHE_STORAGE_KEY)).not.toContain(
      'expiringCreditBatches',
    );
  });
});
