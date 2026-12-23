/** @jest-environment jsdom */
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { persistQueryClientSave } from '@tanstack/react-query-persist-client';
import type { ButtonHTMLAttributes } from 'react';
import {
  OrganizationRole,
  type ListedPartnerEndUser,
  type OrganizationOverview,
  type UsageReport,
} from '@auto-drive/models';
import toast from 'react-hot-toast';
import { OrganizationEndUsers } from '../../../src/components/views/Organization/OrganizationEndUsers';
import { UsageReportView } from '../../../src/components/views/UsageReport';
import { queryPersistOptions } from '../../../src/utils/queryPersistence';
import { QUERY_CACHE_STORAGE_KEY } from '../../../src/utils/sessionScope';

const setMaxEndUserQuota =
  jest.fn<(organizationId: string, bytes: number) => Promise<unknown>>();
const setDefaultEndUserQuota =
  jest.fn<(organizationId: string, bytes: number | null) => Promise<unknown>>();
const setDailyUploadLimit =
  jest.fn<(organizationId: string, bytes: number | null) => Promise<unknown>>();
const getOrganizationEndUsers =
  jest.fn<
    (
      organizationId: string,
      limit: number,
      offset: number,
      search: string,
    ) => Promise<{ endUsers: ListedPartnerEndUser[]; totalCount: number }>
  >();
const getUsageReport = jest.fn<() => Promise<UsageReport>>();
const api = {
  setMaxEndUserQuota,
  setDefaultEndUserQuota,
  setDailyUploadLimit,
  getOrganizationEndUsers,
  getUsageReport,
};

jest.mock('../../../src/contexts/network', () => ({
  useNetwork: () => ({ api, network: { id: 'mainnet' } }),
}));
jest.mock('react-hot-toast', () => ({
  __esModule: true,
  default: { success: jest.fn(), error: jest.fn() },
}));
jest.mock('@auto-drive/ui', () => ({
  ...jest.requireActual<typeof import('@auto-drive/ui')>('@auto-drive/ui'),
  Button: ({
    children,
    onClick,
    disabled,
    type,
  }: ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button onClick={onClick} disabled={disabled} type={type}>
      {children}
    </button>
  ),
}));

const GiB = 1024 ** 3;
const organizationId = 'partner-org';

// A partner whose admins haven't set anything yet.
const overview = (
  changes: Partial<OrganizationOverview> = {},
): OrganizationOverview => ({
  id: organizationId,
  name: 'Partner',
  accountId: 'account',
  viewerRole: OrganizationRole.Admin,
  canManageMembers: true,
  members: [],
  credits: {
    purchasedBytesRemaining: '0',
    purchasedNextExpiry: null,
    freeCreditBytesRemaining: '0',
    monthlyFreeUploadBytes: '0',
    monthlyFreeBytesRemaining: '0',
    oneTimeFreeBytesRemaining: '0',
    oneTimeFreeBytesGranted: '0',
    oneTimeFreeGrantCount: 0,
    oneTimeFreeNextExpiry: null,
    maxPurchasedBytes: '0',
    creditExpiryDays: 365,
  },
  activeEndUserCount: 1234,
  maxEndUsers: 10000,
  canSetEndUserLimits: true,
  maxEndUserQuotaBytes: '0',
  defaultEndUserQuotaBytes: null,
  dailyUploadLimitBytes: null,
  dailyUploadLimitOff: false,
  ...changes,
});

const onChanged = jest.fn<() => Promise<unknown>>();

const newClient = () =>
  new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });

const renderEndUsers = (value: OrganizationOverview, client = newClient()) =>
  render(
    <QueryClientProvider client={client}>
      <OrganizationEndUsers overview={value} onChanged={onChanged} />
    </QueryClientProvider>,
  );

// The card of one setting.
const setting = (title: string) =>
  within(screen.getByText(title).closest('.rounded-lg') as HTMLElement);

