import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Modal } from '@/modules/workstation/components';
import { Button } from '@/components/Button';
import { useToast } from '@/components/Toast';
import type { ClientFolder } from '@/modules/workstation/types';
import { folderAccessApi } from './folderAccessApi';

/**
 * Interns: a client folder is locked until an Admin approves. Clicking a
 * locked folder opens this box to ask for it (or says the request is waiting).
 */
export function RequestFolderAccessDialog({
  clientId, folder, onClose,
}: { clientId: string; folder: ClientFolder | null; onClose: () => void }) {
  const toast = useToast();
  const qc = useQueryClient();
  const [reason, setReason] = useState('');
  const pending = folder?.access === 'pending';

  const send = useMutation({
    mutationFn: () => folderAccessApi.request(clientId, folder!.key, reason.trim()),
    onSuccess: () => {
      toast.push('success', `Request sent. You can open ${folder!.label} once an Admin approves.`);
      void qc.invalidateQueries({ queryKey: ['workstation', 'client', clientId] });
      setReason('');
      onClose();
    },
    onError: (e: Error) => toast.push('error', e.message),
  });

  return (
    <Modal
      open={folder !== null}
      title={pending ? `${folder?.label ?? ''} · request waiting` : `Request access · ${folder?.label ?? ''}`}
      onClose={onClose}
      footer={pending ? <Button onClick={onClose}>Close</Button> : (
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={reason.trim().length < 3 || send.isPending} onClick={() => send.mutate()}>
            {send.isPending ? 'Sending…' : 'Send request'}
          </Button>
        </>
      )}
    >
      {pending ? (
        <p className="text-13 text-neutral-700">
          Your request for this folder is waiting for an Admin. You will get a notification when it is approved.
        </p>
      ) : (
        <div className="space-y-2">
          <p className="text-13 text-neutral-700">
            This folder is locked. An Admin must approve before you can open or upload to it.
            {folder?.access === 'rejected' ? ' Your last request was rejected.' : folder?.access === 'revoked' ? ' Your access was turned off.' : ''}
          </p>
          <label className="block text-12 font-medium text-neutral-700" htmlFor="folder-access-reason">Why do you need it?</label>
          <textarea
            id="folder-access-reason"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            maxLength={500}
            rows={3}
            placeholder="e.g. To prepare GSTR-3B for this client"
            className="w-full px-2 py-1.5 text-13 border border-neutral-300 rounded"
          />
        </div>
      )}
    </Modal>
  );
}
