/** @jest-environment jsdom */
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import {
  ApolloClient,
  ApolloLink,
  ApolloProvider,
  InMemoryCache,
  Observable,
} from '@apollo/client';
import type { ReactElement, ReactNode } from 'react';

const mockDelete = jest.fn<(cid: string) => Promise<void>>();
const mockDownload =
  jest.fn<(options: { metadata: { dataCid: string } }) => Promise<void>>();
const mockNetwork = {
  network: { id: 'mainnet' },
  api: { markObjectAsDeleted: mockDelete },
};
const writeText = jest.fn<(text: string) => Promise<void>>();
const onClose = jest.fn();
const mockStoreAction = jest.fn();

jest.mock('contexts/network', () => ({ useNetwork: () => mockNetwork }));
jest.mock('services/objectDownloadFlow', () => ({
  runObjectDownloadFlow: mockDownload,
  ObjectDownloadAbortedError: class extends Error {},
}));
jest.mock('../../../src/components/organisms/UserAsyncDownloads/state', () => ({
  useUserAsyncDownloadsStore: () => mockStoreAction,
}));
jest.mock('utils/file', () => ({ InvalidDecryptKey: class extends Error {} }));
jest.mock('@auto-drive/models', () =>
  jest.requireActual('../../../../../packages/models/src/objects/object'),
);
jest.mock('@auto-drive/ui', () => ({
  ROUTES: {
    objectDetails: (chain: string, cid: string) =>
      `/${chain}/drive/metadata/${cid}`,
  },
  EXTERNAL_ROUTES: {},
  Button: ({
    children,
    onClick,
  }: {
    children: ReactNode;
    onClick?: () => void;
  }) => <button onClick={onClick}>{children}</button>,
}));

import { ObjectDeleteModal } from '../../../src/components/molecules/ObjectDeleteModal';
import { ObjectDownloadModal } from '../../../src/components/molecules/ObjectDownloadModal';
import { ObjectShareModal } from '../../../src/components/molecules/ObjectShareModal';

const stored = ['cid-1', 'cid-2'];
let answered: string[] = [];

const lookup = new ApolloLink(
  ({ variables: { headCid } }) =>
    new Observable((observer) => {
      answered.push(headCid);
      if (headCid === 'slow') return;
      if (headCid === 'failing') {
        observer.error(new Error('Service Unavailable'));
        return;
      }
      const metadata = stored.includes(headCid)
        ? [
            {
              // eslint-disable-next-line camelcase
              head_cid: headCid,
              // eslint-disable-next-line camelcase
              created_at: '2026-01-01T00:00:00',
              tags: null,
              metadata: {
                type: 'file',
                dataCid: headCid,
                name: `name of ${headCid}`,
                totalSize: '1',
              },
              maximumBlockDepth: [],
              minimumBlockDepth: [],
              publishedNodes: { aggregate: { count: 1 } },
              archivedNodes: { aggregate: { count: 1 } },
              totalNodes: { aggregate: { count: 1 } },
            },
          ]
        : [];
      observer.next({ data: { metadata } });
      observer.complete();
    }),
);

const openInTurn = async (
  modal: (cid: string | null) => ReactElement,
  cids: string[],
) => {
  const client = new ApolloClient({
    cache: new InMemoryCache({ addTypename: false }),
    link: lookup,
  });
  const ui = (cid: string | null) => (
    <ApolloProvider client={client}>{modal(cid)}</ApolloProvider>
  );
  const { rerender } = render(ui(null));
  for (const cid of cids) {
    rerender(ui(cid));
    await waitFor(() => expect(answered).toContain(cid));
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 20)));
    if (cid !== cids[cids.length - 1]) rerender(ui(null));
  }
};

beforeEach(() => {
  jest.clearAllMocks();
  mockDelete.mockResolvedValue();
  mockDownload.mockResolvedValue();
  // Apollo warns about an option that it sets itself.
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
  answered = [];
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText },
  });
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
});

describe('remove window', () => {
  const modal = (cid: string | null) => (
    <ObjectDeleteModal cid={cid} closeModal={onClose} />
  );

  it('removes the object that was clicked', async () => {
    await openInTurn(modal, ['cid-1', 'cid-2']);
    expect(screen.getByRole('heading').textContent).toContain('name of cid-2');

    fireEvent.click(screen.getByText('Remove'));

    expect(mockDelete.mock.calls).toEqual([['cid-2']]);
  });

  it('removes the first object when it is opened again', async () => {
    await openInTurn(modal, ['cid-1', 'cid-2', 'cid-1']);

    fireEvent.click(screen.getByText('Remove'));

    expect(mockDelete.mock.calls).toEqual([['cid-1']]);
  });

  it.each(['missing', 'slow', 'failing'])(
    'shows and removes nothing for a %s lookup',
    async (cid) => {
      await openInTurn(modal, ['cid-1', cid]);
      expect(screen.getByRole('heading').textContent).toBe('Remove ""');

      fireEvent.click(screen.getByText('Remove'));

      expect(mockDelete).not.toHaveBeenCalled();
    },
  );
});

describe('share window', () => {
  const modal = (cid: string | null) => (
    <ObjectShareModal cid={cid} closeModal={onClose} />
  );

  it('copies the link of the object that was clicked', async () => {
    await openInTurn(modal, ['cid-1', 'cid-2']);

    fireEvent.click(screen.getByText('Copy details link'));

    expect(writeText.mock.calls).toEqual([
      ['http://localhost/mainnet/drive/metadata/cid-2'],
    ]);
  });

  it.each(['missing', 'slow', 'failing'])(
    'shows and copies nothing for a %s lookup',
    async (cid) => {
      await openInTurn(modal, ['cid-1', cid]);
      expect(screen.getByRole('heading').textContent).toBe('Share ""');

      fireEvent.click(screen.getByText('Copy details link'));

      expect(writeText).not.toHaveBeenCalled();
    },
  );
});

describe('download window', () => {
  const modal = (cid: string | null) => (
    <ObjectDownloadModal cid={cid} onClose={onClose} />
  );
  const downloaded = () =>
    mockDownload.mock.calls.map(([{ metadata }]) => metadata.dataCid);

  it('downloads the object that was clicked', async () => {
    await openInTurn(modal, ['cid-1', 'cid-2']);

    expect(downloaded()).toEqual(['cid-1', 'cid-2']);
  });

  it('downloads nothing when the object is not found', async () => {
    await openInTurn(modal, ['missing']);

    expect(downloaded()).toEqual([]);
  });
});
