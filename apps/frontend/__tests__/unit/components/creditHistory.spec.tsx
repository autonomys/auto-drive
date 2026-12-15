/** @jest-environment jsdom */
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ButtonHTMLAttributes } from 'react';
import type { AccountInfo, User } from '@auto-drive/models';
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

const purchasedBatch: ExpiringCreditBatch = {
  ...freeBatch,
  id: 'batch-2',
  intentId: 'intent-1',
  kind: 'purchase',
};

const newClient = (gcTime = 0) =>
  new QueryClient({ defaultOptions: { queries: { retry: false, gcTime } } });

// Someone who can't buy credits: signed in without Google, or buying is off.
const renderHistory = (
  isPartner: boolean,
  publicId = 'user-a',
  client = newClient(),
) => {
  useUserStore.setState({
    user: { publicId } as User,
    account: { id: `acc-${publicId}`, isPartner } as AccountInfo,
    features: { buyCredits: false },
    creditSummary: null,
  });
  return render(
    <QueryClientProvider client={client}>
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

  it('shows credits bought before buying was switched off', async () => {
    getCreditBatches.mockResolvedValue([purchasedBatch]);
    renderHistory(false);

    expect(await screen.findByText('Purchased credits')).toBeTruthy();
    expect(screen.queryByText('Buy credits')).toBeNull();
  });

  it('tells anyone without credits it is not available', async () => {
    getCreditBatches.mockResolvedValue([]);
    renderHistory(false);

    expect(
      await screen.findByText(
        'Purchased credit history is not currently available.',
      ),
    ).toBeTruthy();
  });

  it('hides batches cached for the previous user from the next one', async () => {
    // Kept after unmounting, as the app's cache is.
    const client = newClient(5 * 60_000);
    getCreditBatches.mockResolvedValue([purchasedBatch]);
    const last = renderHistory(false, 'user-a', client);
    expect(await screen.findByText('Purchased credits')).toBeTruthy();
    last.unmount();

    // The next user's own batches haven't arrived yet.
    getCreditBatches.mockReturnValue(new Promise(() => {}));
    renderHistory(false, 'user-b', client);

    expect(screen.queryByText('Purchased credits')).toBeNull();
  });
});
