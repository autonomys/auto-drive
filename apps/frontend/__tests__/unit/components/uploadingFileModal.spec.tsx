/** @jest-environment jsdom */
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from '@jest/globals';
import { act, fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';

type UploadOptions = { onProgress?: (progress: number) => void };
const mockUploadFile =
  jest.fn<(file: File, options: UploadOptions) => Promise<string>>();
const mockNetwork = { uploadService: { uploadFile: mockUploadFile } };
const mockRefetch = jest.fn();
const mockInvalidate = jest.fn();
const mockQueryClient = { invalidateQueries: mockInvalidate };
const onClose = jest.fn();

jest.mock('contexts/network', () => ({ useNetwork: () => mockNetwork }));
jest.mock('@/components/organisms/FileTable/state', () => ({
  useFileTableState: () => mockRefetch,
}));
jest.mock('@tanstack/react-query', () => ({
  useQueryClient: () => mockQueryClient,
}));
jest.mock('@auto-drive/ui', () => ({
  Button: ({
    children,
    onClick,
    disabled,
  }: {
    children: ReactNode;
    onClick?: () => void;
    disabled?: boolean;
  }) => (
    <button onClick={onClick} disabled={disabled}>
      {children}
    </button>
  ),
}));

import { UploadingFileModal } from '../../../src/components/molecules/UploadingFileModal';

globalThis.ResizeObserver = class {
  observe() {}
  unobserve() {}
  disconnect() {}
};

const upload = async (...names: string[]) => {
  const files = names.map((name) => new File(['content'], name));
  render(<UploadingFileModal files={files} onClose={onClose} />);
  await act(async () => {
    fireEvent.click(screen.getByText('Upload without encryption'));
  });
};

const wait = (ms: number) => act(() => jest.advanceTimersByTimeAsync(ms));

describe('UploadingFileModal', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.clearAllMocks();
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('stays open with the reason and a Close button when an upload fails', async () => {
    mockUploadFile.mockRejectedValue(new Error('Not enough upload credits'));

    await upload('a.txt');
    await wait(5000);

    expect(screen.queryByText('Not enough upload credits')).not.toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.click(screen.getByText('Close'));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('stays open and refreshes the file list when only some uploads fail', async () => {
    mockUploadFile.mockImplementation(async (file, { onProgress }) => {
      onProgress?.(100);
      if (file.name === 'b.txt') throw new Error('Upload failed');
      return 'cid';
    });

    await upload('a.txt', 'b.txt');
    await wait(5000);

    expect(screen.queryByText('100% ✓')).not.toBeNull();
    expect(screen.queryByText('Failed')).not.toBeNull();
    expect(
      screen.getByText('Overall progress').parentElement?.textContent,
    ).toBe('Overall progress50%');
    expect(screen.queryByText('Close')).not.toBeNull();
    expect(mockRefetch).toHaveBeenCalledTimes(1);
    expect(mockInvalidate).toHaveBeenCalledWith({
      queryKey: ['creditSummary'],
    });
    expect(onClose).not.toHaveBeenCalled();
  });

  it('ticks a file once its upload is confirmed, then closes by itself', async () => {
    let confirm: (cid: string) => void = () => {};
    mockUploadFile.mockImplementation((_file, { onProgress }) => {
      onProgress?.(100);
      return new Promise((resolve) => (confirm = resolve));
    });

    await upload('a.txt');
    await wait(5000);
    expect(screen.queryByText('100%')).not.toBeNull();
    expect(screen.queryByText('100% ✓')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => confirm('cid'));
    expect(screen.queryByText('100% ✓')).not.toBeNull();
    expect(screen.queryByText('Close')).toBeNull();

    await wait(1000);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
