import { useConnectModal } from '@rainbow-me/rainbowkit';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useAccount, useDisconnect, useSignMessage } from 'wagmi';
import { useQueryClient } from '@tanstack/react-query';
import { getMessageToSign } from '../app/api/auth/[...nextauth]/web3';
import {
  signIn as nextAuthSignIn,
  signOut as nextAuthSignOut,
} from 'next-auth/react';
import { defaultNetworkId } from '@auto-drive/ui';
import { resetUserScopedState, setCacheOwner } from '@/utils/sessionScope';
import { useFileTableState } from '@/components/organisms/FileTable/state';

export type AuthProvider = 'google' | 'discord' | 'web3-wallet' | 'github';

interface SignInOptions {
  /** Where to land after OAuth completes. Defaults to the default drive view. */
  callbackUrl?: string;
}

interface UseAuth {
  signIn: (provider: AuthProvider, options?: SignInOptions) => void;
}

export const useLogIn = (): UseAuth => {
  const { openConnectModal } = useConnectModal();
  const { address } = useAccount();
  const { disconnectAsync } = useDisconnect();
  const { signMessageAsync } = useSignMessage();
  const [isClicked, setIsClicked] = useState<AuthProvider>();
  // The wallet sign-in completes asynchronously (connect, then sign), so the
  // requested return target is held until signInWithWallet runs.
  const walletCallbackUrl = useRef<string>();
  const openModalWhenDisconnected = useRef(false);
  // Read through refs so signIn keeps its identity: useAutomaticLogin calls it
  // from an effect that re-runs when it changes, and re-running on connect
  // would disconnect the wallet the user just picked.
  const addressRef = useRef(address);
  addressRef.current = address;
  const openConnectModalRef = useRef(openConnectModal);
  openConnectModalRef.current = openConnectModal;

  const signIn = useCallback(
    async (provider: AuthProvider, options?: SignInOptions) => {
      if (provider === 'web3-wallet') {
        walletCallbackUrl.current = options?.callbackUrl;
        if (addressRef.current) {
          // A wallet still connected (a previous sign-in, a purchase) would be
          // signed with at once, and RainbowKit offers no connect modal while
          // one is: disconnect so the user picks the wallet to sign in with.
          // Set before the await: wagmi re-renders, and the modal becomes
          // available, before disconnectAsync resolves.
          openModalWhenDisconnected.current = true;
          await disconnectAsync().catch(() => {
            openModalWhenDisconnected.current = false;
          });
        } else if (openConnectModalRef.current) {
          openConnectModalRef.current();
        }
      } else {
        nextAuthSignIn(provider, {
          callbackUrl: options?.callbackUrl ?? `/${defaultNetworkId}/drive`,
        });
      }
      setIsClicked(provider);
    },
    [disconnectAsync],
  );

  useEffect(() => {
    if (!openModalWhenDisconnected.current || !openConnectModal) return;
    openModalWhenDisconnected.current = false;
    openConnectModal();
  }, [openConnectModal]);

  const signInWithWallet = useCallback(async () => {
    if (!address) return;

    const message = await getMessageToSign(address);
    const signature = await signMessageAsync({
      message,
    });
    nextAuthSignIn('web3-wallet', {
      address,
      message,
      signature,
      redirect: true,
      callbackUrl: walletCallbackUrl.current ?? `/${defaultNetworkId}/drive`,
    });
  }, [address, signMessageAsync]);

  useEffect(() => {
    if (address && isClicked === 'web3-wallet') {
      signInWithWallet();
    }
  }, [address, signInWithWallet, isClicked]);

  return { signIn };
};

interface SignOutOptions {
  /** Where to land after sign-out. Defaults to next-auth's current-page behavior. */
  callbackUrl?: string;
}

export const useLogOut = () => {
  const queryClient = useQueryClient();
  const { disconnectAsync } = useDisconnect();

  const logOut = useCallback(
    async (options?: SignOutOptions) => {
      const callbackUrl = options?.callbackUrl ?? window.location.href;
      let redirectUrl = callbackUrl;
      let signedOut = false;
      try {
        // Invalidate the session server-side (and sync next-auth's client
        // state) BEFORE wiping the cache. Doing this in the other order leaves
        // the session valid while the cache is cleared, so any mounted
        // `enabled: !!session?.data` query can immediately refetch and
        // repopulate the very cache we're clearing.
        const result = await nextAuthSignOut({ callbackUrl, redirect: false });
        redirectUrl = result?.url ?? callbackUrl;
        signedOut = true;
      } finally {
        // Queries, the user store, banners and the default encryption password
        // (persisted, it pre-fills upload/download modals) all belong to the
        // account signing out, not to whoever uses this browser next.
        resetUserScopedState(queryClient);
        setCacheOwner(queryClient, '');
        // No page load follows a failed sign-out, so load the list again here.
        if (!signedOut) useFileTableState.getState().fetch();
        // Awaited: a disconnect still settling when the page unloads is undone
        // by the reconnect on the next load.
        await disconnectAsync().catch(() => undefined);
      }

      window.location.href = redirectUrl;
      // If the url contains a hash, the browser won't reload the page on its
      // own — mirror next-auth's own redirect:true behavior and force it.
      if (redirectUrl.includes('#')) window.location.reload();
    },
    [queryClient, disconnectAsync],
  );

  return { logOut };
};
