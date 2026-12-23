'use client';

import { Checkbox, Transition } from '@headlessui/react';
import { Square, SquareCheck } from 'lucide-react';
import { FC, useCallback, useState } from 'react';
import { ObjectShareModal } from '@/components/molecules/ObjectShareModal';
import { ObjectDeleteModal } from '@/components/molecules/ObjectDeleteModal';
import { ObjectDownloadModal } from '@/components/molecules/ObjectDownloadModal';
import { BulkObjectDownloadModal } from '@/components/molecules/BulkObjectDownloadModal';
import { useUserStore } from 'globalStates/user';
import { Table } from '@/components/molecules/Table';
import {
  TableHead,
  TableHeadCell,
  TableHeadRow,
} from '@/components/molecules/Table/TableHead';
import {
  TableBody,
  TableBodyRow,
  TableBodyCell,
} from '@/components/molecules/Table/TableBody';
import { TableFooter } from '@/components/molecules/Table/TableFooter';
import { TablePaginator } from './TablePaginator';
import { ObjectRestoreModal } from '../../molecules/ObjectRestoreModal';
import { FileTableRow } from './FileTableRow';
import { useFileTableState } from '@/components/organisms/FileTable/state';
import { SortableTableColumn } from './SortableTableColumn';
import { FileTableRowSkeleton } from './FileTableRowSkeleton';
import { FileTableLoadError } from './FileTableLoadError';
import { ObjectReportModal } from '../../molecules/ObjectReportModal';
import { ROUTES, NetworkId, Button } from '@auto-drive/ui';

export enum FileActionButtons {
  DOWNLOAD = 'download',
  SHARE = 'share',
  DELETE = 'delete',
  RESTORE = 'restore',
  REPORT = 'report',
  ASYNC_DOWNLOAD = 'asyncDownload',
}

