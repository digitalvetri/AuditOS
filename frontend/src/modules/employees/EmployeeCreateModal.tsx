/**
 * Create modal — HR/MD only. Mirrors the "hr" mode of EmployeeEditModal and
 * posts to POST /api/employees, which allocates the employee code, work
 * location and schedule server-side. On success the caller navigates to the
 * new profile.
 */
import { useEffect, useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Button } from '@/components/Button';
import { Input } from '@/components/Input';
import { useToast } from '@/components/Toast';
import { employeeApi, type CreatedLogin, type EmployeeCreateInput } from './api';
import { LOGIN_ROLE_OPTIONS, LoginDetails } from './LoginDetails';
import { EMPLOYEE_TYPE_LABEL, SELECTABLE_EMPLOYEE_TYPES, type Employee } from '@/data/models';
import { istToday } from '@/lib/dates';
import { accessTemplatesApi } from '@/modules/settings/api';
import { useAuth } from '@/platform/auth/AuthContext';
import { can } from '@/platform/rbac/can';

interface Props {
  open: boolean;
  onClose: () => void;
  onCreated: (id: string) => void;
}

const EMPTY: EmployeeCreateInput = {
  first_name: '', last_name: '', email: '', phone: '',
  type: 'executive', status: 'probation', joining_date: '', role_code: 'employee', password: '', pf_applicable: true,
};


