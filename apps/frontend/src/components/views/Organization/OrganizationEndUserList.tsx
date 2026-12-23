'use client';

import { useState } from 'react';
import Link from 'next/link';
import { useQuery } from '@tanstack/react-query';
import { Button, ROUTES } from '@auto-drive/ui';
import { ListedPartnerEndUser, OrganizationOverview } from '@auto-drive/models';
import { useNetwork } from '@/contexts/network';
import { Table } from '@/components/molecules/Table';
import {
  TableHead,
  TableHeadCell,
  TableHeadRow,
} from '@/components/molecules/Table/TableHead';
import {
  TableBody,
  TableBodyCell,
  TableBodyRow,
} from '@/components/molecules/Table/TableBody';
import { CopiableText } from '@/components/atoms/CopiableText';
import { useDebounce } from '@/hooks/useDebounce';
import { cn } from '@/utils/cn';
import { formatStorageSize } from '@/utils/number';
import { formatCid } from '@/utils/table';
import { formatDate } from '@/utils/time';

const PAGE_SIZE = 25;
const SEARCH_DEBOUNCE_MS = 300;

// Closing their account also marks them as removed.
const status = ({ closedAt, removedAt }: ListedPartnerEndUser) =>
  closedAt
    ? `Closed their account ${formatDate(closedAt)}`
    : removedAt
      ? `Removed ${formatDate(removedAt)}`
      : 'Active';

/**
 * Who the organization's end users are and what they have left to upload, a
 * page at a time: there can be thousands. Read-only.
 */
