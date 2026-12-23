import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { isNotFoundError } from 'next/dist/client/components/not-found';
import { getServerSession } from 'next-auth';

type Page = (props: {
  params: { chain: 'mainnet'; cid: string };
}) => Promise<unknown>;

const mockQuery = jest.fn<() => Promise<{ data: { metadata: unknown[] } }>>();
const mockView = () => null;

jest.mock('services/gql', () => ({
  createGQLClientByNetwork: () => ({ query: mockQuery }),
}));
jest.mock('next-auth', () => ({ getServerSession: jest.fn() }));
jest.mock('@auto-drive/models', () =>
  jest.requireActual('../../../../../packages/models/src/objects/object'),
);
jest.mock('@/components/views/PublicFileDetails', () => ({
  PublicFileDetails: mockView,
}));
jest.mock('@/components/organisms/ObjectDetails', () => ({
  ObjectDetails: mockView,
}));
jest.mock('@/components/views/FileSystem', () => ({ FS: mockView }));
jest.mock('@/components/layouts/UserProtectedLayout', () => ({
  UserProtectedLayout: mockView,
}));

import ExplorerPage from '../../../src/app/[chain]/explorer/[cid]/page';
import MetadataPage from '../../../src/app/[chain]/drive/metadata/[cid]/page';
import FolderPage from '../../../src/app/[chain]/drive/fs/[cid]/page';

const row = {
  // eslint-disable-next-line camelcase
  head_cid: 'cid-1',
  // eslint-disable-next-line camelcase
  created_at: '2026-01-01T00:00:00',
  metadata: { type: 'folder', dataCid: 'cid-1', name: 'photos', children: [] },
  tags: null,
};

describe.each<[string, Page, boolean]>([
  ['explorer/[cid]', ExplorerPage as Page, false],
  ['drive/metadata/[cid], signed out', MetadataPage as Page, false],
  ['drive/metadata/[cid], signed in', MetadataPage as Page, true],
  ['drive/fs/[cid]', FolderPage as Page, true],
])('%s', (_name, page, signedIn) => {
  const open = () => page({ params: { chain: 'mainnet', cid: 'cid-1' } });

  beforeEach(() => {
    jest
      .mocked(getServerSession)
      .mockResolvedValue(signedIn ? { expires: '' } : null);
  });

  it('shows the object', async () => {
    mockQuery.mockResolvedValue({ data: { metadata: [row] } });

    expect(JSON.stringify(await open())).toContain('"cid":"cid-1"');
  });

  it('shows the not found page when there is no such object', async () => {
    mockQuery.mockResolvedValue({ data: { metadata: [] } });

    const error = await open().catch((e: unknown) => e);

    expect(isNotFoundError(error)).toBe(true);
  });
});
