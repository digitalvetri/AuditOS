import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Button } from '@/components/Button';
import { useToast } from '@/components/Toast';
import { Modal, QueryState } from '@/modules/workstation/components';
import { workstationApi } from '@/modules/workstation/api';
import { fmtDate, fmtTime } from '@/lib/format';
import { folderAccessApi, STATUS_LABEL, type FolderAccessRow, type FolderAccessStatus } from './folderAccessApi';

/**
 * Admin: intern folder-access requests and grants. Without `employeeId` it
 * lists every intern (the requests page); with it, one intern (their
 * Employee → Folder access tab), plus "Give access".
 */
type Filter = FolderAccessStatus | 'all';
const FILTERS: [Filter, string][] = [['pending', 'Waiting'], ['approved', 'Access on'], ['all', 'All']];

const th = 'px-3 py-2 text-left text-12 font-medium text-neutral-500 whitespace-nowrap';
const td = 'px-3 py-2 text-13 text-neutral-800 align-top';
const pill: Record<FolderAccessStatus, string> = {
  pending: 'bg-amber-50 text-amber-800', approved: 'bg-emerald-50 text-emerald-800',
  rejected: 'bg-red-50 text-red-700', revoked: 'bg-neutral-100 text-neutral-600',
};

export function FolderAccessManager({ employeeId, employeeName }: { employeeId?: string; employeeName?: string }) {
  const toast = useToast();
  const qc = useQueryClient();
  const [filter, setFilter] = useState<Filter>(employeeId ? 'all' : 'pending');
  const [rejecting, setRejecting] = useState<FolderAccessRow | null>(null);
  const [note, setNote] = useState('');
  const [giving, setGiving] = useState(false);

  const q = useQuery({
    queryKey: ['folder-access', employeeId ?? 'all', filter],
    queryFn: () => folderAccessApi.list({ status: filter, employee_id: employeeId }),
    refetchInterval: 30_000,
  });
  const refresh = () => void qc.invalidateQueries({ queryKey: ['folder-access'] });
  const act = useMutation({
    mutationFn: ({ row, to }: { row: FolderAccessRow; to: 'approve' | 'reject' | 'revoke' }) =>
      to === 'approve' ? folderAccessApi.approve(row.id) : to === 'revoke' ? folderAccessApi.revoke(row.id) : folderAccessApi.reject(row.id, note.trim() || undefined),
    onSuccess: (r) => {
      toast.push('success', `${r.employee_name} · ${r.folder_label} (${r.client_name}): ${STATUS_LABEL[r.status]}.`);
      setRejecting(null); setNote(''); refresh();
    },
    onError: (e: Error) => toast.push('error', e.message),
  });

  return (
    <div className="space-y-3" data-testid="folder-access">
      <div className="flex flex-wrap items-center gap-2">
        {FILTERS.map(([k, label]) => (
          <button key={k} type="button" onClick={() => setFilter(k)}
            className={`h-8 px-3 text-13 rounded border ${filter === k ? 'border-neutral-900 bg-neutral-900 text-white' : 'border-neutral-300 bg-white hover:bg-neutral-50'}`}>
            {label}{k === 'pending' && q.data?.pending ? ` (${q.data.pending})` : ''}
          </button>
        ))}
        {employeeId ? (
          <div className="ml-auto flex items-center gap-3">
            <Link to="/workstation/folder-access" className="text-13 text-primary hover:underline">All requests</Link>
            <Button variant="primary" onClick={() => setGiving(true)}>Give access</Button>
          </div>
        ) : null}
      </div>

      <QueryState query={q}>
        {(data) => data.items.length === 0 ? (
          <p className="text-13 text-neutral-500 py-6">
            {filter === 'pending' ? 'No requests waiting.' : filter === 'approved' ? 'No folder access given yet.' : 'Nothing yet.'}
          </p>
        ) : (
          <div className="bg-white border border-neutral-200 rounded-lg overflow-x-auto">
            <table className="w-full">
              <thead className="border-b border-neutral-200 bg-neutral-50">
                <tr>
                  {employeeId ? null : <th className={th}>Intern</th>}
                  <th className={th}>Client</th><th className={th}>Folder</th><th className={th}>Reason</th>
                  <th className={th}>Requested</th><th className={th}>Status</th><th className={th} />
                </tr>
              </thead>
              <tbody>
                {data.items.map((r) => (
                  <tr key={r.id} className="border-b border-neutral-100 last:border-b-0">
                    {employeeId ? null : <td className={`${td} whitespace-nowrap font-medium`}>{r.employee_name}</td>}
                    <td className={td}>
                      <Link to={`/workstation/clients/${r.client_id}/documents`} className="text-primary hover:underline">{r.client_name}</Link>
                    </td>
                    <td className={`${td} font-medium`}>{r.folder_label}</td>
                    <td className={`${td} max-w-[280px] text-neutral-600`}>{r.reason ?? '—'}</td>
                    <td className={`${td} whitespace-nowrap text-neutral-600`}>{fmtDate(r.requested_at)} {fmtTime(r.requested_at)}</td>
                    <td className={`${td} whitespace-nowrap`}>
                      <span className={`inline-flex h-6 px-2 items-center rounded-full text-12 ${pill[r.status]}`}>{STATUS_LABEL[r.status]}</span>
                      {r.decided_by ? <div className="text-11 text-neutral-500 mt-0.5">by {r.decided_by}</div> : null}
                      {r.decision_note ? <div className="text-11 text-neutral-500">“{r.decision_note}”</div> : null}
                    </td>
                    <td className={`${td} whitespace-nowrap text-right`}>
                      <div className="flex justify-end gap-2">
                        {r.status === 'pending' ? (
                          <>
                            <Button variant="primary" disabled={act.isPending} onClick={() => act.mutate({ row: r, to: 'approve' })}>Approve</Button>
                            <Button disabled={act.isPending} onClick={() => setRejecting(r)}>Reject</Button>
                          </>
                        ) : r.status === 'approved' ? (
                          <Button disabled={act.isPending} onClick={() => act.mutate({ row: r, to: 'revoke' })}>Turn off</Button>
                        ) : (
                          <Button disabled={act.isPending} onClick={() => act.mutate({ row: r, to: 'approve' })}>Give access</Button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </QueryState>

      <Modal
        open={rejecting !== null}
        title="Reject request"
        onClose={() => { setRejecting(null); setNote(''); }}
        footer={<>
          <Button onClick={() => { setRejecting(null); setNote(''); }}>Cancel</Button>
          <Button variant="primary" disabled={act.isPending} onClick={() => rejecting && act.mutate({ row: rejecting, to: 'reject' })}>Reject</Button>
        </>}
      >
        <p className="text-13 text-neutral-700 mb-2">
          {rejecting ? `${rejecting.employee_name} · ${rejecting.folder_label} of ${rejecting.client_name}` : ''}
        </p>
        <label className="block text-12 font-medium text-neutral-700 mb-1" htmlFor="fa-note">Note for the intern (optional)</label>
        <textarea id="fa-note" rows={2} maxLength={500} value={note} onChange={(e) => setNote(e.target.value)}
          className="w-full px-2 py-1.5 text-13 border border-neutral-300 rounded" />
      </Modal>

      {employeeId ? (
        <GiveAccessDialog open={giving} employeeId={employeeId} employeeName={employeeName ?? ''} onClose={() => setGiving(false)} onDone={refresh} />
      ) : null}
    </div>
  );
}

function GiveAccessDialog({ open, employeeId, employeeName, onClose, onDone }: {
  open: boolean; employeeId: string; employeeName: string; onClose: () => void; onDone: () => void;
}) {
  const toast = useToast();
  const [search, setSearch] = useState('');
  const [clientId, setClientId] = useState('');
  const [folderKey, setFolderKey] = useState('');
  const clients = useQuery({
    queryKey: ['folder-access', 'clients', search],
    queryFn: () => workstationApi.listClients({ q: search.trim() || undefined }),
    enabled: open,
  });
  const folders = useQuery({
    queryKey: ['workstation', 'client', clientId, 'document-folders'],
    queryFn: () => workstationApi.clientDocumentFolders(clientId),
    enabled: open && !!clientId,
  });
  const close = () => { setSearch(''); setClientId(''); setFolderKey(''); onClose(); };
  const give = useMutation({
    mutationFn: () => folderAccessApi.grant(employeeId, clientId, folderKey),
    onSuccess: (r) => { toast.push('success', `${r.employee_name} can now open ${r.folder_label} of ${r.client_name}.`); onDone(); close(); },
    onError: (e: Error) => toast.push('error', e.message),
  });
  const field = 'w-full h-9 px-2 text-13 bg-white border border-neutral-300 rounded';

  return (
    <Modal open={open} title={`Give folder access · ${employeeName}`} onClose={close}
      footer={<>
        <Button onClick={close}>Cancel</Button>
        <Button variant="primary" disabled={!clientId || !folderKey || give.isPending} onClick={() => give.mutate()}>
          {give.isPending ? 'Giving…' : 'Give access'}
        </Button>
      </>}
    >
      <div className="space-y-3">
        <div>
          <label className="block text-12 font-medium text-neutral-700 mb-1" htmlFor="fa-client-q">Client</label>
          <input id="fa-client-q" type="search" placeholder="Search client" value={search}
            onChange={(e) => { setSearch(e.target.value); setClientId(''); setFolderKey(''); }} className={`${field} mb-1.5`} />
          <select aria-label="Client" value={clientId} onChange={(e) => { setClientId(e.target.value); setFolderKey(''); }} className={field}>
            <option value="">Choose a client</option>
            {clients.data?.items.map((c) => <option key={c.id} value={c.id}>{c.company_name}</option>)}
          </select>
        </div>
        <div>
          <label className="block text-12 font-medium text-neutral-700 mb-1" htmlFor="fa-folder">Folder</label>
          <select id="fa-folder" value={folderKey} disabled={!clientId} onChange={(e) => setFolderKey(e.target.value)} className={field}>
            <option value="">{clientId ? (folders.isLoading ? 'Loading…' : 'Choose a folder') : 'Choose a client first'}</option>
            {folders.data?.folders.map((f) => <option key={f.key} value={f.key}>{f.label}</option>)}
          </select>
        </div>
      </div>
    </Modal>
  );
}
