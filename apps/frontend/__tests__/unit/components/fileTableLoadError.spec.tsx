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
} from '@testing-library/react';
import type { ButtonHTMLAttributes } from 'react';
import type { ObjectSummary } from '@auto-drive/models';

jest.mock('next/navigation', () => ({
  usePathname: () => '/mainnet/drive/global',
  useRouter: () => ({ replace: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock('@auto-drive/ui', () => ({
  ...jest.requireActual<typeof import('@auto-drive/ui')>('@auto-drive/ui'),
  Button: ({ children, onClick }: ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button onClick={onClick}>{children}</button>
  ),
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
jest.mock('../../../src/components/organisms/FileTable/FileTableRow', () => ({
  FileTableRow: ({ file }: { file: ObjectSummary }) => (
    <tr>
      <td>{file.name}</td>
    </tr>
  ),
}));
jest.mock(
  '../../../src/components/organisms/FileTable/FileTableRowSkeleton',
  () => ({
    FileTableRowSkeleton: () => (
      <tr>
        <td>loading row</td>
      </tr>
    ),
  }),
);

import { FileTable } from '../../../src/components/organisms/FileTable';
import {
  type Fetcher,
  useFileTableState,
} from '../../../src/components/organisms/FileTable/state';

const ERROR = 'Failed to load files.';
const initialState = useFileTableState.getState();
const store = () => useFileTableState.getState();

const files = (...names: string[]) => ({
  objects: names.map((name) => ({ name, headCid: name }) as ObjectSummary),
  total: 25,
});

// One pending request per fetch, settled by the test in any order.
type Result = Awaited<ReturnType<Fetcher>>;
let requests: {
  resolve: (result: Result) => void;
  reject: (error: Error) => void;
}[];
const fetcher = jest.fn<Fetcher>();

const settle = (action: () => void) => act(async () => action());
const succeed = (index: number, result: Result) =>
  settle(() => requests[index].resolve(result));
const fail = (index: number) =>
  settle(() => requests[index].reject(new Error('query failed')));

const renderTable = () => {
  render(
    <FileTable actionButtons={[]} noFilesPlaceholder={<p>No files found</p>} />,
  );
  act(() => store().setFetcher(fetcher));
};

describe('file table load errors', () => {
  beforeEach(() => {
    useFileTableState.setState(initialState, true);
    requests = [];
    fetcher.mockReset();
    fetcher.mockImplementation(
      () =>
        new Promise((resolve, reject) => {
          requests.push({ resolve, reject });
        }),
    );
  });

  afterEach(cleanup);

  it('replaces the loading rows with an error, and loads the list on "Try again"', async () => {
    renderTable();
    expect(screen.getAllByText('loading row').length).toBeGreaterThan(0);

    await fail(0);
    expect(screen.getByText(ERROR)).toBeTruthy();
    expect(screen.queryByText('loading row')).toBeNull();

    fireEvent.click(screen.getByText('Try again'));
    expect(screen.queryByText(ERROR)).toBeNull();
    expect(screen.getAllByText('loading row').length).toBeGreaterThan(0);

    await succeed(1, files('a.txt'));
    expect(screen.getByText('a.txt')).toBeTruthy();
    expect(screen.queryByText('loading row')).toBeNull();
  });

  it('shows the error for a failed page change, and retries or leaves that page', async () => {
    renderTable();
    await succeed(0, files('page-1.txt'));

    fireEvent.click(screen.getByTitle('Next page'));
    await fail(1);
    expect(screen.getByText(ERROR)).toBeTruthy();
    expect(screen.queryByText('page-1.txt')).toBeNull();
    expect(screen.getByText('11-20 of 25 items')).toBeTruthy();

    fireEvent.click(screen.getByText('Try again'));
    expect(fetcher.mock.calls[2]).toEqual(fetcher.mock.calls[1]);
    await fail(2);

    fireEvent.click(screen.getByTitle('Previous page'));
    await succeed(3, files('page-1.txt'));
    expect(screen.getByText('page-1.txt')).toBeTruthy();
    expect(screen.queryByText(ERROR)).toBeNull();
  });

  it('does not claim there are no files when the search after an empty one fails', async () => {
    renderTable();
    await succeed(0, { objects: [], total: 0 });
    expect(screen.getByText('No files found')).toBeTruthy();

    act(() => store().setSearchQuery('a'));
    await fail(1);

    expect(screen.queryByText('No files found')).toBeNull();
    expect(screen.getByText(ERROR)).toBeTruthy();
  });

  it('offers no next page from the previous search while a new one loads or after it fails', async () => {
    const nextPage = () => screen.getByTitle<HTMLButtonElement>('Next page');
    renderTable();
    await succeed(0, files('a.txt'));
    expect(nextPage().disabled).toBe(false);

    act(() => store().setSearchQuery('a'));
    expect(nextPage().disabled).toBe(true);

    await fail(1);
    expect(nextPage().disabled).toBe(true);
    expect(screen.queryByText(/of 25 items/)).toBeNull();
  });

  it('ignores a failure of an older request, before and after the newer one loads', async () => {
    renderTable();
    act(() => store().setPage(1));
    act(() => store().setPage(2));

    await fail(0);
    expect(screen.queryByText(ERROR)).toBeNull();
    expect(screen.getAllByText('loading row').length).toBeGreaterThan(0);

    await succeed(2, files('page-3.txt'));
    await fail(1);
    expect(screen.queryByText(ERROR)).toBeNull();
    expect(screen.getByText('page-3.txt')).toBeTruthy();
  });

  it('ignores a failure that arrives after leaving the list', async () => {
    renderTable();
    act(() => store().resetState());
    const left = store();

    await fail(0);

    expect(store()).toBe(left);
  });
});