export const FileTable: FC<{
  actionButtons: FileActionButtons[];
  noFilesPlaceholder?: React.ReactNode;
  fileDetailPath?: (networkId: NetworkId, cid: string) => string;
  // False for lists the server returns in a fixed order.
  sortable?: boolean;
}> = ({
  actionButtons,
  noFilesPlaceholder,
  fileDetailPath = ROUTES.objectDetails,
  sortable = true,
}) => {
  const user = useUserStore(({ user }) => user);
  const [downloadingCID, setDownloadingCID] = useState<string | null>(null);
  const [shareCID, setShareCID] = useState<string | null>(null);
  const [restoreCIDs, setRestoreCIDs] = useState<string[]>([]);
  const [isRestoreOpen, setIsRestoreOpen] = useState(false);
  const [deleteCID, setDeleteCID] = useState<string | null>(null);
  const [reportCID, setReportCID] = useState<string | null>(null);
  const [selectedFiles, setSelectedFiles] = useState<string[]>([]);
  const [isBulkDownloadOpen, setIsBulkDownloadOpen] = useState(false);

  const objects = useFileTableState((v) => v.objects);
  const refetch = useFileTableState((v) => v.fetch);
  const isLoading = useFileTableState((v) => v.isLoading);
  const hasError = useFileTableState((v) => v.hasError);
  const limit = useFileTableState((v) => v.limit);

  const onClose = useCallback(() => {
    setShareCID(null);
    setDeleteCID(null);
    setDownloadingCID(null);
    setIsRestoreOpen(false);
    setReportCID(null);
    setTimeout(() => {
      refetch();
    }, 500);
  }, [refetch]);

  const toggleSelectFile = useCallback((cid: string) => {
    setSelectedFiles((prev) =>
      prev.some((f) => f === cid)
        ? prev.filter((f) => f !== cid)
        : [...prev, cid],
    );
  }, []);

  const openRestore = useCallback((cids: string[]) => {
    if (cids.length === 0) return;
    setRestoreCIDs(cids);
    setIsRestoreOpen(true);
  }, []);

  const onRestored = useCallback((cids: string[]) => {
    setSelectedFiles((prev) => prev.filter((cid) => !cids.includes(cid)));
  }, []);

  if (objects && objects.length === 0 && noFilesPlaceholder) {
    return noFilesPlaceholder;
  }

  return (
    <div className='flex flex-col'>
      <ObjectShareModal cid={shareCID} closeModal={() => setShareCID(null)} />
      <ObjectDeleteModal cid={deleteCID} closeModal={onClose} />
      <ObjectDownloadModal cid={downloadingCID} onClose={onClose} />
      <BulkObjectDownloadModal
        cids={selectedFiles}
        isOpen={isBulkDownloadOpen}
        onClose={() => setIsBulkDownloadOpen(false)}
        onComplete={() => setSelectedFiles([])}
      />
      <ObjectRestoreModal
        cids={restoreCIDs}
        isOpen={isRestoreOpen}
        closeModal={onClose}
        onRestored={onRestored}
      />
      <ObjectReportModal cid={reportCID} closeModal={onClose} />
      <div className='-my-2 sm:-mx-6 lg:-mx-8'>
        <div className='inline-block w-full overflow-x-scroll py-2 sm:px-6 lg:px-8'>
          <div className='mb-4 ml-2 flex items-center justify-start gap-2'>
            <div className='flex h-8 items-center'>
              <Checkbox
                className='transition-all duration-200 hover:scale-105 hover:cursor-pointer'
                checked={selectedFiles.length > 0}
                disabled={isLoading}
                onChange={() =>
                  selectedFiles.length > 0
                    ? setSelectedFiles([])
                    : setSelectedFiles(
                        objects ? objects.map((f) => f.headCid) : [],
                      )
                }
              >
                {selectedFiles.length > 0 ? <SquareCheck /> : <Square />}
              </Checkbox>
            </div>
            <Transition
              show={selectedFiles.length > 0}
              enter='transition ease-out duration-100'
              enterFrom='opacity-0'
              enterTo='opacity-100'
              leave='transition ease-in duration-75'
              leaveFrom='opacity-100'
              leaveTo='opacity-0'
            >
              <div className='contents'>
                <span className='text-sm font-semibold'>
                  {selectedFiles.length} files selected
                </span>
                {actionButtons.includes(FileActionButtons.DOWNLOAD) && (
                  <Button
                    className='text-xs'
                    variant='lightAccent'
                    onClick={() => setIsBulkDownloadOpen(true)}
                  >
                    Download
                  </Button>
                )}
                {actionButtons.includes(FileActionButtons.RESTORE) && (
                  <Button
                    className='text-xs'
                    variant='lightAccent'
                    onClick={() => openRestore(selectedFiles)}
                  >
                    Restore
                  </Button>
                )}
              </div>
            </Transition>
          </div>
          <Table className='min-w-full rounded-lg'>
            <TableHead>
              <TableHeadRow>
                {sortable ? (
                  <SortableTableColumn name='Name' sortingKey='name' />
                ) : (
                  <TableHeadCell>Name</TableHeadCell>
                )}
                <TableHeadCell>CID</TableHeadCell>
                <TableHeadCell>Status</TableHeadCell>
                <TableHeadCell>Size</TableHeadCell>
                {sortable ? (
                  <SortableTableColumn name='Date' sortingKey='created_at' />
                ) : (
                  <TableHeadCell>Date</TableHeadCell>
                )}
                <TableHeadCell className='text-right'>Actions</TableHeadCell>
              </TableHeadRow>
            </TableHead>
            <TableBody>
              {hasError ? (
                <FileTableLoadError onRetry={refetch} />
              ) : objects && !isLoading ? (
                objects.map((file) => (
                  <FileTableRow
                    key={file.headCid}
                    file={file}
                    user={user!}
                    selectedFiles={selectedFiles}
                    toggleSelectFile={toggleSelectFile}
                    actionButtons={actionButtons}
                    onDownloadFile={setDownloadingCID}
                    onShareFile={setShareCID}
                    onDeleteFile={setDeleteCID}
                    onRestoreFile={(cid) => openRestore([cid])}
                    onReportFile={setReportCID}
                    fileDetailPath={fileDetailPath}
                  />
                ))
              ) : (
                Array.from({ length: limit }).map((_, index) => (
                  <FileTableRowSkeleton key={index} />
                ))
              )}
            </TableBody>
            <TableFooter>
              <TableBodyRow className='hover:bg-transparent'>
                <TableBodyCell colSpan={6} className='p-0'>
                  <TablePaginator />
                </TableBodyCell>
              </TableBodyRow>
            </TableFooter>
          </Table>
        </div>
      </div>
    </div>
  );
};
