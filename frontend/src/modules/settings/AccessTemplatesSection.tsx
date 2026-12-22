/**
 * Settings → Access templates. Named page sets for Intern logins ("GST
 * intern", "Audit intern"…). An intern is put on one when added (Employees →
 * Add employee) or later (their Page access tab). Editing a template changes
 * every intern on it; deleting one returns them to the Intern role's pages.
 */
import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Button } from '@/components/Button';
import { Input } from '@/components/Input';
import { useToast } from '@/components/Toast';
import { confirmAction } from '@/components/ConfirmDialog';
import type { Grant } from '@/platform/rbac/matrix';
import { SectionShell } from './SectionShell';
import { accessTemplatesApi, type AccessTemplate } from './api';
import { PageChecklist, pageCatalogue, rolePages } from './PageChecklist';

const KEY = ['settings', 'access-templates', 'intern'];

export function AccessTemplatesSection() {
  const qc = useQueryClient();
  const toast = useToast();
  const q = useQuery({ queryKey: KEY, queryFn: () => accessTemplatesApi.list('intern') });
  // null: list; 'new': adding; a template: editing it.
  const [editing, setEditing] = useState<AccessTemplate | 'new' | null>(null);
  const info = useMemo(pageCatalogue, []);

  const del = useMutation({
    mutationFn: (id: string) => accessTemplatesApi.remove(id),
    onSuccess: () => { toast.push('success', 'Template deleted. Its interns now open the Intern role’s pages.'); qc.invalidateQueries({ queryKey: KEY }); },
    onError: (e: Error) => toast.push('error', e.message),
  });

  if (q.isLoading) return <SectionShell title="Access templates"><div className="dash-card h-40" /></SectionShell>;
  if (!q.data) return <SectionShell title="Access templates"><div className="text-13 text-red-700">{(q.error as Error)?.message ?? 'Unavailable.'}</div></SectionShell>;
  const data = q.data;
  const defaults = rolePages(data.role_grants as Grant[], data.role_hidden_pages, data.switchable_pages);

  if (editing) {
    return (
      <SectionShell title="Access templates">
        <TemplateEditor
          template={editing === 'new' ? null : editing}
          switchable={data.switchable_pages}
          startPages={editing === 'new' ? defaults : editing.pages}
          onDone={() => { setEditing(null); qc.invalidateQueries({ queryKey: KEY }); }}
        />
      </SectionShell>
    );
  }

  return (
    <SectionShell
      title="Access templates"
      description="Page sets for interns, e.g. GST intern or Audit intern. Pick one when adding an intern, or change it later on their Page access tab."
      addLabel="New template"
      onAdd={() => setEditing('new')}
    >
      {data.templates.length === 0 ? (
        <div className="dash-card p-6 text-13 text-neutral-600" data-testid="access-templates-empty">
          No templates yet. Interns open the pages set for the Intern role on Roles &amp; permissions.
          Add a template for each kind of intern work.
        </div>
      ) : (
        <div className="dash-card divide-y divide-neutral-100" data-testid="access-templates">
          {data.templates.map((t) => {
            const names = t.pages.map((k) => info.get(k)?.label ?? k);
            return (
              <div key={t.id} className="flex flex-wrap items-center gap-3 px-4 py-3">
                <div className="min-w-0 flex-1">
                  <div className="text-14 font-semibold text-neutral-900">{t.name}</div>
                  <div className="text-12 text-neutral-500 truncate" title={names.join(', ')}>
                    {t.pages.length} pages · {names.slice(0, 6).join(', ')}{names.length > 6 ? '…' : ''}
                  </div>
                </div>
                <span className="text-12 text-neutral-600 tabular-nums">
                  {t.login_count ?? 0} intern{t.login_count === 1 ? '' : 's'}
                </span>
                <Button size="sm" onClick={() => setEditing(t)}>Edit</Button>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={async () => {
                    const ok = await confirmAction(
                      `Delete "${t.name}"? ${t.login_count ? `Its ${t.login_count} intern(s) go back to the Intern role's pages.` : ''}`,
                      { title: 'Delete template', action: 'Delete' },
                    );
                    if (ok) del.mutate(t.id);
                  }}
                >
                  Delete
                </Button>
              </div>
            );
          })}
        </div>
      )}
    </SectionShell>
  );
}

function TemplateEditor({ template, switchable, startPages, onDone }: {
  template: AccessTemplate | null;
  switchable: string[];
  startPages: string[];
  onDone: () => void;
}) {
  const toast = useToast();
  const [name, setName] = useState(template?.name ?? '');
  const [on, setOn] = useState<Set<string>>(() => new Set(startPages));
  const save = useMutation({
    mutationFn: () => {
      const body = { name: name.trim(), pages: [...on] };
      return template ? accessTemplatesApi.update(template.id, body) : accessTemplatesApi.create(body);
    },
    onSuccess: () => {
      toast.push('success', template
        ? `"${name.trim()}" saved. Its interns see the change when they reload.`
        : `"${name.trim()}" added.`);
      onDone();
    },
    onError: (e: Error) => toast.push('error', e.message),
  });

  return (
    <div className="space-y-4" data-testid="access-template-editor">
      <div className="dash-card p-4 flex flex-wrap items-end gap-3">
        <div className="w-[320px] max-w-full">
          <Input label="Template name" value={name} placeholder="e.g. GST intern" onChange={(e) => setName(e.currentTarget.value)} maxLength={60} />
        </div>
        <div className="text-12 text-neutral-500 pb-2 flex-1 min-w-[200px]">
          {template ? 'Tick the pages interns on this template can open.' : 'Starts from the Intern role’s pages. Tick the pages interns on this template can open.'}
          {' '}Settings is never part of a template.
        </div>
        <div className="flex gap-2">
          <Button variant="ghost" onClick={onDone} disabled={save.isPending}>Cancel</Button>
          <Button
            variant="primary"
            onClick={() => save.mutate()}
            disabled={save.isPending || !name.trim() || on.size === 0}
            data-testid="access-template-save"
          >
            {save.isPending ? 'Saving…' : 'Save template'}
          </Button>
        </div>
      </div>
      <div className="text-12 text-neutral-600 tabular-nums">{on.size} of {switchable.length} pages ticked</div>
      <PageChecklist pageKeys={switchable} on={on} onChange={setOn} />
    </div>
  );
}
