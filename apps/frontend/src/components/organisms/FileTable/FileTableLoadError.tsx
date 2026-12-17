import { Button } from '@auto-drive/ui';
import { TableBodyCell, TableBodyRow } from '../../molecules/Table/TableBody';

export const FileTableLoadError = ({ onRetry }: { onRetry: () => void }) => {
  return (
    <TableBodyRow className='hover:bg-transparent'>
      <TableBodyCell colSpan={6} className='py-12 text-center'>
        <p role='alert'>Failed to load files.</p>
        <Button
          variant='lightAccent'
          className='mt-4 text-xs'
          onClick={onRetry}
        >
          Try again
        </Button>
      </TableBodyCell>
    </TableBodyRow>
  );
};
