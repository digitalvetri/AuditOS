/**
 * A page checklist grouped by sidebar block (Lead & Client, Office Files,
 * Workstation…), with an "all" box per block. Used by Settings → Access
 * templates; page names and groups come from the sidebar itself.
 */
import { useMemo } from 'react';
import { scopeSatisfies, type Grant } from '@/platform/rbac/matrix';
import { buildNav, MODULE_META, type Allow, type ModuleKey } from '@/shell/v2/Sidebar';

export interface PageInfo { block: string; label: string; section?: string }

/** Every sidebar page, in sidebar order, with its block and label. */
export function pageCatalogue(): Map<string, PageInfo> {
  const out = new Map<string, PageInfo>();
  buildNav(undefined, { employee: {} }, { allow: () => true, keepHidden: true, keepInvisible: true })
    .filter((g): g is typeof g & { label: ModuleKey } => !!g.label && g.label in MODULE_META)
    .forEach((g) => g.items.forEach((it) => {
      if (!out.has(it.page)) out.set(it.page, { block: MODULE_META[g.label].title, label: it.label, section: it.section });
    }));
  return out;
}

/** The pages a role opens with these grants, less the ones it switches off. */
export function rolePages(grants: Grant[], roleHidden: string[], among: string[]): string[] {
  const allow: Allow = (p, sc = 'self') => grants.some((g) => g.permission === p && scopeSatisfies(g.scope, sc));
  const visible = new Set<string>();
  buildNav(undefined, { employee: {} }, { allow, keepHidden: true, keepInvisible: true })
    .forEach((g) => g.items.forEach((it) => { if (it.visible) visible.add(it.page); }));
  return among.filter((k) => visible.has(k) && !roleHidden.includes(k));
}

export function PageChecklist({ pageKeys, on, onChange, disabled }: {
  pageKeys: string[];
  on: Set<string>;
  onChange: (next: Set<string>) => void;
  disabled?: boolean;
}) {
  const info = useMemo(pageCatalogue, []);
  const blocks = useMemo(() => {
    const out: { title: string; keys: string[] }[] = [];
    // Sidebar order, not catalogue order.
    const ordered = [...info.keys()].filter((k) => pageKeys.includes(k));
    for (const k of ordered) {
      const title = info.get(k)?.block ?? 'Other';
      const b = out.find((x) => x.title === title) ?? out[out.push({ title, keys: [] }) - 1];
      b.keys.push(k);
    }
    return out;
  }, [pageKeys, info]);

  const toggle = (keys: string[], value: boolean) => {
    const n = new Set(on);
    keys.forEach((k) => (value ? n.add(k) : n.delete(k)));
    onChange(n);
  };

  return (
    <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3" data-testid="page-checklist">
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
                  disabled={disabled}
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
                const p = info.get(k);
                return (
                  <li key={k}>
                    <label className="flex items-center gap-2 py-0.5 text-13 text-neutral-900">
                      <input type="checkbox" disabled={disabled} checked={on.has(k)} onChange={(e) => toggle([k], e.currentTarget.checked)} />
                      <span>{p?.label ?? k}</span>
                      {p?.section ? <span className="text-12 text-neutral-500">· {p.section}</span> : null}
                    </label>
                  </li>
                );
              })}
            </ul>
          </section>
        );
      })}
    </div>
  );
}