export const OrganizationEndUserList = ({
  overview,
}: {
  overview: OrganizationOverview;
}) => {
  const { api, network } = useNetwork();
  const [input, setInput] = useState('');
  const search = useDebounce(input.trim(), SEARCH_DEBOUNCE_MS);
  const [page, setPage] = useState(0);
  // Any change of search, clearing it included, starts on the first page.
  // Reset while rendering, so the old page is never fetched for it.
  const [pageSearch, setPageSearch] = useState(search);
  if (pageSearch !== search) {
    setPageSearch(search);
    setPage(0);
  }
  const offset = page * PAGE_SIZE;

  const { data, error, isPlaceholderData, refetch } = useQuery({
    queryKey: ['organizationEndUsers', network.id, overview.id, search, page],
    queryFn: () =>
      api.getOrganizationEndUsers(overview.id, PAGE_SIZE, offset, search),
    // Keeps the rows while another page of the same search loads, where the
    // paging controls say it is loading. A new search shows Loading… instead.
    placeholderData: (previous, previousQuery) =>
      previousQuery?.queryKey[3] === search ? previous : undefined,
    // Keeps a partner's customers out of the browser's storage.
    meta: { persist: false },
  });

  // The quota that applies, as the backend works it out: their own, else the
  // default, else the maximum, and never more than the maximum. `source` says
  // which, when it isn't their own.
  const max = Number(overview.maxEndUserQuotaBytes);
  const quota = ({ uploadQuotaBytes }: ListedPartnerEndUser) => {
    const set =
      uploadQuotaBytes ??
      (overview.defaultEndUserQuotaBytes === null
        ? null
        : Number(overview.defaultEndUserQuotaBytes));
    if (set === null || set > max) return { bytes: max, source: ' (maximum)' };
    return {
      bytes: set,
      source: uploadQuotaBytes === null ? ' (default)' : '',
    };
  };

  return (
    <div>
      <h3 className='mb-1 text-sm font-medium uppercase tracking-wide text-gray-500'>
        Enrolled
      </h3>
      <p className='mb-3 text-sm text-gray-500'>
        In the order they were first enrolled, removed ones included. Uploaded
        counts deleted files too, as the quota does.{' '}
        <Link
          href={ROUTES.organizationUsage(network.id)}
          className='text-primary hover:underline'
        >
          Usage
        </Link>{' '}
        shows recent uploads and downloads by customer reference.
      </p>
      <input
        type='search'
        value={input}
        maxLength={128}
        onChange={(e) => setInput(e.target.value)}
        placeholder='Search by customer reference or address'
        aria-label='Search by customer reference or address'
        className='mb-3 w-full max-w-md rounded-md border border-gray-300 bg-background px-3 py-2 text-sm'
      />

      {error && !data && (
        <div className='flex flex-wrap items-center gap-2'>
          <p className='text-sm text-red-600 dark:text-red-400'>
            The end users couldn&apos;t be loaded: {error.message}
          </p>
          <Button variant='outline' size='sm' onClick={() => refetch()}>
            Try again
          </Button>
          {page > 0 && (
            <Button
              variant='outline'
              size='sm'
              onClick={() => setPage(page - 1)}
            >
              Previous
            </Button>
          )}
        </div>
      )}
      {!error && !data && <p className='text-sm text-gray-500'>Loading…</p>}
      {data?.totalCount === 0 && (
        <p className='text-sm text-gray-500'>
          {isPlaceholderData
            ? 'Loading…'
            : search
              ? 'No end user matches.'
              : 'Nobody has been enrolled yet.'}
        </p>
      )}

      {data && data.totalCount > 0 && (
        <>
          <div className='overflow-x-auto'>
            <Table className='min-w-full'>
              <TableHead>
                <TableHeadRow>
                  <TableHeadCell>Customer reference</TableHeadCell>
                  <TableHeadCell>Address</TableHeadCell>
                  <TableHeadCell>Uploaded</TableHeadCell>
                  <TableHeadCell>Enrolled</TableHeadCell>
                  <TableHeadCell>Status</TableHeadCell>
                </TableHeadRow>
              </TableHead>
              <TableBody>
                {data.endUsers.map((endUser) => (
                  <TableBodyRow key={endUser.address}>
                    <TableBodyCell>
                      <CopiableText
                        text={endUser.customerReference}
                        className='break-all text-left font-mono text-sm'
                      />
                    </TableBodyCell>
                    <TableBodyCell>
                      <CopiableText
                        text={endUser.address}
                        displayText={formatCid(endUser.address)}
                        className='font-mono text-sm'
                      />
                    </TableBodyCell>
                    <TableBodyCell
                      className={cn(
                        'whitespace-nowrap',
                        // At a 0 quota, only once they have uploaded something.
                        endUser.uploadedBytes > 0 &&
                          endUser.uploadedBytes >= 0.9 * quota(endUser).bytes &&
                          'text-amber-600 dark:text-amber-400',
                      )}
                    >
                      {formatStorageSize(endUser.uploadedBytes)} of{' '}
                      {formatStorageSize(quota(endUser).bytes)}
                      {quota(endUser).source}
                    </TableBodyCell>
                    <TableBodyCell>
                      {formatDate(endUser.createdAt)}
                    </TableBodyCell>
                    <TableBodyCell>{status(endUser)}</TableBodyCell>
                  </TableBodyRow>
                ))}
              </TableBody>
            </Table>
          </div>

          {data.totalCount > PAGE_SIZE && (
            <div className='mt-4 flex items-center justify-between'>
              <p className='text-sm text-gray-500'>
                {/* The rows are still the previous page's until it loads. */}
                {isPlaceholderData
                  ? 'Loading…'
                  : `${(offset + 1).toLocaleString()} to ${Math.min(offset + PAGE_SIZE, data.totalCount).toLocaleString()} of ${data.totalCount.toLocaleString()}`}
              </p>
              <div className='flex gap-2'>
                <Button
                  variant='outline'
                  size='sm'
                  disabled={page === 0}
                  onClick={() => setPage(page - 1)}
                >
                  Previous
                </Button>
                <Button
                  variant='outline'
                  size='sm'
                  disabled={
                    isPlaceholderData || offset + PAGE_SIZE >= data.totalCount
                  }
                  onClick={() => setPage(page + 1)}
                >
                  Next
                </Button>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
};
