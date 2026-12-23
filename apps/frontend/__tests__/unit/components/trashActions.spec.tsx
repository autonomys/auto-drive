/** @jest-environment jsdom */
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from '@jest/globals';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import type { ButtonHTMLAttributes } from 'react';
import type { ObjectSummary } from '@auto-drive/models';

let trash: ObjectSummary[] = [];
let refused: string[] = [];

const mockQuery = jest.fn(
  async ({
    variables: { limit, offset, aggregateLimit },
  }: {
    variables: { limit: number; offset: number; aggregateLimit: number };
  }) => ({
    data: {
      rows: trash.slice(offset, offset + limit),
      // eslint-disable-next-line camelcase
      metadata_roots_aggregate: {
        aggregate: { count: Math.min(trash.length, aggregateLimit) },
      },
    },
  }),
);
const mockRestoreObject = jest.fn<(cid: string) => Promise<void>>();
const mockNetwork = {
  gql: { query: mockQuery },
  api: { restoreObject: mockRestoreObject },
  network: { id: 'mainnet' },
};
const mockRouter = { replace: jest.fn() };
const mockSearchParams = new URLSearchParams();
const mockToast = { success: jest.fn(), error: jest.fn() };

jest.mock('contexts/network', () => ({ useNetwork: () => mockNetwork }));
jest.mock('next/navigation', () => ({
  usePathname: () => '/mainnet/drive/trash',
  useRouter: () => mockRouter,
  useSearchParams: () => mockSearchParams,
}));
jest.mock('react-hot-toast', () => ({ __esModule: true, default: mockToast }));
jest.mock('@auto-drive/models', () =>
  jest.requireActual('../../../../../packages/models/src/objects/object'),
);
jest.mock('@auto-drive/ui', () => ({
  ...jest.requireActual<typeof import('@auto-drive/ui')>('@auto-drive/ui'),
  Button: ({
    children,
    onClick,
    disabled,
  }: ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button onClick={onClick} disabled={disabled}>
      {children}
    </button>
  ),
}));
jest.mock('../../../src/components/views/TrashFiles/utils', () => ({
  objectSummaryFromTrashedFilesQuery: ({ rows }: { rows: ObjectSummary[] }) =>
    rows,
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
jest.mock('../../../src/components/molecules/ObjectReportModal', () => ({
  ObjectReportModal: () => null,
}));

import type { User } from '@auto-drive/models';
import TrashPage from '../../../src/app/[chain]/drive/trash/page';
import { TrashFiles } from '../../../src/components/views/TrashFiles';
import {
  FileActionButtons,
  FileTable,
} from '../../../src/components/organisms/FileTable';
import { useFileTableState } from '../../../src/components/organisms/FileTable/state';
import { useUserStore } from '../../../src/globalStates/user';

const trashedFile = (name: string) =>
  ({
    headCid: `cid of ${name}`,
    name,
    type: 'file',
    tags: [],
    size: '2',
    owners: [],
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
  }) as unknown as ObjectSummary;

const trashedFolder = {
  ...trashedFile('trashed-folder'),
  type: 'folder',
  children: [
    {
      cid: 'child-cid',
      name: 'trashed-child.txt',
      type: 'file',
      totalSize: '2',
    },
  ],
} as unknown as ObjectSummary;

const initialState = useFileTableState.getState();

const rowOf = async (name: string) =>
  (await screen.findByText(name)).closest('tr')!;

const tick = async (...names: string[]) => {
  for (const name of names) {
    fireEvent.click(within(await rowOf(name)).getByRole('checkbox'));
  }
};

const tickedNames = () =>
  trash
    .map(({ name }) => name!)
    .filter((name) => {
      const row = screen.queryByText(name)?.closest('tr');
      return row && within(row).getByRole<HTMLInputElement>('checkbox').checked;
    });

const expandFolder = async () => {
  const row = await rowOf('trashed-folder');
  fireEvent.click(within(row).getAllByRole('button')[0]);
  return { row, childRow: await rowOf('trashed-child.txt') };
};

const openRowMenu = async (name: string) => {
  const buttons = within(await rowOf(name)).getAllByRole('button');
  fireEvent.click(buttons[buttons.length - 1]);
};

const confirmRestore = async () => {
  const dialog = await screen.findByRole('dialog');
  fireEvent.click(within(dialog).getByText('Restore'));
};

// Long enough for a window to fade out and for the list to reload after it.
const settle = async () => {
  for (let step = 0; step < 20; step++) {
    await act(() => jest.advanceTimersByTimeAsync(100));
  }
};

const requestedOffsets = () =>
  mockQuery.mock.calls.map(([{ variables }]) => variables.offset);

const windowIsOpen = () => screen.queryByRole('dialog') !== null;

describe('Trash', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.clearAllMocks();
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    useFileTableState.setState(initialState, true);
    useUserStore.setState({ user: null });
    trash = [trashedFolder];
    refused = [];
    mockRestoreObject.mockImplementation(async (cid) => {
      if (refused.includes(cid)) {
        throw new Error('refused');
      }
      trash = trash.filter(({ headCid }) => headCid !== cid);
    });
  });

  afterEach(() => {
    cleanup();
    jest.clearAllTimers();
    jest.useRealTimers();
  });

  it('offers no download for a trashed folder, its files or a selection', async () => {
    render(<TrashFiles />);
    await expandFolder();
    await tick('trashed-folder');
    await waitFor(() => screen.getByText('1 files selected'));
    await openRowMenu('trashed-folder');
    await waitFor(() => screen.getByRole('menuitem', { name: 'Restore' }));

    expect(screen.queryAllByText('Download')).toEqual([]);
  });

  it('offers no checkbox for the files inside a trashed folder', async () => {
    render(<TrashFiles />);
    const { row, childRow } = await expandFolder();

    expect(within(row).queryAllByRole('checkbox')).toHaveLength(1);
    expect(within(childRow).queryAllByRole('checkbox')).toEqual([]);
  });

  it('keeps the checkbox for the files inside a folder that can be downloaded', async () => {
    render(<FileTable actionButtons={[FileActionButtons.DOWNLOAD]} />);
    act(() =>
      useFileTableState
        .getState()
        .setFetcher(async () => ({ objects: trash, total: 1 })),
    );
    const { childRow } = await expandFolder();
    fireEvent.click(within(childRow).getByRole('checkbox'));

    await waitFor(() => screen.getByText('1 files selected'));
    expect(screen.queryAllByText('Restore')).toEqual([]);
  });

  it('restores the ticked files after one confirmation', async () => {
    trash = ['a.txt', 'b.txt', 'c.txt'].map(trashedFile);
    render(<TrashFiles />);
    await tick('a.txt', 'c.txt');
    fireEvent.click(screen.getByText('Restore'));

    await screen.findByText('Are you sure you want to restore these 2 files?');
    expect(mockRestoreObject).not.toHaveBeenCalled();
    await confirmRestore();
    await settle();

    expect(windowIsOpen()).toBe(false);
    expect(mockRestoreObject.mock.calls).toEqual([
      ['cid of a.txt'],
      ['cid of c.txt'],
    ]);
    expect(mockToast.success.mock.calls).toEqual([
      ['2 files restored successfully'],
    ]);
    screen.getByText('b.txt');
    expect(screen.queryByText('a.txt')).toBeNull();
    expect(screen.queryByText(/files selected/)).toBeNull();
  });

  it('says how many files failed and keeps only those ticked', async () => {
    trash = ['a.txt', 'b.txt', 'c.txt'].map(trashedFile);
    refused = ['cid of b.txt'];
    render(<TrashFiles />);
    await tick('a.txt', 'b.txt', 'c.txt');
    fireEvent.click(screen.getByText('Restore'));
    await confirmRestore();
    await settle();

    expect(windowIsOpen()).toBe(false);
    expect(mockToast.error.mock.calls).toEqual([
      ['Failed to restore 1 of 3 files'],
    ]);
    expect(mockToast.success).not.toHaveBeenCalled();
    expect(tickedNames()).toEqual(['b.txt']);
    screen.getByText('1 files selected');

    refused = [];
    fireEvent.click(screen.getByText('Restore'));
    await confirmRestore();
    await settle();
    expect(trash).toEqual([]);
  });

  it('unticks a file restored from its row menu', async () => {
    trash = ['a.txt', 'b.txt'].map(trashedFile);
    render(<TrashFiles />);
    await tick('a.txt', 'b.txt');
    await openRowMenu('a.txt');
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Restore' }));
    await screen.findByText('Are you sure you want to restore this file?');
    await confirmRestore();
    await settle();

    screen.getByText('1 files selected');
    expect(mockRestoreObject.mock.calls).toEqual([['cid of a.txt']]);
    expect(tickedNames()).toEqual(['b.txt']);
  });

  it('says a restore failed and leaves the window open to try again', async () => {
    trash = [trashedFile('a.txt')];
    refused = ['cid of a.txt'];
    render(<TrashFiles />);
    await openRowMenu('a.txt');
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Restore' }));
    await confirmRestore();
    await settle();
    expect(mockToast.error.mock.calls).toEqual([['Failed to restore file']]);
    expect(windowIsOpen()).toBe(true);

    refused = [];
    await confirmRestore();
    await settle();
    expect(windowIsOpen()).toBe(false);
    expect(mockToast.success.mock.calls).toEqual([
      ['File restored successfully'],
    ]);
  });

  it('restores nothing from a window that is closing', async () => {
    trash = [trashedFile('a.txt')];
    render(<TrashFiles />);
    await tick('a.txt');
    fireEvent.click(screen.getByText('Restore'));
    await screen.findByRole('dialog');
    await settle();

    fireEvent.click(screen.getByText('Cancel'));
    await confirmRestore();
    await settle();

    expect(windowIsOpen()).toBe(false);
    expect(mockRestoreObject).not.toHaveBeenCalled();
  });

  it('stays open until every file is done', async () => {
    trash = ['a.txt', 'b.txt', 'c.txt'].map(trashedFile);
    const finish: (() => void)[] = [];
    mockRestoreObject.mockImplementation(
      () => new Promise((resolve) => finish.push(resolve)),
    );
    render(<TrashFiles />);
    await rowOf('a.txt');
    fireEvent.click(screen.getAllByRole('checkbox')[0]);
    fireEvent.click(await screen.findByText('Restore'));
    await confirmRestore();
    fireEvent.click(await screen.findByText('Restoring...'));
    expect(mockRestoreObject).toHaveBeenCalledTimes(3);

    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    fireEvent.click(screen.getByText('Cancel'));
    finish[0]();
    finish[1]();
    await settle();
    expect(windowIsOpen()).toBe(true);

    finish[2]();
    await settle();
    expect(windowIsOpen()).toBe(false);
  });

  it('selects nothing while a page is loading', async () => {
    trash = Array.from({ length: 11 }, (_, n) => trashedFile(`${n + 1}.txt`));
    render(<TrashFiles />);
    await rowOf('1.txt');
    fireEvent.click(screen.getByTitle('Next page'));
    fireEvent.click(screen.getAllByRole('checkbox')[0]);
    await rowOf('11.txt');
    await settle();
    expect(screen.queryByText(/files selected/)).toBeNull();

    fireEvent.click(screen.getAllByRole('checkbox')[0]);
    await settle();
    screen.getByText('1 files selected');
    expect(tickedNames()).toEqual(['11.txt']);
  });

  it('opens no window once the last file is unticked', async () => {
    trash = [trashedFile('a.txt')];
    render(<TrashFiles />);
    await tick('a.txt');
    const restore = screen.getByText('Restore');
    await settle();
    await tick('a.txt');
    fireEvent.click(restore);
    await settle();

    expect(windowIsOpen()).toBe(false);
  });

  it('waits for the user, keeping the page in the address', async () => {
    trash = Array.from({ length: 21 }, (_, n) => trashedFile(`${n + 1}.txt`));
    useFileTableState.setState({ page: 2, isInitialized: true });
    render(<TrashPage />);
    await settle();
    expect(mockQuery).not.toHaveBeenCalled();

    act(() =>
      useUserStore.setState({
        user: { oauthUserId: 'id', oauthProvider: 'google' } as User,
      }),
    );
    await rowOf('21.txt');
    expect(requestedOffsets()).toEqual([20]);
  });

  it('goes straight to the last page when many pages are gone', async () => {
    trash = Array.from({ length: 61 }, (_, n) => trashedFile(`${n + 1}.txt`));
    render(<TrashFiles />);
    await rowOf('1.txt');
    fireEvent.click(screen.getByTitle('Last page'));
    await rowOf('61.txt');
    trash = trash.slice(0, 21);
    mockQuery.mockClear();
    act(() => useFileTableState.getState().fetch());
    await settle();

    screen.getByText('21.txt');
    expect(requestedOffsets()).toEqual([60, 20]);
  });

  it('shows the page before when the whole last page was restored', async () => {
    trash = Array.from({ length: 11 }, (_, n) => trashedFile(`${n + 1}.txt`));
    render(<TrashFiles />);
    await rowOf('1.txt');
    fireEvent.click(screen.getByTitle('Next page'));
    await tick('11.txt');
    fireEvent.click(screen.getByText('Restore'));
    await confirmRestore();
    await settle();

    screen.getByText('10.txt');
    screen.getByText('1-10 of 10 items');
  });

  describe('with more files than are counted', () => {
    beforeEach(async () => {
      useFileTableState.setState({ aggregateLimit: 30 });
      trash = Array.from({ length: 41 }, (_, n) => trashedFile(`${n + 1}.txt`));
      render(<TrashFiles />);
      await rowOf('1.txt');
      for (const name of ['11.txt', '21.txt', '31.txt', '41.txt']) {
        fireEvent.click(screen.getByTitle('Next page'));
        await rowOf(name);
      }
    });

    it('shows the page before when the whole last page was restored', async () => {
      await tick('41.txt');
      fireEvent.click(screen.getByText('Restore'));
      await confirmRestore();
      await settle();

      screen.getByText('31.txt');
    });

    it('goes straight back when there are no files that far on', async () => {
      mockQuery.mockClear();
      fireEvent.click(screen.getByTitle('Last page'));
      await settle();

      screen.getByText('41.txt');
      expect(requestedOffsets()).toEqual([60, 40]);
    });
  });

  it('says the Trash is empty once everything was restored', async () => {
    trash = ['a.txt', 'b.txt'].map(trashedFile);
    render(<TrashFiles />);
    await tick('a.txt', 'b.txt');
    fireEvent.click(screen.getByText('Restore'));
    await confirmRestore();
    await settle();

    screen.getByText('No files in trash');
  });
});
