import {
  Dialog,
  DialogPanel,
  DialogTitle,
  Transition,
  TransitionChild,
} from '@headlessui/react';
import { Fragment, useCallback, useState } from 'react';
import toast from 'react-hot-toast';
import { Button } from '@auto-drive/ui';
import { useNetwork } from 'contexts/network';

export const ObjectRestoreModal = ({
  cids,
  isOpen,
  closeModal,
  onRestored,
}: {
  cids: string[];
  isOpen: boolean;
  closeModal: () => void;
  onRestored: (cids: string[]) => void;
}) => {
  const network = useNetwork();
  const [isRestoring, setIsRestoring] = useState(false);
  const isSingle = cids.length === 1;

  const restoreObjects = useCallback(async () => {
    if (!isOpen) {
      return;
    }
    setIsRestoring(true);
    const results = await Promise.allSettled(
      cids.map((cid) => network.api.restoreObject(cid)),
    );
    setIsRestoring(false);

    const restored = cids.filter(
      (_, index) => results[index].status === 'fulfilled',
    );
    const failedCount = cids.length - restored.length;
    if (failedCount > 0) {
      toast.error(
        isSingle
          ? 'Failed to restore file'
          : `Failed to restore ${failedCount} of ${cids.length} files`,
      );
    } else {
      toast.success(
        isSingle
          ? 'File restored successfully'
          : `${cids.length} files restored successfully`,
      );
    }
    if (restored.length > 0) {
      onRestored(restored);
      closeModal();
    }
  }, [cids, isOpen, isSingle, network.api, onRestored, closeModal]);

  const closeUnlessRestoring = useCallback(() => {
    if (!isRestoring) {
      closeModal();
    }
  }, [isRestoring, closeModal]);

  return (
    <Transition appear show={isOpen} as={Fragment}>
      <Dialog as='div' className='relative z-10' onClose={closeUnlessRestoring}>
        <TransitionChild
          as={Fragment}
          enter='ease-out duration-300'
          enterFrom='opacity-0'
          enterTo='opacity-100'
          leave='ease-in duration-200'
          leaveFrom='opacity-100'
          leaveTo='opacity-0'
        >
          <div className='fixed inset-0 bg-black/25' />
        </TransitionChild>

        <div className='fixed inset-0 overflow-y-auto'>
          <div className='flex min-h-full items-center justify-center p-4 text-center'>
            <TransitionChild
              as={Fragment}
              enter='ease-out duration-300'
              enterFrom='opacity-0 scale-95'
              enterTo='opacity-100 scale-100'
              leave='ease-in duration-200'
              leaveFrom='opacity-100 scale-100'
              leaveTo='opacity-0 scale-95'
            >
              <DialogPanel className='bg-background-hover w-full max-w-md transform overflow-hidden rounded-2xl bg-background p-6 text-left align-middle shadow-xl transition-all'>
                <DialogTitle
                  as='h3'
                  className='text-center text-lg font-medium leading-6 text-foreground'
                >
                  {isSingle ? 'Restore File' : `Restore ${cids.length} Files`}
                </DialogTitle>
                <div className='mt-2'>
                  <p className='text-foreground-hover text-center text-sm'>
                    {isSingle
                      ? 'Are you sure you want to restore this file?'
                      : `Are you sure you want to restore these ${cids.length} files?`}
                  </p>
                </div>

                <div className='mt-4 flex justify-center space-x-2'>
                  <Button
                    variant='lightAccent'
                    className='text-sm'
                    onClick={restoreObjects}
                    disabled={isRestoring}
                  >
                    {isRestoring ? 'Restoring...' : 'Restore'}
                  </Button>
                  <Button
                    variant='lightDanger'
                    className='text-sm'
                    onClick={closeModal}
                    disabled={isRestoring}
                  >
                    Cancel
                  </Button>
                </div>
              </DialogPanel>
            </TransitionChild>
          </div>
        </div>
      </Dialog>
    </Transition>
  );
};
