import { TrashFiles } from '@/components/views/TrashFiles';
import { UserProtectedLayout } from '@/components/layouts/UserProtectedLayout';

export default function Page() {
  return (
    <UserProtectedLayout>
      <TrashFiles />
    </UserProtectedLayout>
  );
}