const type = (title: string, amount: string) =>
  fireEvent.change(setting(title).getByRole('textbox'), {
    target: { value: amount },
  });

describe('organization end users', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    setMaxEndUserQuota.mockResolvedValue({});
    setDefaultEndUserQuota.mockResolvedValue({});
    setDailyUploadLimit.mockResolvedValue({});
    getOrganizationEndUsers.mockResolvedValue({ endUsers: [], totalCount: 0 });
    onChanged.mockResolvedValue(undefined);
  });

  it('shows the active end users against the cap, and what is missing', () => {
    renderEndUsers(overview());

    expect(screen.getByText((1234).toLocaleString())).toBeTruthy();
    expect(
      screen.getByText(
        new RegExp(`of at most ${(10000).toLocaleString()} end users`),
      ),
    ).toBeTruthy();
    const notice = screen.getByRole('status');
    expect(notice.textContent).toMatch(/^End users can.t upload yet\./);
    expect(
      within(notice)
        .getAllByRole('listitem')
        .map((item) => item.textContent),
    ).toEqual([
      'a per-person maximum above 0',
      'a daily upload limit (or switch it off)',
    ]);
  });

  it('says nothing is missing once both are set, or the limit is off', () => {
    const { rerender } = renderEndUsers(
      overview({
        maxEndUserQuotaBytes: String(GiB),
        dailyUploadLimitBytes: String(100 * GiB),
      }),
    );
    expect(screen.queryByRole('status')).toBeNull();

    rerender(
      <QueryClientProvider client={new QueryClient()}>
        <OrganizationEndUsers
          overview={overview({
            maxEndUserQuotaBytes: String(GiB),
            dailyUploadLimitOff: true,
          })}
          onChanged={onChanged}
        />
      </QueryClientProvider>,
    );
    expect(screen.queryByRole('status')).toBeNull();
    expect(setting('Daily upload limit').getByText('Off')).toBeTruthy();
  });

  it('shows members the limits without letting them change them', () => {
    renderEndUsers(
      overview({
        viewerRole: OrganizationRole.Member,
        canManageMembers: false,
        canSetEndUserLimits: false,
        maxEndUserQuotaBytes: String(2 * GiB),
        defaultEndUserQuotaBytes: String(GiB),
      }),
    );

    expect(setting('Per-person maximum').getByText('2 GB')).toBeTruthy();
    expect(setting('Per-person default').getByText('1 GB')).toBeTruthy();
    expect(setting('Daily upload limit').getByText('Not set')).toBeTruthy();
    expect(screen.queryAllByRole('textbox')).toHaveLength(0);
    expect(screen.queryByText('Switch off')).toBeNull();
    expect(screen.getByRole('status').textContent).toContain(
      'Admins of the organization still need to set',
    );
  });

  it('lets an admin set the maximum, saying what to set first', async () => {
    const expectHint = (
      changes: Partial<OrganizationOverview>,
      hint: RegExp,
    ) => {
      const { unmount } = renderEndUsers(overview(changes));
      expect(setting('Per-person maximum').getByText(hint)).toBeTruthy();
      unmount();
    };
    // At first setup the default can't go above a maximum of 0.
    expectHint({}, /^Set the maximum, then the default, then/);
    expectHint(
      { dailyUploadLimitBytes: String(GiB) },
      /set the default to 0 first/,
    );
    expectHint(
      { maxEndUserQuotaBytes: String(GiB) },
      /^Set the per-person default first/,
    );
    expectHint(
      {
        maxEndUserQuotaBytes: String(2 * GiB),
        defaultEndUserQuotaBytes: String(GiB),
      },
      /stays at the default of 1 GB, or gets the maximum if/,
    );

    renderEndUsers(overview());
    type('Per-person maximum', '1.5');
    fireEvent.click(setting('Per-person maximum').getByText('Save'));

    await waitFor(() =>
      expect(setMaxEndUserQuota).toHaveBeenCalledWith(
        organizationId,
        1.5 * GiB,
      ),
    );
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
  });

  it('keeps the default at most the maximum, and lets an admin clear it', async () => {
    renderEndUsers(
      overview({
        maxEndUserQuotaBytes: String(2 * GiB),
        defaultEndUserQuotaBytes: String(GiB),
      }),
    );
    type('Per-person default', '3');
    expect(
      setting('Per-person default').getByText(
        'At most the per-person maximum, 2 GB.',
      ),
    ).toBeTruthy();
    expect(
      (setting('Per-person default').getByText('Save') as HTMLButtonElement)
        .disabled,
    ).toBe(true);

    fireEvent.click(
      setting('Per-person default').getByText('Follow the maximum'),
    );
    await waitFor(() =>
      expect(setDefaultEndUserQuota).toHaveBeenCalledWith(organizationId, null),
    );
    expect(setDefaultEndUserQuota).toHaveBeenCalledTimes(1);
  });

  it('switches the daily limit off only after the admin confirms', async () => {
    const confirm = jest.spyOn(window, 'confirm').mockReturnValue(false);
    renderEndUsers(overview({ dailyUploadLimitBytes: String(100 * GiB) }));

    fireEvent.click(screen.getByText('Switch off'));
    expect(confirm.mock.calls[0][0]).toContain('runaway spend');
    expect(setDailyUploadLimit).not.toHaveBeenCalled();

    confirm.mockReturnValue(true);
    fireEvent.click(screen.getByText('Switch off'));
    await waitFor(() =>
      expect(setDailyUploadLimit).toHaveBeenCalledWith(organizationId, null),
    );
    expect(setDailyUploadLimit).toHaveBeenCalledTimes(1);

    type('Daily upload limit', '50');
    fireEvent.click(setting('Daily upload limit').getByText('Save'));
    await waitFor(() =>
      expect(setDailyUploadLimit).toHaveBeenLastCalledWith(
        organizationId,
        50 * GiB,
      ),
    );
  });

  it('shows a default above a lowered maximum as capped', () => {
    renderEndUsers(
      overview({
        maxEndUserQuotaBytes: String(GiB),
        defaultEndUserQuotaBytes: String(2 * GiB),
      }),
    );

    expect(setting('Per-person default').getByText('1 GB')).toBeTruthy();
    expect(
      setting('Per-person default').getByText(/Capped at the maximum/),
    ).toBeTruthy();
  });

  it('calls what is missing setup while no end user is enrolled', () => {
    renderEndUsers(overview({ activeEndUserCount: 0 }));

    expect(screen.getByRole('status').textContent).toMatch(
      /^Before end users can upload, set:/,
    );
  });

  it('calls what is missing setup when the end users could not be counted', () => {
    renderEndUsers(overview({ activeEndUserCount: null }));

    expect(screen.getByRole('status').textContent).toMatch(
      /^Before end users can upload, set:/,
    );
  });

  it("says why an amount can't be saved, and shows a refused save", async () => {
    setMaxEndUserQuota.mockRejectedValue(new Error('Refused by the backend'));
    renderEndUsers(overview());

    for (const [amount, reason] of [
      ['1,5', 'Enter an amount in numbers, such as 1.5.'],
      ['-1', 'Enter 0 or more.'],
      // 8,192 TB, typed in GB.
      [String(8192 * 1024), 'Enter less than 8,192 TB.'],
    ]) {
      type('Per-person maximum', amount);
      expect(setting('Per-person maximum').getByText(reason)).toBeTruthy();
      expect(
        (setting('Per-person maximum').getByText('Save') as HTMLButtonElement)
          .disabled,
      ).toBe(true);
    }

    type('Per-person maximum', '2');
    fireEvent.click(setting('Per-person maximum').getByText('Save'));
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('Refused by the backend'),
    );
    expect(onChanged).not.toHaveBeenCalled();
  });

  it('locks every setting while one saves, until the overview reloads', async () => {
    let saveDone = (): void => undefined;
    setDefaultEndUserQuota.mockReturnValue(
      new Promise((resolve) => (saveDone = () => resolve({}))),
    );
    let reloadDone = (): void => undefined;
    onChanged.mockReturnValue(
      new Promise((resolve) => (reloadDone = () => resolve(undefined))),
    );
    renderEndUsers(
      overview({
        maxEndUserQuotaBytes: String(2 * GiB),
        defaultEndUserQuotaBytes: String(GiB),
        dailyUploadLimitBytes: String(100 * GiB),
      }),
    );
    const buttons = () =>
      ['Save', 'Follow the maximum', 'Switch off'].flatMap((name) =>
        screen.queryAllByText(name).map((b) => b as HTMLButtonElement),
      );
    const disabled = () => buttons().map((b) => b.disabled);

    // The admin follows the hint: the default first, then the maximum.
    type('Per-person default', '0');
    type('Per-person maximum', '3');
    expect(disabled()).toEqual([false, false, false, false, false]);
    fireEvent.click(setting('Per-person default').getByText('Save'));

    await waitFor(() =>
      expect(setting('Per-person default').getByText('Saving…')).toBeTruthy(),
    );
    expect(disabled()).toEqual([true, true, true, true]);
    expect((screen.getByText('Saving…') as HTMLButtonElement).disabled).toBe(
      true,
    );
    fireEvent.submit(
      setting('Per-person maximum')
        .getByRole('textbox')
        .closest('form') as HTMLFormElement,
    );
    expect(setMaxEndUserQuota).not.toHaveBeenCalled();

    // Saved, but the overview (and the hint) doesn't show it yet.
    saveDone();
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect(screen.queryByText('Saving…')).toBeTruthy();

    reloadDone();
    await waitFor(() => expect(screen.queryByText('Saving…')).toBeNull());
    expect(disabled().every((d) => !d)).toBe(true);
  });

  it('renders an overview cached before the end-user count existed', () => {
    const cached = overview() as Partial<OrganizationOverview>;
    delete cached.activeEndUserCount;
    delete cached.maxEndUsers;
    delete cached.canSetEndUserLimits;

    renderEndUsers(cached as OrganizationOverview);

    expect(screen.getByText('End users')).toBeTruthy();
    expect(screen.queryByText(/of at most/)).toBeNull();
    expect(screen.queryAllByRole('textbox')).toHaveLength(0);
    expect(screen.getByRole('status').textContent).toMatch(
      /^Before end users can upload/,
    );
  });

  describe('the list of end users', () => {
    const endUser = (
      n: number,
      changes: Partial<ListedPartnerEndUser> = {},
    ): ListedPartnerEndUser => ({
      address: `0x${String(n).padStart(40, '0')}`,
      publicId: `public-${n}`,
      customerReference: `customer-${n}`,
      uploadQuotaBytes: null,
      createdAt: '2026-12-16T12:00:00.000Z',
      removedAt: null,
      closedAt: null,
      uploadedBytes: 0,
      ...changes,
    });
    // The cells of one person's row, after their reference and address.
    const row = async (reference: string) =>
      within((await screen.findByText(reference)).closest('tr') as HTMLElement)
        .getAllByRole('cell')
        .slice(2)
        .map((cell) => cell.textContent);

    it("shows admins each person's use of their quota, and status", async () => {
      const at = '2026-12-17T12:00:00.000Z';
      getOrganizationEndUsers.mockResolvedValue({
        endUsers: [
          endUser(1, { uploadedBytes: GiB / 4 }),
          endUser(2, { uploadQuotaBytes: GiB, removedAt: at }),
          // Above a maximum that was lowered since.
          endUser(3, {
            uploadQuotaBytes: 5 * GiB,
            removedAt: at,
            closedAt: at,
          }),
        ],
        totalCount: 3,
      });
      renderEndUsers(
        overview({
          maxEndUserQuotaBytes: String(2 * GiB),
          defaultEndUserQuotaBytes: String(GiB / 2),
        }),
      );

      expect(await row('customer-1')).toEqual([
        '256 MB of 512 MB (default)',
        expect.stringMatching(/^Dec 16, 2026/),
        'Active',
      ]);
      expect(await row('customer-2')).toEqual([
        '0 B of 1 GB',
        expect.anything(),
        expect.stringMatching(/^Removed Dec 17, 2026/),
      ]);
      expect(await row('customer-3')).toEqual([
        '0 B of 2 GB (maximum)',
        expect.anything(),
        expect.stringMatching(/^Closed their account Dec 17, 2026/),
      ]);
      expect(screen.queryByText('Next')).toBeNull();
    });

    it('says who follows the maximum because no default is set', async () => {
      getOrganizationEndUsers.mockResolvedValue({
        endUsers: [endUser(1), endUser(2, { uploadQuotaBytes: GiB })],
        totalCount: 2,
      });
      renderEndUsers(overview({ maxEndUserQuotaBytes: String(2 * GiB) }));

      expect((await row('customer-1'))[0]).toBe('0 B of 2 GB (maximum)');
      expect((await row('customer-2'))[0]).toBe('0 B of 1 GB');
    });

    it('says who follows the maximum because it was lowered below the default', async () => {
      getOrganizationEndUsers.mockResolvedValue({
        endUsers: [endUser(1)],
        totalCount: 1,
      });
      renderEndUsers(
        overview({
          maxEndUserQuotaBytes: String(2 * GiB),
          defaultEndUserQuotaBytes: String(5 * GiB),
        }),
      );

      expect((await row('customer-1'))[0]).toBe('0 B of 2 GB (maximum)');
    });

    it('marks who is near their quota, at a 0 quota only once they upload', async () => {
      getOrganizationEndUsers.mockResolvedValue({
        endUsers: [
          endUser(1, { uploadQuotaBytes: GiB, uploadedBytes: 0.9 * GiB }),
          endUser(2, { uploadQuotaBytes: GiB, uploadedBytes: GiB / 2 }),
          endUser(3, { uploadQuotaBytes: 0 }),
          // Uploaded before their quota was lowered.
          endUser(4, { uploadQuotaBytes: 0, uploadedBytes: 1 }),
        ],
        totalCount: 4,
      });
      renderEndUsers(overview({ maxEndUserQuotaBytes: String(2 * GiB) }));
      const marked = async (reference: string) =>
        within(
          (await screen.findByText(reference)).closest('tr') as HTMLElement,
        )
          .getAllByRole('cell')[2]
          .className.includes('text-amber-600');

      expect(await marked('customer-1')).toBe(true);
      expect(await marked('customer-2')).toBe(false);
      expect(await marked('customer-3')).toBe(false);
      expect(await marked('customer-4')).toBe(true);
    });

    it('loads a page at a time', async () => {
      getOrganizationEndUsers.mockImplementation(async (_, limit, offset) => ({
        endUsers: Array.from({ length: Math.min(limit, 30 - offset) }, (_, i) =>
          endUser(offset + i + 1),
        ),
        totalCount: 30,
      }));
      renderEndUsers(overview());
      const button = (name: string) =>
        screen.getByText(name) as HTMLButtonElement;

      expect(await screen.findByText('customer-25')).toBeTruthy();
      expect(screen.queryByText('customer-26')).toBeNull();
      expect(button('Previous').disabled).toBe(true);

      fireEvent.click(button('Next'));
      expect(await screen.findByText('customer-30')).toBeTruthy();
      expect(screen.queryByText('customer-25')).toBeNull();
      expect(screen.getByText('26 to 30 of 30')).toBeTruthy();
      expect(button('Next').disabled).toBe(true);
      expect(getOrganizationEndUsers.mock.calls).toEqual([
        [organizationId, 25, 0, ''],
        [organizationId, 25, 25, ''],
      ]);
    });

    it('starts a search on its first page, and says when nobody matches', async () => {
      getOrganizationEndUsers.mockImplementation(
        async (_, limit, offset, search) =>
          search === 'nobody'
            ? { endUsers: [], totalCount: 0 }
            : { endUsers: [endUser(offset + 1)], totalCount: 30 },
      );
      renderEndUsers(overview());
      await screen.findByText('customer-1');
      fireEvent.click(screen.getByText('Next'));
      await screen.findByText('customer-26');

      const search = (value: string) =>
        fireEvent.change(screen.getByRole('searchbox'), { target: { value } });
      search(' customer ');
      expect(await screen.findByText('customer-1')).toBeTruthy();
      search('nobody');
      expect(await screen.findByText('No end user matches.')).toBeTruthy();

      expect(getOrganizationEndUsers.mock.calls).toEqual([
        [organizationId, 25, 0, ''],
        [organizationId, 25, 25, ''],
        [organizationId, 25, 0, 'customer'],
        [organizationId, 25, 0, 'nobody'],
      ]);
    });

    it('starts the full list on its first page again once the search is cleared', async () => {
      getOrganizationEndUsers.mockImplementation(
        async (_, limit, offset, search) =>
          search === 'nobody'
            ? { endUsers: [], totalCount: 0 }
            : { endUsers: [endUser(offset + 1)], totalCount: 30 },
      );
      renderEndUsers(overview());
      await screen.findByText('customer-1');
      fireEvent.click(screen.getByText('Next'));
      expect(await screen.findByText('26 to 30 of 30')).toBeTruthy();

      const search = (value: string) =>
        fireEvent.change(screen.getByRole('searchbox'), { target: { value } });
      search('nobody');
      expect(await screen.findByText('No end user matches.')).toBeTruthy();
      search('');

      expect(await screen.findByText('1 to 25 of 30')).toBeTruthy();
      expect(screen.getByText('customer-1')).toBeTruthy();
    });

    it('can go back from, or retry, a page that fails to load', async () => {
      const load = async (_: string, limit: number, offset: number) => ({
        endUsers: Array.from({ length: Math.min(limit, 30 - offset) }, (_, i) =>
          endUser(offset + i + 1),
        ),
        totalCount: 30,
      });
      let failing = true;
      getOrganizationEndUsers.mockImplementation((id, limit, offset) =>
        failing && offset > 0
          ? Promise.reject(new Error('Out of reach'))
          : load(id, limit, offset),
      );
      renderEndUsers(overview());

      await screen.findByText('customer-1');
      fireEvent.click(screen.getByText('Next'));
      await screen.findByText(/be loaded: Out of reach$/);
      fireEvent.click(screen.getByText('Previous'));
      expect(await screen.findByText('customer-1')).toBeTruthy();

      fireEvent.click(screen.getByText('Next'));
      await screen.findByText(/be loaded: Out of reach$/);
      failing = false;
      fireEvent.click(screen.getByText('Try again'));
      expect(await screen.findByText('customer-30')).toBeTruthy();
    });

    it("doesn't give the old rows the new page's range while it loads", async () => {
      const first = Array.from({ length: 25 }, (_, i) => endUser(i + 1));
      let loaded: (page: {
        endUsers: ListedPartnerEndUser[];
        totalCount: number;
      }) => void = () => {};
      getOrganizationEndUsers
        .mockResolvedValueOnce({ endUsers: first, totalCount: 26 })
        .mockReturnValueOnce(new Promise((resolve) => (loaded = resolve)));
      renderEndUsers(overview());

      expect(await screen.findByText('1 to 25 of 26')).toBeTruthy();
      fireEvent.click(screen.getByText('Next'));
      expect(await screen.findByText('Loading…')).toBeTruthy();
      expect(screen.getByText('customer-1')).toBeTruthy();
      expect(screen.queryByText(/of 26$/)).toBeNull();

      loaded({ endUsers: [endUser(26)], totalCount: 26 });
      expect(await screen.findByText('26 to 26 of 26')).toBeTruthy();
      expect(screen.queryByText('Loading…')).toBeNull();
    });

    it("doesn't keep the old rows under a new search while it loads", async () => {
      let loaded: (page: {
        endUsers: ListedPartnerEndUser[];
        totalCount: number;
      }) => void = () => {};
      getOrganizationEndUsers
        .mockResolvedValueOnce({ endUsers: [endUser(1)], totalCount: 1 })
        .mockReturnValueOnce(new Promise((resolve) => (loaded = resolve)));
      renderEndUsers(overview());

      await screen.findByText('customer-1');
      fireEvent.change(screen.getByRole('searchbox'), {
        target: { value: 'customer-2' },
      });
      expect(await screen.findByText('Loading…')).toBeTruthy();
      expect(screen.queryByText('customer-1')).toBeNull();

      loaded({ endUsers: [endUser(2)], totalCount: 1 });
      expect(await screen.findByText('customer-2')).toBeTruthy();
      expect(screen.queryByText('Loading…')).toBeNull();
    });

    it("stays out of the browser's storage, as does the usage report", async () => {
      getOrganizationEndUsers.mockResolvedValue({
        endUsers: [endUser(1)],
        totalCount: 1,
      });
      getUsageReport.mockResolvedValue({
        accountId: 'account',
        from: '2026-12-01T00:00:00.000Z',
        to: '2026-12-17T00:00:00.000Z',
        attributionStart: null,
        uploads: {
          count: 1,
          bytes: '1',
          freeTierBytes: '0',
          purchasedBytes: '1',
          freeCreditBytes: '0',
          unattributedBytes: '0',
          ai3Value: '0',
        },
        downloads: { count: 0, bytes: '0' },
        apiKeys: [],
        customerReferences: [
          {
            customerReference: 'customer-2',
            uploadCount: 1,
            uploadBytes: '1',
            purchasedBytes: '1',
            freeCreditBytes: '0',
            ai3Value: '0',
            downloadCount: 0,
            downloadBytes: '0',
          },
        ],
        purchases: [],
        freeCredits: [],
        freeCreditChanges: [],
        balance: null,
        freeCreditBalance: null,
      });
      const client = newClient();
      client.setQueryData(['other'], 'saved');
      renderEndUsers(overview(), client);
      render(
        <QueryClientProvider client={client}>
          <UsageReportView accountId='account' />
        </QueryClientProvider>,
      );
      await screen.findByText('customer-1');
      await screen.findByText('customer-2');

      // As the app saves it (contexts/web3.tsx).
      await persistQueryClientSave({
        queryClient: client,
        ...queryPersistOptions(),
      });
      const saved = localStorage.getItem(QUERY_CACHE_STORAGE_KEY);
      expect(saved).toContain('"other"');
      expect(saved).not.toContain('customer-');
    });

    it('is not loaded for members, whom the backend refuses', () => {
      renderEndUsers(overview({ canManageMembers: false }));

      expect(screen.queryByText('Enrolled')).toBeNull();
      expect(getOrganizationEndUsers).not.toHaveBeenCalled();
    });

    it("says when there is nobody, and when it can't be loaded", async () => {
      const { unmount } = renderEndUsers(overview());
      expect(
        await screen.findByText('Nobody has been enrolled yet.'),
      ).toBeTruthy();
      unmount();

      getOrganizationEndUsers.mockRejectedValue(new Error('Out of reach'));
      renderEndUsers(overview());
      expect(await screen.findByText(/be loaded: Out of reach$/)).toBeTruthy();
    });
  });
});
