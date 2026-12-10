import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowUpRight, Plus, Receipt } from 'lucide-react';
import { useAuth } from '@/platform/auth/AuthContext';
import { can } from '@/platform/rbac/can';
import { Button } from '@/components/Button';
import { useToast } from '@/components/Toast';
import { workstationApi } from '@/modules/workstation/api';
import {
  Card, Field, Modal, QueryState, Select, Status,
  fieldErrors, inputClass,
} from '@/modules/workstation/components';
import { ListHeader } from '@/modules/workstation/listUi';
import { fmtDate, inrAmount } from '@/lib/format';
import type { Client, ListResponse } from '@/modules/workstation/types';

/**
 * Workstation → Other work → E-way bill generation.
 *
 * Firm-wide register: lists every SIMULATED e-way bill the caller can see
 * (same scoping as the per-client Eway tab) with filters for client and
 * status, plus a Generate action that posts to the existing per-client
 * route (/api/clients/:id/eway/generate). No NIC connectivity — the
 * numbers are local, and every screen says so.
 */
export function EwayGeneratePage() {
  const { session } = useAuth();
  const role = session?.role.code;
  const canGenerate = can(role, 'workstation.eway.generate', 'self');
  const canRead = canGenerate || can(role, 'workstation.eway.read', 'self');

  const [clientId, setClientId] = useState('');
  const [status, setStatus] = useState('');
  const [open, setOpen] = useState(false);

  const list = useQuery({
    queryKey: ['eway-bills', { clientId, status }],
    queryFn: () => workstationApi.listEwayBills({
      client_id: clientId || undefined,
      status: status || undefined,
    }),
    enabled: canRead,
  });

  const clients = useQuery({
    queryKey: ['workstation', 'clients', 'all-for-eway'],
    queryFn: () => workstationApi.listClients({}),
    enabled: canRead,
    staleTime: 30_000,
  });

  const clientOptions = useMemo(
    () => (clients.data?.items ?? []).map((c) => ({ value: c.id, label: c.company_name })),
    [clients.data],
  );

  if (!canRead) {
    return (
      <div className="m-page max-w-[800px]">
        <ListHeader title="E-way bill generation" />
        <p className="text-13 text-neutral-500">
          Your role does not include e-way bills. Ask an Operations Manager to widen your access.
        </p>
      </div>
    );
  }

  return (
    <div className="m-page max-w-[1200px]">
      <ListHeader
        title="E-way bill generation"
        meta="Firm-wide register of e-way bills raised for your clients. Generate from here, or from the client's own Eway tab."
        action={canGenerate ? (
          <Button variant="primary" onClick={() => setOpen(true)}>
            <Plus size={14} className="mr-1.5" />Generate E-way Bill
          </Button>
        ) : undefined}
      />

      <div className="border-l-2 border-amber bg-white px-4 py-3 mb-5 rounded-r-md">
        <div className="text-13 font-semibold text-neutral-900">Simulated</div>
        <p className="text-12 text-neutral-600 mt-1 max-w-[640px]">
          Audit OS is not connected to the government e-way bill system. The EWB number allocated here
          is local, for firm-side bookkeeping only. Record the real number from{' '}
          <a href="https://ewaybillgst.gov.in/" target="_blank" rel="noopener noreferrer" className="text-primary underline">
            ewaybillgst.gov.in
          </a>{' '}
          as a correction after you have generated it on the NIC portal.
        </p>
      </div>

      <div className="flex items-center gap-2 flex-wrap mb-4">
        <Select
          label="Client" value={clientId} onChange={setClientId}
          options={clientOptions}
          allLabel="All clients"
        />
        <Select
          label="Status" value={status} onChange={setStatus}
          options={[
            { value: 'generated', label: 'Generated' },
            { value: 'active', label: 'Active' },
            { value: 'cancelled', label: 'Cancelled' },
            { value: 'expired', label: 'Expired' },
          ]}
          allLabel="Any"
        />
      </div>

      <Card>
        <QueryState query={list} empty="No e-way bills yet on the clients you can see. Generate one from the button above.">
          {(data) => (
            <div className="overflow-x-auto">
              <table className="w-full text-13">
                <thead>
                  <tr className="bg-neutral-50 border-b border-neutral-200">
                    <th className="text-left font-medium text-neutral-600 px-4 py-2.5">EWB No.</th>
                    <th className="text-left font-medium text-neutral-600 px-3 py-2.5">Client</th>
                    <th className="text-left font-medium text-neutral-600 px-3 py-2.5">Document</th>
                    <th className="text-left font-medium text-neutral-600 px-3 py-2.5">Consignee</th>
                    <th className="text-right font-medium text-neutral-600 px-3 py-2.5">Value</th>
                    <th className="text-left font-medium text-neutral-600 px-3 py-2.5">Status</th>
                    <th className="text-left font-medium text-neutral-600 px-3 py-2.5">Generated</th>
                  </tr>
                </thead>
                <tbody>
                  {data.items.map((e) => (
                    <tr key={e.id} className="border-b border-neutral-100 hover:bg-neutral-50/60">
                      <td className="px-4 py-2.5">
                        <span className="inline-flex items-center gap-1.5 text-neutral-900 font-medium tabular-nums">
                          <Receipt size={13} className="text-neutral-400" />{e.ewb_no}
                        </span>
                      </td>
                      <td className="px-3 py-2.5">
                        <Link to={`/workstation/clients/${e.client_id}/eway`} className="text-neutral-900 hover:text-primary hover:underline">
                          {e.client_name ?? '—'}
                        </Link>
                        {e.client_code ? <div className="text-11 text-neutral-500">{e.client_code}</div> : null}
                      </td>
                      <td className="px-3 py-2.5 text-neutral-700">
                        <div>{e.document_no}</div>
                        <div className="text-11 text-neutral-500">{fmtDate(e.document_date)}</div>
                      </td>
                      <td className="px-3 py-2.5 text-neutral-700">
                        <div>{e.to_party_name ?? '—'}</div>
                        {e.to_gstin ? <div className="text-11 text-neutral-500 tabular-nums">{e.to_gstin}</div> : null}
                      </td>
                      <td className="px-3 py-2.5 text-right tabular-nums text-neutral-900">₹ {inrAmount(e.value_paise)}</td>
                      <td className="px-3 py-2.5"><Status value={e.status} /></td>
                      <td className="px-3 py-2.5 text-neutral-500">{fmtDate(e.generated_at)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </QueryState>
      </Card>

      {list.data ? (
        <p className="text-12 text-neutral-500 mt-3">
          {list.data.count} e-way bill{list.data.count === 1 ? '' : 's'} ·{' '}
          {list.data.connection.notice}
        </p>
      ) : null}

      {canGenerate ? (
        <GenerateModal
          open={open} onClose={() => setOpen(false)}
          clients={clients.data}
        />
      ) : null}
    </div>
  );
}

function GenerateModal({ open, onClose, clients }: {
  open: boolean; onClose: () => void;
  clients: ListResponse<Client> | undefined;
}) {
  const toast = useToast();
  const qc = useQueryClient();
  const [form, setForm] = useState({
    client_id: '',
    document_no: '',
    document_date: '',
    to_party_name: '',
    to_gstin: '',
    value: '',
  });
  const set = (k: keyof typeof form, v: string) => setForm((f) => ({ ...f, [k]: v }));

  const gen = useMutation({
    mutationFn: () => workstationApi.generateEway(form.client_id, {
      document_no: form.document_no.trim(),
      document_date: form.document_date,
      to_party_name: form.to_party_name.trim() || null,
      to_gstin: form.to_gstin.trim() || null,
      value: form.value,
    }),
    onSuccess: async (row) => {
      toast.push('success', `E-way bill ${row.ewb_no} raised (simulated).`);
      await qc.invalidateQueries({ queryKey: ['eway-bills'] });
      await qc.invalidateQueries({ queryKey: ['workstation', 'client', form.client_id, 'eway'] });
      setForm({ client_id: '', document_no: '', document_date: '', to_party_name: '', to_gstin: '', value: '' });
      onClose();
    },
  });

  const errs = fieldErrors(gen.error);
  const complete = form.client_id && form.document_no.trim() && form.document_date && form.value;

  return (
    <Modal
      open={open}
      title="Generate E-way Bill"
      onClose={() => { if (!gen.isPending) onClose(); }}
      footer={<>
        <Button onClick={onClose} disabled={gen.isPending}>Cancel</Button>
        <Button variant="primary" disabled={!complete || gen.isPending} onClick={() => gen.mutate()}>
          {gen.isPending ? 'Generating…' : (<><ArrowUpRight size={14} className="mr-1.5" />Generate</>)}
        </Button>
      </>}
    >
      <p className="text-12 text-neutral-500 mb-4">
        The number allocated here is local to Audit OS. Reconcile it against the EWB number from
        the NIC portal as a correction after you have generated it there.
      </p>
      <Field label="Client" error={errs.client_id}>
        <select className={inputClass} value={form.client_id} onChange={(e) => set('client_id', e.target.value)}>
          <option value="">Choose a client…</option>
          {(clients?.items ?? []).map((c) => (
            <option key={c.id} value={c.id}>{c.company_name}{c.client_id ? ` · ${c.client_id}` : ''}</option>
          ))}
        </select>
      </Field>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Document no." error={errs.document_no}>
          <input className={inputClass} value={form.document_no} onChange={(e) => set('document_no', e.target.value)} placeholder="e.g. INV-2026-0042" />
        </Field>
        <Field label="Document date" error={errs.document_date}>
          <input type="date" className={inputClass} value={form.document_date} onChange={(e) => set('document_date', e.target.value)} />
        </Field>
      </div>
      <Field label="Consignee name" error={errs.to_party_name} hint="Optional — the party receiving the consignment.">
        <input className={inputClass} value={form.to_party_name} onChange={(e) => set('to_party_name', e.target.value)} placeholder="e.g. ACME Industries" />
      </Field>
      <Field label="Consignee GSTIN" error={errs.to_gstin} hint="Optional — leave blank for unregistered consignees.">
        <input className={inputClass} value={form.to_gstin} onChange={(e) => set('to_gstin', e.target.value.toUpperCase())} placeholder="22AAAAA0000A1Z5" maxLength={15} />
      </Field>
      <Field label="Consignment value (₹)" error={errs.value}>
        <input className={inputClass} value={form.value} onChange={(e) => set('value', e.target.value)} placeholder="50000" inputMode="decimal" />
      </Field>
      {gen.error && !Object.keys(errs).length ? (
        <p className="text-13 text-red mt-2">{(gen.error as Error).message}</p>
      ) : null}
    </Modal>
  );
}

