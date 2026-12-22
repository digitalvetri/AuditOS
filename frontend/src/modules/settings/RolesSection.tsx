/**
 * Roles + Permissions — one row per module (HRMS, Workstation, Tools,
 * Books — view, Books — edit, Integrations), one column per role
 * (Super Admin … Intern).
 *
 * Each cell is a dropdown: Full access grants every permission in the module
 * (organisation scope, except that Associate and Intern see only their own
 * tool documents); No access removes them all. A role whose grants were
 * edited code by code reads back as "Custom" until a choice is made here.
 *
 * Selected (Intern column): the module in full, but only the ticked pages
 * open for everyone with the role. The checklist lists the module's pages
 * by sidebar block; unticked pages go to Role.hiddenPages (the backend
 * enforces them exactly like a page switched off on one employee).
 *
 * Two lockout guards are enforced server-side and surfaced as inline errors:
 *   - The caller cannot remove HRMS (it holds settings.manage) from their own role.
 *   - The last role holding settings.manage cannot lose it.
 *
 * Which role a person has is set on the employee (Edit → Role).
 */
import { Fragment, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { buildNav, MODULE_META, type ModuleKey } from '@/shell/v2/Sidebar';
import { SectionShell } from './SectionShell';
import { settingsApi, type ModuleAccess, type ModuleCode } from './api';

/** Role columns that offer "Selected" (choose pages one by one). */
const SELECTABLE_ROLES = ['intern'];

type Choice = 'full' | 'none' | 'selected';

/** The brand's navy header gradient (as on the register header strips). */
const NAVY = {
  background: 'linear-gradient(180deg, rgb(255 255 255 / 0.08), transparent 55%), linear-gradient(180deg, #3a3358 0%, #2d2944 100%)',
};

export function RolesSection() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['settings', 'role-modules'], queryFn: settingsApi.roles.modules });
  const [savingKey, setSavingKey] = useState<string | null>(null);
  const [errorKey, setErrorKey] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const mutation = useMutation({
    mutationFn: ({ roleId, module, access }: { roleId: string; module: ModuleCode; access: 'full' | 'none' }) =>
      settingsApi.roles.setModule(roleId, module, access),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['settings', 'role-modules'] }),
  });
  // The open "Selected" checklist: one role × module at a time.
  const [picking, setPicking] = useState<{ roleId: string; module: ModuleCode } | null>(null);

  // Every sidebar page with its block, label and group (e.g. "IT filing").
  const pageInfo = useMemo(() => {
    const out = new Map<string, { block: string; label: string; section?: string }>();
    buildNav(undefined, { employee: {} }, { allow: () => true, keepHidden: true, keepInvisible: true })
      .filter((g): g is typeof g & { label: ModuleKey } => !!g.label && g.label in MODULE_META)
      .forEach((g) => g.items.forEach((it) => {
        if (!out.has(it.page)) out.set(it.page, { block: MODULE_META[g.label].title, label: it.label, section: it.section });
      }));
    return out;
  }, []);

  if (q.isLoading) return <SectionShell title="Roles & permissions"><div className="dash-card h-40" /></SectionShell>;
  if (!q.data) return <SectionShell title="Roles & permissions"><div className="text-13 text-neutral-500">Unavailable.</div></SectionShell>;

  const { roles, modules, pages } = q.data;

  async function onChange(roleId: string, module: ModuleCode, choice: Choice, current: ModuleAccess) {
    const key = `${roleId}:${module}`;
    setSavingKey(key);
    setErrorKey(null);
    setErrorMessage(null);
    try {
      if (choice === 'selected') {
        // Selected starts from the whole module, every page ticked.
        if (current !== 'full' && current !== 'selected') await mutation.mutateAsync({ roleId, module, access: 'full' });
        setPicking({ roleId, module });
      } else {
        if (picking?.roleId === roleId && picking.module === module) setPicking(null);
        await mutation.mutateAsync({ roleId, module, access: choice });
      }
    } catch (err) {
      setErrorKey(key);
      setErrorMessage(err instanceof Error ? err.message : 'Could not save the change.');
    } finally {
      setSavingKey(null);
    }
  }

  return (
    <SectionShell
      title="Roles & permissions"
      description="Choose which modules each role can open. Change a person's role from their employee record (Edit → Role)."
    >
      <div className="dash-card overflow-x-auto">
        <table className="w-full border-collapse">
          <thead>
            <tr>
              <th className="text-left text-11 uppercase tracking-[0.08em] text-white/90 px-4 h-10 font-medium sticky left-0 whitespace-nowrap" style={NAVY}>
                Permission
              </th>
              {roles.map((r) => (
                <th
                  key={r.id}
                  className="text-left text-11 uppercase tracking-[0.08em] text-white/90 px-3 h-10 font-medium whitespace-nowrap"
                  style={NAVY}
                >
                  {r.name}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {modules.map((m) => (
              <Fragment key={m.code}>
              <tr className="border-b border-neutral-100 last:border-b-0 hover:bg-[#f9f8ff]">
                <td className="px-4 py-3 text-13 font-medium text-neutral-900 sticky left-0 bg-white whitespace-nowrap">{m.name}</td>
                {roles.map((r) => {
                  const key = `${r.id}:${m.code}`;
                  const value: ModuleAccess = r.modules[m.code];
                  const saving = savingKey === key;
                  const failed = errorKey === key;
                  const selectable = SELECTABLE_ROLES.includes(r.code) && (pages[m.code]?.length ?? 0) > 1;
                  const modulePages = pages[m.code] ?? [];
                  const onCount = modulePages.filter((k) => !r.hidden_pages.includes(k)).length;
                  return (
                    <td key={r.id} className="px-3 py-3 text-13 whitespace-nowrap">
                      <select
                        aria-label={`${r.name} — ${m.name}`}
                        value={value}
                        disabled={saving || mutation.isPending}
                        onChange={(e) => onChange(r.id, m.code, e.currentTarget.value as Choice, value)}
                        // Inline so the phone layer's `min-width: 0` can't squeeze it;
                        // the matrix scrolls sideways inside its card instead.
                        style={{ minWidth: 116 }}
                        className={`bg-white border rounded-lg h-8 px-2 text-13 focus:outline-none focus:border-primary/60 ${
                          failed
                            ? 'border-red-400 text-red-700'
                            : value === 'full'
                              ? 'border-emerald-200 text-emerald-800'
                              : value === 'selected'
                                ? 'border-amber-200 text-amber-800'
                              : 'border-neutral-200 text-neutral-600'
                        } ${saving ? 'opacity-60' : ''}`}
                      >
                        {value === 'partial' ? <option value="partial" disabled>Custom</option> : null}
                        <option value="full">Full access</option>
                        {selectable || value === 'selected' ? <option value="selected">Selected</option> : null}
                        <option value="none">No access</option>
                      </select>
                      {value === 'selected' ? (
                        <button
                          type="button"
                          className="block mt-1 text-12 text-primary hover:underline"
                          onClick={() => setPicking({ roleId: r.id, module: m.code })}
                        >
                          {onCount} of {modulePages.length} pages · Edit
                        </button>
                      ) : null}
                    </td>
                  );
                })}
              </tr>
              {picking?.module === m.code ? (() => {
                const role = roles.find((r) => r.id === picking.roleId);
                if (!role) return null;
                return (
                  <tr className="border-b border-neutral-100 bg-[#faf9ff]">
                    <td colSpan={roles.length + 1} className="px-4 py-4">
                      <PagePicker
                        key={`${role.id}:${m.code}`}
                        title={`${role.name} — ${m.name}`}
                        pageKeys={pages[m.code] ?? []}
                        hidden={role.hidden_pages}
                        pageInfo={pageInfo}
                        onClose={() => setPicking(null)}
                        onSave={async (hiddenPages) => {
                          await settingsApi.roles.setModulePages(role.id, m.code, hiddenPages);
                          await qc.invalidateQueries({ queryKey: ['settings', 'role-modules'] });
                          setPicking(null);
                        }}
                      />
                    </td>
                  </tr>
                );
              })() : null}
              </Fragment>
            ))}
          </tbody>
        </table>
      </div>
      {errorMessage ? (
        <div className="text-12 text-red-700" role="status">{errorMessage}</div>
      ) : null}
      <div className="text-11 text-neutral-500">
        Access changes take effect immediately; a person's menus update when they reload the page.
      </div>
    </SectionShell>
  );
}

/**
 * The "Selected" checklist: the module's pages grouped by sidebar block.
 * Saving sends the unticked ones; all ticked reads back as Full access.
 */
function PagePicker({ title, pageKeys, hidden, pageInfo, onClose, onSave }: {
  title: string;
  pageKeys: string[];
  hidden: string[];
  pageInfo: Map<string, { block: string; label: string; section?: string }>;
  onClose: () => void;
  onSave: (hiddenPages: string[]) => Promise<void>;
}) {
  const [on, setOn] = useState<Set<string>>(() => new Set(pageKeys.filter((k) => !hidden.includes(k))));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const blocks = useMemo(() => {
    const out: { title: string; keys: string[] }[] = [];
    for (const k of pageKeys) {
      const block = pageInfo.get(k)?.block ?? 'Other';
      const b = out.find((x) => x.title === block) ?? out[out.push({ title: block, keys: [] }) - 1];
      b.keys.push(k);
    }
    return out;
  }, [pageKeys, pageInfo]);

  const toggle = (keys: string[], value: boolean) => setOn((cur) => {
    const n = new Set(cur);
    keys.forEach((k) => (value ? n.add(k) : n.delete(k)));
    return n;
  });

  async function save() {
    setSaving(true);
    setError(null);
    try {
      await onSave(pageKeys.filter((k) => !on.has(k)));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save the pages.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="space-y-3" data-testid="role-page-picker">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <div className="text-14 font-semibold text-neutral-900">{title}: choose pages</div>
          <div className="text-12 text-neutral-500">
            Only the ticked pages open for everyone with this role. One person can still get a page back on their
            employee record (Page access).
          </div>
        </div>
        <div className="flex items-center gap-2">
          <span className="text-12 text-neutral-500 tabular-nums">{on.size} of {pageKeys.length} ticked</span>
          <button type="button" className="h-8 px-3 rounded-lg border border-neutral-200 bg-white text-13" onClick={onClose} disabled={saving}>
            Cancel
          </button>
          <button
            type="button"
            className="h-8 px-3 rounded-lg bg-[#2d2944] text-white text-13 disabled:opacity-50"
            onClick={save}
            disabled={saving || on.size === 0}
            title={on.size === 0 ? 'Tick at least one page, or choose No access.' : undefined}
          >
            {saving ? 'Saving…' : 'Save pages'}
          </button>
        </div>
      </div>
      <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
        {blocks.map((b) => {
          const count = b.keys.filter((k) => on.has(k)).length;
          const all = count === b.keys.length;
          return (
            <section key={b.title} className="bg-white border border-neutral-200 rounded-lg p-3">
              <label className="flex items-center justify-between gap-2 pb-2 border-b border-neutral-100">
                <span className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={all}
                    ref={(el) => { if (el) el.indeterminate = count > 0 && !all; }}
                    onChange={(e) => toggle(b.keys, e.currentTarget.checked)}
                    aria-label={`All of ${b.title}`}
                  />
                  <span className="text-13 font-semibold text-neutral-900">{b.title}</span>
                </span>
                <span className="text-12 text-neutral-500 tabular-nums">{count} of {b.keys.length}</span>
              </label>
              <ul className="mt-2 grid gap-1">
                {b.keys.map((k) => {
                  const info = pageInfo.get(k);
                  return (
                    <li key={k}>
                      <label className="flex items-center gap-2 py-0.5 text-13 text-neutral-900">
                        <input type="checkbox" checked={on.has(k)} onChange={(e) => toggle([k], e.currentTarget.checked)} />
                        <span>{info?.label ?? k}</span>
                        {info?.section ? <span className="text-12 text-neutral-500">· {info.section}</span> : null}
                      </label>
                    </li>
                  );
                })}
              </ul>
            </section>
          );
        })}
      </div>
      {error ? <div className="text-12 text-red-700" role="status">{error}</div> : null}
    </div>
  );
}
