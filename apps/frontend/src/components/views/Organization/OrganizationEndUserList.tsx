'use client';

import { useState } from 'react';
import Link from 'next/link';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Button, ROUTES } from '@auto-drive/ui';
import { OrganizationOverview, PartnerEndUser } from '@auto-drive/models';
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
import { formatStorageSize } from '@/utils/number';
import { formatCid } from '@/utils/table';
import { formatDate } from '@/utils/time';

const PAGE_SIZE = 25;

// Closing their account also marks them as removed.
const status = ({ closedAt, removedAt }: PartnerEndUser) =>
  closedAt
    ? `Closed their account ${formatDate(closedAt)}`
    : removedAt
      ? `Removed ${formatDate(removedAt)}`
      : 'Active';

/**
 * Who the organization's end users are, a page at a time: there can be
 * thousands. Read-only.
 */
export const OrganizationEndUserList = ({
  overview,
}: {
  overview: OrganizationOverview;
}) => {
  const { api, network } = useNetwork();
  const [page, setPage] = useState(0);
  const offset = page * PAGE_SIZE;

  const { data, error, isPlaceholderData, refetch } = useQuery({
    queryKey: ['organizationEndUsers', network.id, overview.id, page],
    queryFn: () => api.getOrganizationEndUsers(overview.id, PAGE_SIZE, offset),
    placeholderData: keepPreviousData,
    // Keeps a partner's customers out of the browser's storage.
    meta: { persist: false },
  });

  // At most the maximum, which may have been lowered since.
  const quota = ({ uploadQuotaBytes }: PartnerEndUser) =>
    uploadQuotaBytes === null
      ? 'Default'
      : formatStorageSize(
          Math.min(uploadQuotaBytes, Number(overview.maxEndUserQuotaBytes)),
          2,
        );

  return (
    <div>
      <h3 className='mb-1 text-sm font-medium uppercase tracking-wide text-gray-500'>
        Enrolled
      </h3>
      <p className='mb-3 text-sm text-gray-500'>
        In the order they were first enrolled, removed ones included.{' '}
        <Link
          href={ROUTES.organizationUsage(network.id)}
          className='text-primary hover:underline'
        >
          Usage
        </Link>{' '}
        shows what each uploaded, by customer reference.
      </p>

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
        <p className='text-sm text-gray-500'>Nobody has been enrolled yet.</p>
      )}

      {data && data.totalCount > 0 && (
        <>
          <div className='overflow-x-auto'>
            <Table className='min-w-full'>
              <TableHead>
                <TableHeadRow>
                  <TableHeadCell>Customer reference</TableHeadCell>
                  <TableHeadCell>Address</TableHeadCell>
                  <TableHeadCell>Upload quota</TableHeadCell>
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
                    <TableBodyCell>{quota(endUser)}</TableBodyCell>
                    <TableBodyCell>{formatDate(endUser.createdAt)}</TableBodyCell>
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
