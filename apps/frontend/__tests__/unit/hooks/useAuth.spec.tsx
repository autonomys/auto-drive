/** @jest-environment jsdom */
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { act, renderHook } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useSyncExternalStore, type ReactNode } from 'react';
import { flushSync } from 'react-dom';

// The connected wallet, held the way wagmi holds it: an external store that
// re-renders its subscribers when it changes.
let address: string | undefined;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
const setAddress = (next: string | undefined) => {
  address = next;
  listeners.forEach((listener) => listener());
};
const useAddress = () => useSyncExternalStore(subscribe, () => address);

const openConnectModal = jest.fn();
// As in wagmi, the store says disconnected (and React re-renders) before the
// promise resolves.
const disconnectAsync = jest.fn(async () => {
  flushSync(() => setAddress(undefined));
  await Promise.resolve();
});
const signMessageAsync = jest.fn(async () => '0xsignature');
const nextAuthSignIn = jest.fn();
const nextAuthSignOut = jest.fn(async () => ({ url: '/after-logout' }));
const steps: string[] = [];

jest.mock('wagmi', () => ({
  useAccount: () => ({ address: useAddress() }),
  useDisconnect: () => ({ disconnectAsync }),
  useSignMessage: () => ({ signMessageAsync }),
}));
// RainbowKit offers a connect modal only while no wallet is connected.
jest.mock('@rainbow-me/rainbowkit', () => ({
  useConnectModal: () => ({
    openConnectModal: useAddress() ? undefined : openConnectModal,
  }),
}));
jest.mock('next-auth/react', () => ({
  signIn: (...args: unknown[]) => nextAuthSignIn(...args),
  signOut: (...args: unknown[]) => nextAuthSignOut(...(args as [])),
  // signed out until the wallet's signature is sent
  getSession: async () => null,
}));
// The landing page's "Sign in with wallet" link. Stable, as Next's router is.
const router = { replace: jest.fn() };
const searchParams = new URLSearchParams('provider=web3-wallet');
jest.mock('next/navigation', () => ({
  useRouter: () => router,
  useSearchParams: () => searchParams,
}));
jest.mock('../../../src/contexts/network', () => ({
  useNetwork: () => ({ network: { id: 'mainnet' } }),
}));
jest.mock('../../../src/app/api/auth/[...nextauth]/web3', () => ({
  getMessageToSign: async (signer: string) => `sign in as ${signer}`,
}));
jest.mock('../../../src/utils/auth', () => ({ clearSessionCache: jest.fn() }));

import { useLogIn, useLogOut } from '../../../src/hooks/useAuth';
import { useAutomaticLogin } from '../../../src/hooks/useAutomaticLogin';
import { useEncryptionStore } from '../../../src/globalStates/encryption';
import { useFileTableState } from '../../../src/components/organisms/FileTable/state';
import {
  CACHE_OWNER_STORAGE_KEY,
  FILE_CACHE_DATABASE,
  QUERY_CACHE_STORAGE_KEY,
} from '../../../src/utils/sessionScope';

const queryClient = new QueryClient();
const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
);

beforeEach(() => {
  jest.clearAllMocks();
  steps.length = 0;
  address = undefined;
  localStorage.clear();
  useFileTableState.getState().resetState();
});

describe('useLogIn with a wallet', () => {
  it('opens the connect modal when no wallet is connected', async () => {
    const { result } = renderHook(() => useLogIn(), { wrapper });

    await act(async () => result.current.signIn('web3-wallet'));

    expect(openConnectModal).toHaveBeenCalledTimes(1);
    expect(disconnectAsync).not.toHaveBeenCalled();
  });

  it('lets the user pick a wallet instead of signing with one left connected', async () => {
    address = '0xPrevious';
    const { result } = renderHook(() => useLogIn(), { wrapper });

    await act(async () => result.current.signIn('web3-wallet'));

    expect(disconnectAsync).toHaveBeenCalledTimes(1);
    expect(openConnectModal).toHaveBeenCalledTimes(1);
    expect(signMessageAsync).not.toHaveBeenCalled();

    // the user connects another wallet in the modal
    await act(async () => setAddress('0xChosen'));

    expect(signMessageAsync).toHaveBeenCalledWith({
      message: 'sign in as 0xChosen',
    });
    expect(nextAuthSignIn).toHaveBeenCalledWith(
      'web3-wallet',
      expect.objectContaining({ address: '0xChosen' }),
    );
  });
});

