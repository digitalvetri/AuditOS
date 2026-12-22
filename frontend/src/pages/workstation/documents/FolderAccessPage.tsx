/**
 * /workstation/folder-access — Admin: interns' requests for client folders.
 * Interns see every client folder locked until approved here; access can be
 * turned off again at any time.
 */
import { Navigate } from 'react-router-dom';
import { PageHeader } from '@/modules/workstation/components';
import { FolderAccessManager } from '@/modules/workstation/documents/FolderAccessManager';
import { useAuth } from '@/platform/auth/AuthContext';

export function FolderAccessPage() {
  const { session } = useAuth();
  const role = session?.role.code;
  if (session && role !== 'md' && role !== 'hr_admin') return <Navigate to="/" replace />;
  return (
    <div className="max-w-[1400px]">
      <PageHeader
        title="Folder access requests"
        subtitle="Interns ask for each client folder they need. Approve, reject, or turn access off."
      />
      <FolderAccessManager />
    </div>
  );
}
