import {
  Dialog,
  DialogPanel,
  DialogTitle,
  Transition,
  TransitionChild,
} from '@headlessui/react';
import { Fragment, useCallback, useMemo, useState } from 'react';
import { ObjectInformation } from '@auto-drive/models';
import toast from 'react-hot-toast';
import { Button } from '@auto-drive/ui';
import { useGetMetadataByHeadCidQuery } from 'gql/graphql';
import { mapObjectInformationFromQueryResult } from 'services/gql/utils';
import { useNetwork } from 'contexts/network';

export const ObjectDeleteModal = ({
  cid,
  closeModal,
}: {
  cid: string | null;
  closeModal: () => void;
}) => {
  const isOpen = cid !== null;
  const [metadata, setMetadata] = useState<ObjectInformation | null>(null);

  const network = useNetwork();

  const { data } = useGetMetadataByHeadCidQuery({
    variables: {
      headCid: cid ?? '',
    },
    skip: !cid,
    onError: (error) => {
      console.error('error', error);
    },
  });
  const found = useMemo(
    () => (data ? mapObjectInformationFromQueryResult(data) : null),
    [data],
  );
  // A closing window keeps showing the object it had open.
  if (cid && found !== metadata) {
    setMetadata(found);
  }

  const deleteObject = useCallback(() => {
    if (!metadata) {
      return;
    }

    network?.api
      .markObjectAsDeleted(metadata.metadata.dataCid)
      .then(() => {
        toast.success('Object deleted successfully');
        closeModal();
      })
      .catch(() => {
        toast.error('Failed to delete object');
      });
  }, [metadata, closeModal, network?.api]);

  return (
    <Transition appear show={isOpen} as={Fragment}>
      <Dialog as='div' className='relative z-10' onClose={closeModal}>
        <TransitionChild
          as={Fragment}
          enter='ease-out duration-300'
          enterFrom='opacity-0'
          enterTo='opacity-100'
          leave='ease-in duration-200'
          leaveFrom='opacity-100'
          leaveTo='opacity-0'
        >
          <div className='bg-background-hover fixed inset-0 bg-opacity-25' />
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
                  className='text-lg font-medium leading-6 text-foreground'
                >
                  Remove &quot;{metadata?.metadata.name}&quot;
                </DialogTitle>
                <div className='mt-2'>
                  <p className='text-foreground-hover text-sm'>
                    This action doesn&apos;t delete the object, it just removes
                    it from your this view and moves it to the Trash.
                  </p>
                </div>
                <div className='mt-4 flex justify-center'>
                  <Button variant='danger' onClick={deleteObject}>
                    Remove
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