export function EmployeeCreateModal({ open, onClose, onCreated }: Props) {
  const qc = useQueryClient();
  const toast = useToast();
  const [form, setForm] = useState<EmployeeCreateInput>(EMPTY);
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<{ id: string; name: string; login: CreatedLogin } | null>(null);
  const { session } = useAuth();
  // Access templates are for Intern logins; listing them needs Settings.
  const isIntern = form.role_code === 'intern';
  const templates = useQuery({
    queryKey: ['settings', 'access-templates', 'intern'],
    queryFn: () => accessTemplatesApi.list('intern'),
    enabled: open && isIntern && can(session?.role.code, 'settings.manage', 'organisation'),
  });

  useEffect(() => {
    if (!open) return;
    setForm({ ...EMPTY, joining_date: istToday() });
    setError(null);
    setCreated(null);
  }, [open]);

  const create = useMutation({
    mutationFn: (body: EmployeeCreateInput) => employeeApi.create(body),
    onSuccess: ({ employee, login }) => {
      toast.push('success', `${employee.full_name} added as ${employee.employee_code}.`);
      qc.invalidateQueries({ queryKey: ['employees'] });
      // Hold here so the admin can copy the password before moving on.
      if (login) setCreated({ id: employee.id, name: employee.full_name, login });
      else onCreated(employee.id);
    },
    onError: (e: Error) => setError(e.message),
  });

  if (!open) return null;

  if (created) {
    return <LoginDetails name={created.name} login={created.login} title="Login created" onDone={() => onCreated(created.id)} />;
  }


  const set = <K extends keyof EmployeeCreateInput>(key: K, value: EmployeeCreateInput[K]) => setForm((f) => ({ ...f, [key]: value }));
  const selectCls = 'h-8 px-2 text-13 bg-white border border-neutral-300 rounded w-full';

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!form.first_name.trim() || !form.last_name.trim()) return setError('First and last name are required.');
    if (!form.email.trim()) return setError('Email is required.');
    if (form.password && form.password.length < 8) return setError('Password must be at least 8 characters.');
    create.mutate({
      ...form,
      first_name: form.first_name.trim(),
      last_name: form.last_name.trim(),
      email: form.email.trim().toLowerCase(),
      phone: form.phone?.trim() || undefined,
      joining_date: form.joining_date || undefined,
      password: form.password || undefined,
      access_template_id: isIntern ? form.access_template_id || null : null,
    });
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      className="fixed inset-0 z-40 grid place-items-center bg-neutral-900/30 p-4"
      onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}
      data-testid="employee-create-modal"
    >
      <div className="w-full max-w-[540px] bg-white border border-neutral-200 rounded shadow-drawer p-6">
        <div className="flex items-baseline justify-between">
          <h2 className="text-20 font-semibold text-neutral-900">Add employee</h2>
          <button type="button" onClick={onClose} className="text-13 text-neutral-500 hover:text-neutral-900">Close</button>
        </div>
        <p className="text-13 text-neutral-500 mt-1">
          The employee code is allocated automatically. A login is created for them with the password you set, or a generated one.
        </p>

        <form onSubmit={onSubmit} className="mt-4 space-y-3">
          <div className="grid grid-cols-2 gap-3">
            <Input label="First name" value={form.first_name} onChange={(e) => set('first_name', e.target.value)} required data-testid="employee-create-first" />
            <Input label="Last name" value={form.last_name} onChange={(e) => set('last_name', e.target.value)} required data-testid="employee-create-last" />
          </div>
          <Input label="Email" type="email" value={form.email} onChange={(e) => set('email', e.target.value)} required data-testid="employee-create-email" />
          <Input label="Phone" value={form.phone ?? ''} onChange={(e) => set('phone', e.target.value)} />
          <div className="grid grid-cols-2 gap-3">
            <label className="block">
              <span className="block text-11 uppercase tracking-[0.06em] text-neutral-500 mb-1">Type</span>
              <select value={form.type} onChange={(e) => set('type', e.target.value as Employee['type'])} className={selectCls}>
                {SELECTABLE_EMPLOYEE_TYPES.map((t) => <option key={t} value={t}>{EMPLOYEE_TYPE_LABEL[t]}</option>)}
              </select>
            </label>
            <label className="block">
              <span className="block text-11 uppercase tracking-[0.06em] text-neutral-500 mb-1">Status</span>
              <select value={form.status} onChange={(e) => set('status', e.target.value as Employee['status'])} className={selectCls}>
                {['probation', 'active', 'on_leave', 'notice_period'].map((s) => <option key={s} value={s}>{s.replace('_', ' ')}</option>)}
              </select>
            </label>
          </div>
          <label className="flex items-center gap-2 text-13 text-neutral-700">
            <input
              type="checkbox"
              checked={form.type !== 'articled' && form.pf_applicable !== false}
              disabled={form.type === 'articled'}
              onChange={(e) => set('pf_applicable', e.target.checked)}
            />
            Covered under PF
            {form.type === 'articled' ? <span className="text-12 text-neutral-500">— not for articled assistants</span> : null}
          </label>
          <div className="grid grid-cols-2 gap-3">
            <Input label="Joining date" type="date" value={form.joining_date ?? ''} onChange={(e) => set('joining_date', e.target.value)} />
            <label className="block">
              <span className="block text-11 uppercase tracking-[0.06em] text-neutral-500 mb-1">Login role</span>
              <select value={form.role_code} onChange={(e) => set('role_code', e.target.value)} className={selectCls} data-testid="employee-create-role">
                {LOGIN_ROLE_OPTIONS.map((r) => <option key={r.code} value={r.code}>{r.name}</option>)}
              </select>
            </label>
          </div>
          {isIntern && templates.data ? (
            <label className="block">
              <span className="block text-11 uppercase tracking-[0.06em] text-neutral-500 mb-1">Access template</span>
              <select
                value={form.access_template_id ?? ''}
                onChange={(e) => set('access_template_id', e.target.value || null)}
                className={selectCls}
                data-testid="employee-create-template"
              >
                <option value="">Intern role's pages (no template)</option>
                {templates.data.templates.map((t) => <option key={t.id} value={t.id}>{t.name} · {t.pages.length} pages</option>)}
              </select>
              <span className="block text-12 text-neutral-500 mt-1">
                {templates.data.templates.length
                  ? 'Change it later, or adjust pages for this person, on their Page access tab.'
                  : 'No templates yet: add them in Settings → Access templates.'}
              </span>
            </label>
          ) : null}
          <Input
            label="Login password"
            type="text"
            autoComplete="new-password"
            value={form.password ?? ''}
            onChange={(e) => set('password', e.target.value)}
            placeholder="Leave blank to generate one"
            data-testid="employee-create-password"
          />
          {error ? <div className="text-12 text-red border-l-2 border-red pl-2">{error}</div> : null}
          <div className="flex justify-end gap-2 pt-2">
            <Button variant="ghost" type="button" onClick={onClose}>Cancel</Button>
            <Button variant="primary" type="submit" disabled={create.isPending} data-testid="employee-create-submit">
              {create.isPending ? 'Adding…' : 'Add employee'}
            </Button>
          </div>
        </form>
      </div>
    </div>
  );
}