// Through useAutomaticLogin, whose effect calls signIn again whenever signIn
// changes.
describe('useAutomaticLogin with a wallet', () => {
  const settle = () => act(async () => new Promise((r) => setTimeout(r, 0)));

  it('signs in with the wallet the user connects', async () => {
    renderHook(() => useAutomaticLogin(), { wrapper });
    await settle();
    expect(openConnectModal).toHaveBeenCalledTimes(1);

    await act(async () => setAddress('0xChosen'));
    await settle();

    expect(disconnectAsync).not.toHaveBeenCalled();
    expect(openConnectModal).toHaveBeenCalledTimes(1);
    expect(address).toBe('0xChosen');
    expect(nextAuthSignIn).toHaveBeenCalledWith(
      'web3-wallet',
      expect.objectContaining({ address: '0xChosen' }),
    );
  });

  it('lets the user pick a wallet instead of signing with one left connected', async () => {
    address = '0xPrevious';
    renderHook(() => useAutomaticLogin(), { wrapper });
    await settle();
    expect(disconnectAsync).toHaveBeenCalledTimes(1);
    expect(openConnectModal).toHaveBeenCalledTimes(1);

    await act(async () => setAddress('0xChosen'));
    await settle();

    expect(disconnectAsync).toHaveBeenCalledTimes(1);
    expect(address).toBe('0xChosen');
    expect(signMessageAsync).toHaveBeenCalledTimes(1);
    expect(nextAuthSignIn).toHaveBeenCalledWith(
      'web3-wallet',
      expect.objectContaining({ address: '0xChosen' }),
    );
  });
});

describe('useLogOut', () => {
  it('loads the file list again when signing out fails', async () => {
    let files = [{ id: 'file-A' } as never];
    await act(async () =>
      useFileTableState
        .getState()
        .setFetcher(async () => ({ objects: files, total: files.length })),
    );
    expect(useFileTableState.getState().objects).toEqual([{ id: 'file-A' }]);
    files = [{ id: 'public-file' } as never];
    nextAuthSignOut.mockRejectedValueOnce(new TypeError('Failed to fetch'));

    const { result } = renderHook(() => useLogOut(), { wrapper });
    await act(async () => {
      await expect(result.current.logOut()).rejects.toThrow('Failed to fetch');
    });

    expect(useFileTableState.getState().objects).toEqual([
      { id: 'public-file' },
    ]);
  });

  it('signs out, then clears the account and wallet before leaving the page', async () => {
    localStorage.setItem(QUERY_CACHE_STORAGE_KEY, '{"account":"A"}');
    localStorage.setItem(CACHE_OWNER_STORAGE_KEY, 'google:A');
    useEncryptionStore.setState({ password: 'secret-A' });
    queryClient.setQueryData(['account'], { id: 'account-A' });
    nextAuthSignOut.mockImplementationOnce(async () => {
      steps.push('signOut');
      // the session is still live while it signs out
      expect(queryClient.getQueryData(['account'])).toBeDefined();
      return { url: '/after-logout' };
    });
    let finishDisconnect = () => {};
    disconnectAsync.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          steps.push('disconnect');
          finishDisconnect = resolve;
        }),
    );
    const assign = jest.fn();
    const location = window.location;
    // @ts-expect-error jsdom's location can't be navigated
    delete window.location;
    window.location = {
      ...location,
      set href(url: string) {
        steps.push(`navigate ${url}`);
        assign(url);
      },
    } as Location;
    // jsdom has no IndexedDB.
    const deleteDatabase = jest.fn();
    Object.defineProperty(globalThis, 'indexedDB', {
      value: { deleteDatabase },
      configurable: true,
    });

    try {
      const { result } = renderHook(() => useLogOut(), { wrapper });
      let done: Promise<void> = Promise.resolve();
      await act(async () => {
        done = result.current.logOut({ callbackUrl: '/after-logout' });
      });

      expect(queryClient.getQueryData(['account'])).toBeUndefined();
      expect(localStorage.getItem(QUERY_CACHE_STORAGE_KEY)).toBeNull();
      expect(localStorage.getItem(CACHE_OWNER_STORAGE_KEY)).toBe('');
      expect(useEncryptionStore.getState().password).toBe('');
      expect(deleteDatabase).toHaveBeenCalledWith(FILE_CACHE_DATABASE);
      // still waiting for the wallet to disconnect
      expect(assign).not.toHaveBeenCalled();

      await act(async () => {
        finishDisconnect();
        await done;
      });
      expect(steps).toEqual([
        'signOut',
        'disconnect',
        'navigate /after-logout',
      ]);
    } finally {
      window.location = location;
      delete (globalThis as { indexedDB?: unknown }).indexedDB;
    }
  });
});
