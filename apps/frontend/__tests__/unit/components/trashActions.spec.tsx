/** @jest-environment jsdom */
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import type { ButtonHTMLAttributes } from 'react';
import type { ObjectSummary } from '@auto-drive/models';

const mockQuery = jest.fn(async () => ({ data: {} }));

jest.mock('contexts/network', () => ({
  useNetwork: () => ({ gql: { query: mockQuery }, network: { id: 'mainnet' } }),
}));
jest.mock('next/navigation', () => ({
  usePathname: () => '/mainnet/drive/trash',
  useRouter: () => ({ replace: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock('@auto-drive/models', () =>
  jest.requireActual('../../../../../packages/models/src/objects/object'),
);
jest.mock('@auto-drive/ui', () => ({
  ...jest.requireActual<typeof import('@auto-drive/ui')>('@auto-drive/ui'),
  Button: ({ children, onClick }: ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button onClick={onClick}>{children}</button>
  ),
}));
jest.mock('../../../src/components/views/TrashFiles/utils', () => ({
  objectSummaryFromTrashedFilesQuery: () => [trashedFolder],
}));
jest.mock('../../../src/components/molecules/ObjectShareModal', () => ({
  ObjectShareModal: () => null,
}));
jest.mock('../../../src/components/molecules/ObjectDeleteModal', () => ({
  ObjectDeleteModal: () => null,
}));
jest.mock('../../../src/components/molecules/ObjectDownloadModal', () => ({
  ObjectDownloadModal: () => null,
}));
jest.mock('../../../src/components/molecules/BulkObjectDownloadModal', () => ({
  BulkObjectDownloadModal: () => null,
}));
jest.mock('../../../src/components/molecules/ObjectRestoreModal', () => ({
  ObjectRestoreModal: () => null,
}));
jest.mock('../../../src/components/molecules/ObjectReportModal', () => ({
  ObjectReportModal: () => null,
}));

import { TrashFiles } from '../../../src/components/views/TrashFiles';
import { useFileTableState } from '../../../src/components/organisms/FileTable/state';

const trashedFolder = {
  headCid: 'folder-cid',
  name: 'trashed-folder',
  type: 'folder',
  tags: [],
  size: '2',
  owners: [],
  children: [
    {
      cid: 'child-cid',
      name: 'trashed-child.txt',
      type: 'file',
      totalSize: '2',
    },
  ],
  createdAt: null,
  publishedObjectId: null,
  uploadState: {
    uploadedNodes: 1,
    totalNodes: 1,
    archivedNodes: 0,
    minimumBlockDepth: null,
    maximumBlockDepth: null,
  },
  status: 'Archived',
} as unknown as ObjectSummary;

const initialState = useFileTableState.getState();

describe('Trash', () => {
  beforeEach(() => {
    useFileTableState.setState(initialState, true);
  });

  it('offers no download for a trashed folder, its files or a selection', async () => {
    render(<TrashFiles />);
    const row = (await screen.findByText('trashed-folder')).closest('tr')!;
    const buttons = within(row).getAllByRole('button');

    fireEvent.click(buttons[0]);
    await waitFor(() => screen.getByText('trashed-child.txt'));
    fireEvent.click(within(row).getByRole('checkbox'));
    await waitFor(() => screen.getByText('1 files selected'));
    fireEvent.click(buttons[buttons.length - 1]);
    await waitFor(() => screen.getByText('Restore'));

    expect(screen.queryAllByText('Download')).toEqual([]);
  });
});
