/** @jest-environment jsdom */
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ButtonHTMLAttributes, ReactNode } from 'react';
import { AdminCredits } from '../../../src/components/views/AdminPanel/AdminCredits';
import type {
  AdminCreditBatch,
  CreditEconomics,
  OverCapIntent,
} from '../../../src/services/api';

const getCreditEconomics = jest.fn<() => Promise<CreditEconomics>>();
const getAdminCreditBatches = jest.fn<() => Promise<AdminCreditBatch[]>>();
const getOverCapIntents = jest.fn<() => Promise<OverCapIntent[]>>();
const reprocessIntent = jest.fn<(id: string) => Promise<void>>();

jest.mock('next/link', () => ({
  __esModule: true,
  default: ({
    href,
    children,
    className,
  }: {
    href: string;
    children: ReactNode;
    className?: string;
  }) => (
    <a href={href} className={className}>
      {children}
    </a>
  ),
}));

jest.mock('../../../src/contexts/network', () => ({
  useNetwork: () => ({
    api: {
      getCreditEconomics,
      getAdminCreditBatches,
      getOverCapIntents,
      reprocessIntent,
    },
    network: { id: 'mainnet' },
  }),
}));

jest.mock('../../../src/components/views/AdminPanel/UsdcPaymentsCard', () => ({
  UsdcPaymentsCard: () => <div data-testid='usdc-payments-card' />,
}));

jest.mock('../../../src/components/views/AdminPanel/AccountUsageList', () => ({
  AccountUsageList: () => <div data-testid='account-usage-list' />,
}));

jest.mock('@auto-drive/ui', () => ({
  ...jest.requireActual<typeof import('@auto-drive/ui')>('@auto-drive/ui'),
  Button: ({ children, ...rest }: ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button {...rest}>{children}</button>
  ),
}));

const renderAdminCredits = () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
  render(
    <QueryClientProvider client={client}>
      <AdminCredits />
    </QueryClientProvider>,
  );
  return client;
};

describe('AdminCredits OverCapPanel error handling (#1015)', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    getCreditEconomics.mockResolvedValue({
      totalActiveUploadBytes: '0',
      totalActiveDownloadBytes: '0',
      totalExpiringUploadBytes: '0',
      totalExpiringDownloadBytes: '0',
      activeBatchCount: 0,
      expiringBatchCount: 0,
    } as CreditEconomics);
    getAdminCreditBatches.mockResolvedValue([]);
  });

  it('shows an error alert instead of "all payments resolved" when getOverCapIntents fails', async () => {
    getOverCapIntents.mockRejectedValue(new Error('404 Not Found'));

    renderAdminCredits();

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Failed to load over-cap intents');
    expect(
      screen.queryByText(/No over-cap intents — all payments resolved/i),
    ).toBeNull();
  });

  it('shows the empty message when getOverCapIntents succeeds with an empty array', async () => {
    getOverCapIntents.mockResolvedValue([]);

    renderAdminCredits();

    expect(
      await screen.findByText(/No over-cap intents — all payments resolved/i),
    ).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });
  it('keeps the last results and reprocess action when a refresh fails', async () => {
    const intent: OverCapIntent = {
      id: 'intent-12345',
      userPublicId: 'user-123',
      status: 'OVER_CAP',
      shannonsPerByte: '1',
    };
    getOverCapIntents
      .mockResolvedValueOnce([intent])
      .mockRejectedValue(new Error('Refresh failed'));
    reprocessIntent.mockResolvedValue(undefined);

    const client = renderAdminCredits();
    await screen.findByRole('button', { name: 'Reprocess' });
    await client.invalidateQueries({ queryKey: ['adminOverCapIntents'] });

    expect((await screen.findByRole('alert')).textContent).toContain(
      'Failed to refresh over-cap intents',
    );
    expect(screen.getByText(/intent-12345/)).toBeTruthy();
    expect(screen.queryByText(/all payments resolved/i)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Reprocess' }));
    await waitFor(() =>
      expect(reprocessIntent).toHaveBeenCalledWith(intent.id),
    );
  });
});
