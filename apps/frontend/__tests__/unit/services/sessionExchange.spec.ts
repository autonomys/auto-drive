import jwt from 'jsonwebtoken';
import {
  generateAccessToken,
  invalidateRefreshToken,
  refreshAccessToken,
} from '../../../src/app/api/auth/[...nextauth]/jwt';

const SECRET_HEADER = 'x-session-exchange-secret';

const accessToken = jwt.sign(
  { oauthProvider: 'google', oauthUserId: '123' },
  'secret',
  { expiresIn: '1h' },
);

describe('Session exchange', () => {
  let fetchMock: jest.SpyInstance;

  beforeEach(() => {
    process.env.SESSION_EXCHANGE_SECRET = 'shared-secret';
    fetchMock = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () =>
        Response.json(
          { accessToken },
          { headers: { 'set-cookie': 'refreshToken=refresh; HttpOnly' } },
        ),
      );
  });

  afterEach(() => {
    jest.restoreAllMocks();
    delete process.env.SESSION_EXCHANGE_SECRET;
  });

  const sentRequest = () => {
    const [url, { method, headers }] = fetchMock.mock.lastCall;
    return { url, method, headers: new Headers(headers) };
  };

  const signIn = (provider: string) =>
    generateAccessToken({
      provider,
      userId: '123',
      oauthAccessToken: 'provider-token',
    });

  it.each(['google', 'discord', 'github', 'web3-wallet'])(
    'sends the shared secret with a %s sign-in',
    async (provider) => {
      const session = await signIn(provider);

      const { url, method, headers } = sentRequest();
      expect(url).toMatch(/\/users\/@me\/accessToken$/);
      expect(method).toBe('POST');
      expect(headers.get('x-auth-provider')).toBe(provider);
      expect(headers.get('authorization')).toBe('Bearer provider-token');
      expect(headers.get(SECRET_HEADER)).toBe('shared-secret');
      expect(session).toMatchObject({
        accessToken,
        refreshToken: 'refresh',
        underlyingProvider: provider,
      });
      expect(JSON.stringify(session)).not.toContain('shared-secret');
    },
  );

  it('sends no secret header when none is configured', async () => {
    delete process.env.SESSION_EXCHANGE_SECRET;

    await signIn('google');

    expect(sentRequest().headers.has(SECRET_HEADER)).toBe(false);
  });

  it('sends the secret with no other request', async () => {
    await refreshAccessToken({
      underlyingUserId: '123',
      underlyingProvider: 'google',
      refreshToken: 'refresh',
    });
    expect(sentRequest().url).toMatch(/\/users\/@me\/refreshToken$/);
    expect(sentRequest().headers.has(SECRET_HEADER)).toBe(false);

    await invalidateRefreshToken({ refreshToken: 'refresh' });
    expect(sentRequest().url).toMatch(/\/users\/@me\/invalidateToken$/);
    expect(sentRequest().headers.has(SECRET_HEADER)).toBe(false);
  });
});
