import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { NextRequest } from 'next/server';

const mockGetToken = jest.fn<() => Promise<object | null>>();

jest.mock('next-auth/jwt', () => ({ getToken: mockGetToken }));
jest.mock('services/auth/jwt', () => ({ checkAuth: jest.fn() }));
jest.mock('../../src/app/api/auth/[...nextauth]/jwt', () => ({
  refreshAccessToken: jest.fn(),
}));

import { middleware } from '../../src/middleware';

const open = async (path: string) => {
  const response = await middleware(
    new NextRequest(`https://drive.example${path}`),
  );
  const location = response.headers.get('location');
  return location && new URL(location);
};

describe('opening the Trash', () => {
  beforeEach(() => jest.clearAllMocks());

  it('asks a signed-out visitor to sign in, then returns to the same page', async () => {
    mockGetToken.mockResolvedValue(null);
    const target = await open('/mainnet/drive/trash?page=3&limit=10');

    expect(target?.pathname).toBe('/mainnet/drive/global');
    expect(target?.searchParams.get('callbackUrl')).toBe(
      '/mainnet/drive/trash?page=3&limit=10',
    );
  });

  it('lets a signed-in user through', async () => {
    mockGetToken.mockResolvedValue({ authUserId: 'id' });

    expect(await open('/mainnet/drive/trash?page=3')).toBeNull();
  });
});
