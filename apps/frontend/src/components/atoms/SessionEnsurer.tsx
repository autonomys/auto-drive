import { SessionContext } from 'next-auth/react';
import { useContext, useEffect, useState } from 'react';
import { useUserStore } from '../../globalStates/user';
import { useTouStore } from '../../globalStates/tou';
import { useFileTableState } from '../organisms/FileTable/state';
import { useNetwork } from '../../contexts/network';
import { AuthService } from '../../services/auth/auth';
import { useRouter } from 'next/navigation';
import {
  useIsRestoring,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { CreditSummaryResponse } from '../../services/api';
import { TouChangeType } from '@auto-drive/models';
import { TouAcceptanceInterstitial } from '../views/TouAcceptance';
import { CALLBACK_URL_PARAM } from '../../utils/callbackUrl';
import {
  confirmSignedOut,
  getCacheOwner,
  resetUserScopedState,
  sessionIdentity,
  setCacheOwner,
} from '../../utils/sessionScope';

/**
 * Renders the app only once the cached user data belongs to the current
 * session. The query cache and the user store are kept in localStorage under
 * keys that don't name the user, so a session that ended without signing out
 * (expiry, another tab) would otherwise show its credits, banners and account
 * to the next one until a refetch replaced them, and for good if that refetch
 * fails (as it can for a user just through onboarding).
 */
export const SessionEnsurer = ({ children }: { children: React.ReactNode }) => {
  const session = useContext(SessionContext);
  const queryClient = useQueryClient();
  const isRestoring = useIsRestoring();
  const { gql } = useNetwork();
  // `data` is undefined only until next-auth's first session fetch.
  const identity =
    session?.data === undefined ? undefined : sessionIdentity(session.data);
  // Whose data the cache was last confirmed to hold.
  const [checked, setChecked] = useState<string>();

  useEffect(() => {
    // After the restore: clearing before it lets the restore put the previous
    // user's cache straight back.
    if (identity === undefined || isRestoring) return;
    let current = true;
    const owner = getCacheOwner(queryClient);
    const adopt = () => {
      if (owner !== identity) {
        // No owner recorded: the cache predates this check. Its queries can be
        // refetched, but a saved encryption password or a USDC purchase in
        // flight can't be got back.
        resetUserScopedState(queryClient, {
          keepUnrecoverable: owner === null,
        });
        const cleared = gql.clearStore();
        // Signed out, the views stay mounted, so their list is loaded again
        // here: after the clear, which cancels the queries in flight.
        if (!identity) {
          void cleared.finally(() => useFileTableState.getState().fetch());
        }
      }
      // Also when unchanged: it records the owner of this tab's memory.
      setCacheOwner(queryClient, identity);
      setChecked(identity);
    };
    if (owner && !identity) {
      // A failed fetch looks like a sign-out: keep the data unless confirmed.
      // Kept, it is still the owner's, so the owner's session coming back
      // doesn't unmount the app.
      confirmSignedOut().then((signedOut) => {
        if (!current) return;
        if (signedOut) adopt();
        else setChecked(owner);
      });
    } else {
      adopt();
    }
    return () => {
      current = false;
    };
  }, [identity, isRestoring, queryClient, gql]);

  // A new account waits for the check, so it never renders the previous one's
  // data. Signing out doesn't unmount a running app (an upload in progress):
  // the signed-out UI hides account data, and the check clears it after.
  const ready =
    checked !== undefined && (checked === identity || identity === '');
  if (!ready) {
    return <div>Loading...</div>;
  }

  return <ScopedSession>{children}</ScopedSession>;
};

const ScopedSession = ({ children }: { children: React.ReactNode }) => {
  const router = useRouter();
  const session = useContext(SessionContext);
  const setUser = useUserStore(({ setUser }) => setUser);
  const setFeatures = useUserStore(({ setFeatures }) => setFeatures);
  const setAccount = useUserStore((m) => m.setAccount);
  const setCreditSummary = useUserStore((m) => m.setCreditSummary);
  const touStatus = useTouStore((m) => m.touStatus);
  const setTouStatus = useTouStore((m) => m.setTouStatus);
  const { api } = useNetwork();
  const queryClient = useQueryClient();

  useEffect(() => {
    if (session === undefined) return;

    // A reply for a session that has since changed must not land in the store.
    let current = true;
    if (session.data === null) {
      setUser(null);
    } else {
      AuthService.getMe()
        .then((user) => {
          if (!current) return;
          if (user.onboarded) {
            setUser(user);
          } else {
            setUser(null);
            // Carry the current page through onboarding so a first-time user
            // who arrived via a deep link still lands where they were going.
            const here = `${window.location.pathname}${window.location.search}`;
            router.push(
              `/onboarding?${CALLBACK_URL_PARAM}=${encodeURIComponent(here)}`,
            );
          }
        })
        .catch(() => {
          if (current) setUser(null);
        });
    }
    return () => {
      current = false;
    };
  }, [api, router, session, session?.data, setAccount, setUser]);

  const { data: account } = useQuery({
    queryKey: ['account'],
    queryFn: () => api.getAccount(),
    enabled: !!session?.data,
  });

  const { data: features } = useQuery({
    queryKey: ['features'],
    queryFn: () => api.getFeatures(),
    enabled: !!session?.data,
  });

  const { data: creditSummary } = useQuery<CreditSummaryResponse>({
    queryKey: ['creditSummary'],
    queryFn: () => api.getCreditSummary(),
    // Refresh every 30 s so the cap / balance stays reasonably fresh
    refetchInterval: 30_000,
    enabled: !!session?.data,
  });

  const { data: touStatusData, isLoading: touStatusLoading } = useQuery({
    queryKey: ['touStatus'],
    queryFn: () => api.getTouStatus(),
    enabled: !!session?.data,
  });

  useEffect(() => {
    // Keyed on the session too: a failed session fetch reads as signed out and
    // then recovers with the same cached `touStatusData`, which alone wouldn't
    // re-run this and would leave a material Terms update unasked.
    setTouStatus(session?.data ? (touStatusData ?? null) : null);
  }, [session?.data, touStatusData, setTouStatus]);

  useEffect(() => {
    // Disabling a query (enabled: false) stops refetching but does not clear
    // its previously cached `data` — so once signed out, `account` may still
    // hold the last-fetched (now stale) value. Only apply it while a session
    // is actually present, so we don't resurrect a previous account's data.
    if (!session?.data) {
      setAccount(null);
      return;
    }
    if (account) setAccount(account);
  }, [session?.data, account, setAccount]);

  useEffect(() => {
    if (!session?.data) {
      setFeatures({});
      return;
    }
    if (features) setFeatures(features);
  }, [session?.data, features, setFeatures]);

  useEffect(() => {
    setCreditSummary(session?.data ? (creditSummary ?? null) : null);
  }, [session?.data, creditSummary, setCreditSummary]);

  if (session === undefined) {
    // TODO: Add a loading state
    return <div>Loading...</div>;
  }

  if (session?.data && touStatusLoading) {
    return <div>Loading...</div>;
  }

  if (
    session?.data &&
    touStatus &&
    !touStatus.accepted &&
    touStatus.currentVersion?.changeType === TouChangeType.Material
  ) {
    return (
      <TouAcceptanceInterstitial
        touStatus={touStatus}
        onAccepted={() =>
          queryClient.invalidateQueries({ queryKey: ['touStatus'] })
        }
      />
    );
  }

  return <>{children}</>;
};
