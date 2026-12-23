/** @jest-environment jsdom */
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { act, render, waitFor } from '@testing-library/react';
import {
  ApolloClient,
  ApolloLink,
  ApolloProvider,
  InMemoryCache,
  Observable,
} from '@apollo/client';

const mockDownload =
  jest.fn<(options: { metadata: { dataCid: string } }) => Promise<void>>();
const mockToastError = jest.fn();
const onClose = jest.fn();
const mockNetwork = { network: { id: 'mainnet' } };
const mockUpdateAsyncDownloads = jest.fn();

jest.mock('contexts/network', () => ({ useNetwork: () => mockNetwork }));
jest.mock('services/objectDownloadFlow', () => ({
  runObjectDownloadFlow: mockDownload,
  ObjectDownloadAbortedError: class extends Error {},
}));
jest.mock('../../../src/components/organisms/UserAsyncDownloads/state', () => ({
  useUserAsyncDownloadsStore: () => mockUpdateAsyncDownloads,
}));
jest.mock('utils/file', () => ({ InvalidDecryptKey: class extends Error {} }));
jest.mock('react-hot-toast', () => ({
  __esModule: true,
  default: { error: mockToastError, success: jest.fn(), dismiss: jest.fn() },
}));
jest.mock('@auto-drive/models', () =>
  jest.requireActual('../../../../../packages/models/src/objects/object'),
);
jest.mock('@auto-drive/ui', () => ({ Button: () => null }));

import { ObjectDownloadModal } from '../../../src/components/molecules/ObjectDownloadModal';
import { GetMetadataByHeadCidDocument } from '../../../gql/graphql';

let stored: string[] = [];
let failing = false;

const lookup = new ApolloLink(
  ({ variables: { headCid } }) =>
    new Observable((observer) => {
      if (failing) {
        observer.error(new Error('Failed to fetch'));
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

const newClient = () =>
  new ApolloClient({
    cache: new InMemoryCache({ addTypename: false }),
    link: lookup,
  });

const openModal = (client = newClient()) => {
  const ui = (cid: string | null) => (
    <ApolloProvider client={client}>
      <ObjectDownloadModal cid={cid} onClose={onClose} />
    </ApolloProvider>
  );
  const { rerender } = render(ui(null));
  return async (cid: string | null) => {
    rerender(ui(cid));
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 20)));
  };
};

const downloaded = () =>
  mockDownload.mock.calls.map(([{ metadata }]) => metadata.dataCid);

beforeEach(() => {
  jest.clearAllMocks();
  mockDownload.mockResolvedValue();
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
  stored = [];
  failing = false;
});

describe('download window', () => {
  it('says the file was not found and closes when the lookup finds nothing', async () => {
    const open = openModal();

    await open('cid-1');

    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(mockToastError.mock.calls[0][0]).toBe('File not found');
    expect(downloaded()).toEqual([]);
  });

  it('says the download failed and closes when the lookup fails', async () => {
    stored = ['cid-1'];
    failing = true;
    const open = openModal();

    await open('cid-1');

    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(mockToastError.mock.calls[0][0]).toBe(
      'Download failed. Please try again.',
    );
    expect(downloaded()).toEqual([]);
  });

  it('leaves the cached lookup that other windows read when the file is not found', async () => {
    const lookupOf = {
      query: GetMetadataByHeadCidDocument,
      variables: { headCid: 'cid-1' },
    };
    stored = ['cid-1'];
    const client = newClient();
    await client.query(lookupOf);
    const open = openModal(client);

    stored = [];
    await open('cid-1');

    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(client.readQuery(lookupOf)?.metadata).toHaveLength(1);
  });

  it('downloads a file that was restored after a lookup found nothing', async () => {
    const open = openModal();
    await open('cid-1');
    await open(null);

    stored = ['cid-1'];
    await open('cid-1');

    await waitFor(() => expect(downloaded()).toEqual(['cid-1']));
  });

  it('downloads the same file each time it is opened', async () => {
    stored = ['cid-1'];
    const open = openModal();

    await open('cid-1');
    await open(null);
    expect(downloaded()).toEqual(['cid-1']);
    await open('cid-1');

    await waitFor(() => expect(downloaded()).toEqual(['cid-1', 'cid-1']));
  });
});
