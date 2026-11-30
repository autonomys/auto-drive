/** @jest-environment jsdom */
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ButtonHTMLAttributes } from 'react';
import type { AccountInfo } from '@auto-drive/models';
import { CreditHistoryView } from '../../../src/components/views/CreditHistory';
import { useUserStore } from '../../../src/globalStates/user';
import type { ExpiringCreditBatch } from '../../../src/services/api';

const getCreditBatches = jest.fn<() => Promise<ExpiringCreditBatch[]>>();

jest.mock('../../../src/contexts/network', () => ({
  useNetwork: () => ({
    api: { getCreditBatches },
    network: { id: 'mainnet' },
  }),
}));
jest.mock('@auto-drive/ui', () => ({
  ...jest.requireActual<typeof import('@auto-drive/ui')>('@auto-drive/ui'),
  Button: ({ children }: ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button>{children}</button>
  ),
}));

const freeBatch: ExpiringCreditBatch = {
  id: 'batch-1',
  accountId: 'acc',
  intentId: null,
  kind: 'free_one_time',
  grantPeriod: null,
  supersededAt: null,
  uploadBytesOriginal: String(1024 ** 3),
  uploadBytesRemaining: String(1024 ** 3),
  downloadBytesOriginal: '0',
  downloadBytesRemaining: '0',
  purchasedAt: '2026-11-01T00:00:00Z',
  expiresAt: '2099-01-01T00:00:00Z',
  expired: false,
  createdAt: '2026-11-01T00:00:00Z',
  updatedAt: '2026-11-01T00:00:00Z',
};

// A member who can't buy credits: signed in without Google.
const renderHistory = (isPartner: boolean) => {
  useUserStore.setState({
    account: { id: 'acc', isPartner } as AccountInfo,
    features: { buyCredits: false },
  });
  render(
    <QueryClientProvider
      client={
        new QueryClient({
          defaultOptions: { queries: { retry: false, gcTime: 0 } },
        })
      }
    >
      <CreditHistoryView />
    </QueryClientProvider>,
  );
};

describe('credit history without the buyCredits flag', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    getCreditBatches.mockResolvedValue([freeBatch]);
  });

  it('shows a partner member the account credits, without buying', async () => {
    renderHistory(true);

    expect(await screen.findByText('Free credits')).toBeTruthy();
    expect(screen.queryByText('Buy credits')).toBeNull();
  });

  it('tells anyone else it is not available', () => {
    renderHistory(false);

    expect(
      screen.getByText('Purchased credit history is not currently available.'),
    ).toBeTruthy();
    expect(getCreditBatches).not.toHaveBeenCalled();
  });
});
