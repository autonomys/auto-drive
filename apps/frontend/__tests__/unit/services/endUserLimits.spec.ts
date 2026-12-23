/**
 * The bodies the organization overview sends to set what a partner's end users
 * can upload. The backend validates them strictly, and switching the daily
 * limit off needs its acknowledgement in the same body.
 */

jest.mock('@autonomys/auto-drive', () => ({
  createAutoDriveApi: jest.fn(),
}));

jest.mock('utils/auth', () => ({
  getAuthSession: jest.fn(),
}));

jest.mock('utils/file', () => ({
  uploadFileContent: jest.fn(),
}));

import { createApiService } from '../../../src/services/api';
import { getAuthSession } from 'utils/auth';

const api = createApiService({
  apiBaseUrl: 'https://api.test',
  downloadApiUrl: 'https://download.test',
});

const fetchMock = jest.fn();

beforeEach(() => {
  jest.clearAllMocks();
  (
    getAuthSession as jest.MockedFunction<typeof getAuthSession>
  ).mockResolvedValue({
    authProvider: 'google',
    accessToken: 'token',
  } as unknown as Awaited<ReturnType<typeof getAuthSession>>);
  fetchMock.mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => ({}),
  });
  global.fetch = fetchMock as unknown as typeof fetch;
});

// The one request made: where it went, how, and its parsed body.
const sent = () => {
  const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
  return { url, method: init.method, body: JSON.parse(init.body as string) };
};

describe('end-user limit requests', () => {
  it('sends the per-person maximum as a number', async () => {
    await api.setMaxEndUserQuota('org/1', 1024);
    expect(sent()).toEqual({
      url: 'https://api.test/organizations/org%2F1/max-end-user-quota',
      method: 'PUT',
      body: { maxEndUserQuotaBytes: 1024 },
    });
  });

  it('sends the per-person default, or null to follow the maximum', async () => {
    await api.setDefaultEndUserQuota('org', 512);
    await api.setDefaultEndUserQuota('org', null);
    const bodies = fetchMock.mock.calls.map(([, init]) =>
      JSON.parse((init as RequestInit).body as string),
    );
    expect(bodies).toEqual([
      { defaultEndUserQuotaBytes: 512 },
      { defaultEndUserQuotaBytes: null },
    ]);
    expect(sent().url).toBe(
      'https://api.test/organizations/org/default-end-user-quota',
    );
  });

  it('sends a daily limit alone, and the acknowledgement only to switch it off', async () => {
    await api.setDailyUploadLimit('org', 0);
    await api.setDailyUploadLimit('org', null);
    const bodies = fetchMock.mock.calls.map(([, init]) =>
      JSON.parse((init as RequestInit).body as string),
    );
    expect(bodies).toEqual([
      { dailyUploadLimitBytes: 0 },
      { dailyUploadLimitBytes: null, acknowledgeNoDailyLimit: true },
    ]);
    expect(sent()).toMatchObject({
      url: 'https://api.test/organizations/org/daily-upload-limit',
      method: 'PUT',
    });
  });
});

it('asks for a page of the end users', async () => {
  await api.getOrganizationEndUsers('org/1', 25, 50, 'a&b');
  expect(fetchMock).toHaveBeenCalledWith(
    'https://api.test/organizations/org%2F1/end-users?limit=25&offset=50&search=a%26b',
    expect.objectContaining({ method: 'GET' }),
  );
});
